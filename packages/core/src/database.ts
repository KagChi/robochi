import { SQL } from "bun";
import { logger } from "./index";

function normalizeRow<T>(row: T): T {
	if (row && typeof row === "object") {
		for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
			if (typeof value === "bigint") {
				(row as Record<string, unknown>)[key] = Number(value);
			}
		}
	}
	return row;
}

export interface ProcessedComment {
	comment_id: number;
	issue_number: number;
	processed_at: number;
	mentioned_by: string;
	issue_title: string | null;
	comment_body: string | null;
	intent: "work_on_it" | "general_question" | null;
	status: "pending" | "dispatched" | "processing" | "completed" | "failed";
	worktree_id: number | null;
	updated_at: number | null;
}

export interface Worktree {
	worktree_id: number;
	comment_id: number | null;
	issue_number: number;
	issue_title: string | null;
	branch_name: string;
	directory_path: string;
	status: "active" | "completed" | "failed";
	created_at: number;
	completed_at: number | null;
	pr_url: string | null;
	retry_count: number;
	last_retry_at: number | null;
	plan: string | null;
	pr_title: string | null;
	implementation_commands: string | null;
	verify_commands: string | null;
	last_error: string | null;
	retry_cycles: number;
	failure_notified: number;
	final_notified: number;
}

export interface ProcessingLog {
	log_id: number;
	worktree_id: number;
	phase: string;
	status: string;
	message: string;
	created_at: number;
}

export class DatabaseService {
	private readonly sql: SQL;
	private readonly ready: Promise<void>;

	constructor(connectionString: string) {
		this.sql = new SQL(connectionString, {
			max: 10,
			idleTimeout: 20,
			connectionTimeout: 15,
			bigint: true
		});
		this.ready = this.initialize();
		// Surface initialization errors through the first awaited method instead of
		// crashing the process with an unhandled rejection.
		this.ready.catch(() => {});
	}

	private async initialize(): Promise<void> {
		await this.sql`
			CREATE TABLE IF NOT EXISTS processed_comments (
				comment_id BIGINT PRIMARY KEY,
				issue_number INTEGER NOT NULL,
				processed_at BIGINT NOT NULL,
				mentioned_by TEXT NOT NULL,
				issue_title TEXT,
				comment_body TEXT,
				intent TEXT,
				status TEXT NOT NULL DEFAULT 'completed',
				worktree_id INTEGER,
				updated_at BIGINT
			)
		`;

		await this.sql`
			CREATE TABLE IF NOT EXISTS worktrees (
				worktree_id SERIAL PRIMARY KEY,
				comment_id BIGINT,
				issue_number INTEGER NOT NULL,
				issue_title TEXT,
				branch_name TEXT NOT NULL,
				directory_path TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'failed')),
				created_at BIGINT NOT NULL,
				completed_at BIGINT,
				pr_url TEXT,
				retry_count INTEGER NOT NULL DEFAULT 0,
				last_retry_at BIGINT,
				plan TEXT,
				pr_title TEXT,
				implementation_commands TEXT,
				verify_commands TEXT,
				last_error TEXT,
				retry_cycles INTEGER NOT NULL DEFAULT 0,
				failure_notified INTEGER NOT NULL DEFAULT 0,
				final_notified INTEGER NOT NULL DEFAULT 0
			)
		`;

		await this.sql`
			CREATE TABLE IF NOT EXISTS processing_logs (
				log_id SERIAL PRIMARY KEY,
				worktree_id INTEGER NOT NULL REFERENCES worktrees(worktree_id) ON DELETE CASCADE,
				phase TEXT NOT NULL,
				status TEXT NOT NULL,
				message TEXT NOT NULL,
				created_at BIGINT NOT NULL
			)
		`;

		// Heal tables created by older workers that predate some columns.
		for (const [table, column, definition] of [
			["processed_comments", "issue_title", "TEXT"],
			["processed_comments", "comment_body", "TEXT"],
			["processed_comments", "intent", "TEXT"],
			["processed_comments", "status", "TEXT NOT NULL DEFAULT 'completed'"],
			["processed_comments", "worktree_id", "INTEGER"],
			["processed_comments", "updated_at", "BIGINT"],
			["worktrees", "comment_id", "BIGINT"],
			["worktrees", "issue_title", "TEXT"],
			["worktrees", "plan", "TEXT"],
			["worktrees", "pr_title", "TEXT"],
			["worktrees", "implementation_commands", "TEXT"],
			["worktrees", "verify_commands", "TEXT"],
			["worktrees", "last_error", "TEXT"],
			["worktrees", "retry_cycles", "INTEGER NOT NULL DEFAULT 0"],
			["worktrees", "failure_notified", "INTEGER NOT NULL DEFAULT 0"],
			["worktrees", "final_notified", "INTEGER NOT NULL DEFAULT 0"]
		] as const) {
			await this.sql.unsafe(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
		}

		await this.sql`CREATE INDEX IF NOT EXISTS idx_processed_comments_issue ON processed_comments(issue_number)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_worktrees_status ON worktrees(status)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_worktrees_issue ON worktrees(issue_number)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_processing_logs_worktree ON processing_logs(worktree_id)`;

		// A transient AI or network failure should not permanently consume a
		// mention before it has been attached to a durable job.
		await this.sql`
			UPDATE processed_comments
			SET status = 'pending', updated_at = ${Date.now()}
			WHERE status = 'failed' AND worktree_id IS NULL AND intent IS NULL
		`;

		logger.info("Database initialized successfully");
	}

	// Comment request operations
	async enqueueComment(comment: { commentId: number; issueNumber: number; issueTitle: string; body: string; mentionedBy: string }): Promise<boolean> {
		await this.ready;
		const now = Date.now();
		const rows = await this.sql`
			INSERT INTO processed_comments (comment_id, issue_number, processed_at, mentioned_by, issue_title, comment_body, status, updated_at)
			VALUES (${comment.commentId}, ${comment.issueNumber}, ${now}, ${comment.mentionedBy}, ${comment.issueTitle}, ${comment.body}, 'pending', ${now})
			ON CONFLICT (comment_id) DO NOTHING
			RETURNING comment_id
		`;
		return rows.length > 0;
	}

	async markCommentProcessed(commentId: number, issueNumber: number, mentionedBy: string): Promise<void> {
		await this.enqueueComment({ commentId, issueNumber, issueTitle: "", body: "", mentionedBy });
	}

	async getCommentRequest(commentId: number): Promise<ProcessedComment | null> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM processed_comments WHERE comment_id = ${commentId}`;
		return rows[0] ? normalizeRow(rows[0] as unknown as ProcessedComment) : null;
	}

	async updateCommentIntent(commentId: number, intent: "work_on_it" | "general_question"): Promise<void> {
		await this.ready;
		await this.sql`UPDATE processed_comments SET intent = ${intent}, updated_at = ${Date.now()} WHERE comment_id = ${commentId}`;
	}

	async attachCommentToWorktree(commentId: number, worktreeId: number): Promise<void> {
		await this.ready;
		await this.sql`UPDATE processed_comments SET worktree_id = ${worktreeId}, status = 'processing', updated_at = ${Date.now()} WHERE comment_id = ${commentId}`;
	}

	async updateCommentStatus(commentId: number, status: "pending" | "dispatched" | "processing" | "completed" | "failed"): Promise<void> {
		await this.ready;
		await this.sql`UPDATE processed_comments SET status = ${status}, updated_at = ${Date.now()} WHERE comment_id = ${commentId}`;
	}

	async getCommentsForWorktree(worktreeId: number): Promise<ProcessedComment[]> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM processed_comments WHERE worktree_id = ${worktreeId} ORDER BY processed_at ASC`;
		return (rows as unknown as ProcessedComment[]).map((row) => normalizeRow(row));
	}

	async completeCommentsForWorktree(worktreeId: number, status: "completed" | "failed"): Promise<void> {
		await this.ready;
		await this.sql`
			UPDATE processed_comments
			SET status = ${status}, updated_at = ${Date.now()}
			WHERE worktree_id = ${worktreeId} AND status IN ('pending', 'processing')
		`;
	}

	/** Atomically move a pending mention to "dispatched"; false when another runner already claimed it. */
	async claimCommentForDispatch(commentId: number): Promise<boolean> {
		await this.ready;
		const rows = await this.sql`
			UPDATE processed_comments
			SET status = 'dispatched', updated_at = ${Date.now()}
			WHERE comment_id = ${commentId} AND status = 'pending'
			RETURNING comment_id
		`;
		return rows.length > 0;
	}

	async isCommentProcessed(commentId: number): Promise<boolean> {
		await this.ready;
		const rows = await this.sql`SELECT 1 FROM processed_comments WHERE comment_id = ${commentId} LIMIT 1`;
		return rows.length > 0;
	}

	// Worktree Operations
	async createWorktree(
		issueNumber: number,
		branchName: string,
		directoryPath: string,
		options?: { commentId?: number; issueTitle?: string; plan?: string; implementationCommands?: string[]; verifyCommands?: string[] }
	): Promise<number> {
		await this.ready;
		const rows = await this.sql`
			INSERT INTO worktrees (comment_id, issue_number, issue_title, branch_name, directory_path, status, created_at, retry_count, plan, implementation_commands, verify_commands)
			VALUES (
				${options?.commentId ?? null},
				${issueNumber},
				${options?.issueTitle ?? null},
				${branchName},
				${directoryPath},
				'active',
				${Date.now()},
				0,
				${options?.plan ?? null},
				${options?.implementationCommands ? JSON.stringify(options.implementationCommands) : null},
				${options?.verifyCommands ? JSON.stringify(options.verifyCommands) : null}
			)
			RETURNING worktree_id
		`;
		return Number((rows[0] as { worktree_id: number }).worktree_id);
	}

	async updateWorktreeLastError(worktreeId: number, error: string): Promise<void> {
		await this.ready;
		await this.sql`UPDATE worktrees SET last_error = ${error} WHERE worktree_id = ${worktreeId}`;
	}

	async updateWorktreeVerifyCommands(worktreeId: number, verifyCommands: string[]): Promise<void> {
		await this.ready;
		await this.sql`UPDATE worktrees SET verify_commands = ${JSON.stringify(verifyCommands)} WHERE worktree_id = ${worktreeId}`;
	}

	async updateWorktreePlan(worktreeId: number, plan: string, implementationCommands: string[], verifyCommands: string[], prTitle?: string): Promise<void> {
		await this.ready;
		await this.sql`
			UPDATE worktrees
			SET plan = ${plan},
				implementation_commands = ${JSON.stringify(implementationCommands)},
				verify_commands = ${JSON.stringify(verifyCommands)},
				pr_title = COALESCE(${prTitle?.trim() || null}, pr_title)
			WHERE worktree_id = ${worktreeId}
		`;
	}

	async markWorktreeReadyForRetry(worktreeId: number): Promise<void> {
		await this.ready;
		await this.sql`UPDATE worktrees SET last_retry_at = NULL WHERE worktree_id = ${worktreeId}`;
	}

	async updateWorktreeStatus(worktreeId: number, status: "active" | "completed" | "failed", prUrl?: string): Promise<void> {
		await this.ready;
		if (status === "completed" || status === "failed") {
			if (prUrl !== undefined) {
				await this.sql`UPDATE worktrees SET status = ${status}, completed_at = ${Date.now()}, pr_url = ${prUrl} WHERE worktree_id = ${worktreeId}`;
			} else {
				await this.sql`UPDATE worktrees SET status = ${status}, completed_at = ${Date.now()} WHERE worktree_id = ${worktreeId}`;
			}
		} else {
			await this.sql`UPDATE worktrees SET status = ${status}, completed_at = NULL WHERE worktree_id = ${worktreeId}`;
		}
	}

	async incrementWorktreeRetry(worktreeId: number): Promise<void> {
		await this.ready;
		await this.sql`UPDATE worktrees SET retry_count = retry_count + 1, last_retry_at = ${Date.now()} WHERE worktree_id = ${worktreeId}`;
	}

	async incrementWorktreeRetryCycle(worktreeId: number): Promise<number> {
		await this.ready;
		const rows = await this.sql`
			UPDATE worktrees
			SET retry_cycles = retry_cycles + 1, last_retry_at = ${Date.now()}
			WHERE worktree_id = ${worktreeId}
			RETURNING retry_cycles
		`;
		return Number((rows[0] as { retry_cycles: number } | undefined)?.retry_cycles ?? 0);
	}

	async resumeWorktreeForMention(worktreeId: number): Promise<void> {
		await this.ready;
		await this.sql`
			UPDATE worktrees
			SET status = 'active', completed_at = NULL, retry_cycles = 0, failure_notified = 0, last_retry_at = ${Date.now()}
			WHERE worktree_id = ${worktreeId}
		`;
	}

	async markFailureNotified(worktreeId: number): Promise<boolean> {
		await this.ready;
		const rows = await this.sql`
			UPDATE worktrees SET failure_notified = 1 WHERE worktree_id = ${worktreeId} AND failure_notified = 0 RETURNING worktree_id
		`;
		return rows.length > 0;
	}

	async markFinalNotified(worktreeId: number): Promise<boolean> {
		await this.ready;
		const rows = await this.sql`
			UPDATE worktrees SET final_notified = 1 WHERE worktree_id = ${worktreeId} AND final_notified = 0 RETURNING worktree_id
		`;
		return rows.length > 0;
	}

	async getActiveWorktrees(): Promise<Worktree[]> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM worktrees WHERE status = 'active' ORDER BY worktree_id ASC`;
		return (rows as unknown as Worktree[]).map((row) => normalizeRow(row));
	}

	async getActiveWorktreesForRetry(olderThanTimestamp: number): Promise<Worktree[]> {
		await this.ready;
		const rows = await this.sql`
			SELECT * FROM worktrees
			WHERE status = 'active' AND (last_retry_at IS NULL OR last_retry_at < ${olderThanTimestamp})
			ORDER BY worktree_id ASC
		`;
		return (rows as unknown as Worktree[]).map((row) => normalizeRow(row));
	}

	async getCompletedWorktreesWithPR(): Promise<Worktree[]> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM worktrees WHERE status = 'completed' AND pr_url IS NOT NULL ORDER BY worktree_id ASC`;
		return (rows as unknown as Worktree[]).map((row) => normalizeRow(row));
	}

	async getWorktreeById(worktreeId: number): Promise<Worktree | null> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM worktrees WHERE worktree_id = ${worktreeId}`;
		return rows[0] ? normalizeRow(rows[0] as unknown as Worktree) : null;
	}

	async getPersistentWorktreeForIssue(issueNumber: number): Promise<Worktree | null> {
		await this.ready;
		const rows = await this.sql`
			SELECT * FROM worktrees
			WHERE issue_number = ${issueNumber}
				AND (status IN ('active', 'failed') OR (status = 'completed' AND pr_url IS NOT NULL))
			ORDER BY created_at DESC
			LIMIT 1
		`;
		return rows[0] ? normalizeRow(rows[0] as unknown as Worktree) : null;
	}

	async getWorktreeByPullRequestNumber(pullRequestNumber: number): Promise<Worktree | null> {
		await this.ready;
		const rows = await this.sql`
			SELECT * FROM worktrees WHERE pr_url LIKE ${`%/pull/${pullRequestNumber}`} ORDER BY created_at DESC LIMIT 1
		`;
		return rows[0] ? normalizeRow(rows[0] as unknown as Worktree) : null;
	}

	async deleteWorktree(worktreeId: number): Promise<void> {
		await this.ready;
		await this.sql`DELETE FROM processing_logs WHERE worktree_id = ${worktreeId}`;
		await this.sql`DELETE FROM worktrees WHERE worktree_id = ${worktreeId}`;
	}

	// Processing Logs Operations
	async logProcessing(worktreeId: number, phase: string, status: string, message: string): Promise<void> {
		await this.ready;
		await this.sql`
			INSERT INTO processing_logs (worktree_id, phase, status, message, created_at)
			VALUES (${worktreeId}, ${phase}, ${status}, ${message}, ${Date.now()})
		`;
	}

	async getProcessingLogs(worktreeId: number): Promise<ProcessingLog[]> {
		await this.ready;
		const rows = await this.sql`SELECT * FROM processing_logs WHERE worktree_id = ${worktreeId} ORDER BY created_at ASC, log_id ASC`;
		return (rows as unknown as ProcessingLog[]).map((row) => normalizeRow(row));
	}

	async close(): Promise<void> {
		await this.ready.catch(() => {});
		await this.sql.close({ timeout: 5 });
		logger.info("Database connection closed");
	}
}
