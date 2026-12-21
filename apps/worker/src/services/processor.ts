import { type DatabaseService, logger, type Worktree } from "@kagchi/robochi-core";
import type { Config } from "../config";
import type { GitHubClient, GitHubIssue, RepoContext } from "../github";
import { type AgentRunner, RepositoryAgentService } from "./agent";
import type { AIService } from "./ai";
import { ClaudeHarnessService } from "./claude-harness";
import { buildRuntimeProfile, formatRuntimeProfile } from "./runtime-profile";
import { GitHubVmService, type VmService } from "./vm";
import { WorktreeService } from "./worktree";

const MAX_VERIFICATION_ATTEMPTS = 3;

const CONVENTIONAL_PREFIX_RULES: Array<[RegExp, string]> = [
	[/^(add|implement|create|introduce|build|support|allow|init|initialize|generate|expose|enable)\b/, "feat"],
	[/^(fix|bug|repair|correct|handle|prevent|stop|avoid)\b/, "fix"],
	[/^(refactor|clean|simplify|rename|move|extract|restructure)\b/, "refactor"],
	[/^(docs?|document|documentation|readme)\b/, "docs"],
	[/^(test|tests|testing|cover)\b/, "test"],
	[/^(perf|optimize|optimise|speed)\b/, "perf"],
	[/^(bump|upgrade|deps|dependencies)\b/, "build"],
	[/^(update|improve|enhance|tweak|adjust|polish|chore)\b/, "chore"]
];

/** Turn an issue title into a conventional-commit style PR title. */
export function buildPullRequestTitle(issue: Pick<GitHubIssue, "title" | "number">): string {
	const title = (issue.title || "").trim().replace(/\.+$/, "");
	const lower = title.toLowerCase();
	const prefix = CONVENTIONAL_PREFIX_RULES.find(([pattern]) => pattern.test(lower))?.[1] ?? "chore";
	return `${prefix}: ${title || `resolve issue`} (#${issue.number})`;
}

interface VerificationResult {
	verified: boolean;
	lastError: string;
}

export class ProcessorService {
	private readonly db: DatabaseService;
	private readonly github: GitHubClient;
	private readonly worktree: WorktreeService;
	private readonly config: Config;
	private readonly agent: AgentRunner;
	private readonly defaultBranch: string;

	constructor(db: DatabaseService, github: GitHubClient, ai: AIService | null, worktree: WorktreeService, repoContext: RepoContext, config: Config, runner?: AgentRunner) {
		this.db = db;
		this.github = github;
		this.worktree = worktree;
		this.config = config;
		this.defaultBranch = repoContext.defaultBranch;
		this.agent = runner ?? new RepositoryAgentService(ai as AIService, worktree, repoContext, config.agentMaxTurns);
	}

	private parseVerifyCommands(value: string | null): string[] {
		if (!value) {
			return [];
		}

		try {
			const parsed = JSON.parse(value) as unknown;
			return Array.isArray(parsed) && parsed.every((command) => typeof command === "string") ? parsed : [];
		} catch {
			return [];
		}
	}

	private async currentRequestText(worktree: Worktree, fallback: string): Promise<string> {
		const comments = await this.db.getCommentsForWorktree(worktree.worktree_id);
		const bodies = comments.map((comment) => comment.comment_body?.trim()).filter((body): body is string => Boolean(body));
		return bodies.length > 0 ? bodies.slice(-5).join("\n\n---\n\n").slice(-12_000) : fallback;
	}

	private async hasNotificationComment(issueNumber: number, marker: string): Promise<boolean> {
		const comments = await this.github.fetchIssueComments(issueNumber);
		return comments.some((comment) => comment.body?.includes(marker));
	}

	private async notifyFailure(worktree: Worktree, issue: GitHubIssue, reason: string): Promise<void> {
		if (worktree.failure_notified === 1) {
			return;
		}

		const marker = `<!-- robochi:worktree:${worktree.worktree_id}:failure -->`;
		if (await this.hasNotificationComment(issue.number, marker)) {
			await this.db.markFailureNotified(worktree.worktree_id);
			return;
		}

		const body = `I couldn't complete this issue automatically after ${this.config.maxRetryCycles} retry cycle(s).

Last error:
${reason.slice(0, 1200)}

Mention me again with additional guidance to resume the same worktree.

${marker}`;

		try {
			await this.github.createIssueComment(issue.number, body);
			await this.db.markFailureNotified(worktree.worktree_id);
			logger.warn(`Posted failure notification for worktree ${worktree.worktree_id}`);
		} catch (error) {
			logger.error(`Failed to post failure notification for worktree ${worktree.worktree_id}`, {
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}

	private async notifySuccess(worktree: Worktree, issue: GitHubIssue, prUrl: string): Promise<void> {
		if (worktree.final_notified === 1) {
			return;
		}

		const marker = `<!-- robochi:worktree:${worktree.worktree_id}:final -->`;
		if (await this.hasNotificationComment(issue.number, marker)) {
			await this.db.markFinalNotified(worktree.worktree_id);
			return;
		}

		try {
			await this.github.createIssueComment(issue.number, `Implemented the requested work and opened a pull request: ${prUrl}\n\n${marker}`);
			await this.db.markFinalNotified(worktree.worktree_id);
			logger.info(`Posted final notification for worktree ${worktree.worktree_id}`);
		} catch (error) {
			logger.error(`Failed to post final notification for worktree ${worktree.worktree_id}`, {
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}

	private async failTerminal(worktreeId: number, issue: GitHubIssue, reason: string, phase = "error"): Promise<void> {
		const worktree = await this.db.getWorktreeById(worktreeId);
		if (!worktree) {
			return;
		}

		await this.db.updateWorktreeStatus(worktreeId, "failed");
		await this.db.updateWorktreeLastError(worktreeId, reason);
		await this.db.completeCommentsForWorktree(worktreeId, "failed");
		await this.db.logProcessing(worktreeId, phase, "failed", reason);
		await this.notifyFailure(worktree, issue, reason);
	}

	private async handleCycleFailure(worktreeId: number, issue: GitHubIssue, reason: string): Promise<void> {
		const worktree = await this.db.getWorktreeById(worktreeId);
		if (!worktree) {
			return;
		}

		await this.db.updateWorktreeLastError(worktreeId, reason);
		const cycles = await this.db.incrementWorktreeRetryCycle(worktreeId);
		if (cycles >= this.config.maxRetryCycles) {
			await this.failTerminal(worktreeId, issue, reason);
			return;
		}

		await this.db.updateWorktreeStatus(worktreeId, "active");
		await this.db.logProcessing(worktreeId, "retry", "scheduled", `Retry cycle ${cycles}/${this.config.maxRetryCycles}: ${reason.slice(0, 500)}`);
		logger.warn(`Worktree ${worktreeId} scheduled for retry cycle ${cycles}/${this.config.maxRetryCycles}`);
	}

	private async verifyWithHealing(worktree: Worktree, issue: GitHubIssue, requestText: string): Promise<VerificationResult> {
		let lastError = "Verification failed";
		let current = worktree;

		for (let attempt = 1; attempt <= MAX_VERIFICATION_ATTEMPTS; attempt++) {
			const profile = await buildRuntimeProfile(current.directory_path);
			if (!profile.supported) {
				throw new Error(profile.unsupportedReasons.join("; ") || "Repository runtime is not supported");
			}

			let verifyCommands = this.parseVerifyCommands(current.verify_commands);
			if (verifyCommands.length === 0) {
				verifyCommands = profile.defaultVerifyCommands;
				if (verifyCommands.length > 0) {
					await this.db.updateWorktreeVerifyCommands(current.worktree_id, verifyCommands);
				}
			}

			if (verifyCommands.length === 0) {
				lastError = "No finite verification command is available";
				await this.db.logProcessing(current.worktree_id, "verification", "failed", lastError);
				return { verified: false, lastError };
			}

			await this.db.logProcessing(current.worktree_id, "verification", "started", `Verification attempt ${attempt}/${MAX_VERIFICATION_ATTEMPTS}`);
			const result = await this.worktree.verifyWorktree(current.directory_path, verifyCommands);
			if (result.success) {
				await this.db.logProcessing(current.worktree_id, "verification", "completed", "Verification passed");
				return { verified: true, lastError: "" };
			}

			lastError = result.errorOutput;
			await this.db.incrementWorktreeRetry(current.worktree_id);
			await this.db.updateWorktreeLastError(current.worktree_id, lastError);
			await this.db.logProcessing(current.worktree_id, "verification", "failed", `Attempt ${attempt}/${MAX_VERIFICATION_ATTEMPTS}: ${lastError.slice(0, 500)}`);

			if (attempt === MAX_VERIFICATION_ATTEMPTS) {
				break;
			}

			await this.db.logProcessing(current.worktree_id, "self_heal", "started", "Generating structured fixes for verification errors");
			try {
				const fix = await this.agent.run({
					directory: current.directory_path,
					issueTitle: current.issue_title || issue.title,
					issueBody: issue.body || "",
					requestText,
					mode: "fix",
					plan: current.plan ?? undefined,
					verifyCommands,
					errorOutput: lastError
				});

				await this.db.updateWorktreePlan(current.worktree_id, fix.plan, [], fix.verifyCommands, fix.prTitle);
				await this.db.logProcessing(current.worktree_id, "self_heal", "completed", fix.plan);
				const refreshed = await this.db.getWorktreeById(current.worktree_id);
				if (refreshed) {
					current = refreshed;
				}
			} catch (healError) {
				const message = healError instanceof Error ? healError.message : String(healError);
				await this.db.logProcessing(current.worktree_id, "self_heal", "failed", message);
				lastError = `${lastError}\n\nSelf-heal failed: ${message}`;
				break;
			}
		}

		return { verified: false, lastError };
	}

	private async deliver(worktree: Worktree, issue: GitHubIssue): Promise<void> {
		const commit = await this.worktree.commitAndPush(worktree.directory_path, worktree.branch_name, issue.number);
		if (!commit.branchAvailable) {
			throw new Error("No changes were produced and no remote branch exists for this issue");
		}

		const plan = worktree.plan || "Implemented the requested issue";
		const verifyCommands = this.parseVerifyCommands(worktree.verify_commands);
		const pr = await this.github.findOrCreatePullRequestForBranch(
			worktree.branch_name,
			this.defaultBranch,
			worktree.pr_title?.trim() || buildPullRequestTitle(issue),
			`## Summary

This PR solves #${issue.number}: ${worktree.issue_title || issue.title}

## What changed

${plan}

## Verification

${verifyCommands.map((command) => `- \`${command}\``).join("\n")}

Closes #${issue.number}`
		);

		await this.db.updateWorktreeStatus(worktree.worktree_id, "completed", pr.html_url);
		await this.db.completeCommentsForWorktree(worktree.worktree_id, "completed");
		await this.db.logProcessing(worktree.worktree_id, "pr_creation", "completed", `Pull request ready: ${pr.html_url}`);
		logger.info(`Pull request ready for issue #${issue.number}: ${pr.html_url}`);

		const refreshed = await this.db.getWorktreeById(worktree.worktree_id);
		if (refreshed) {
			await this.notifySuccess(refreshed, issue, pr.html_url);
		}
	}

	private async executeWorktree(worktree: Worktree, issue: GitHubIssue, requestText: string, forceImplementation: boolean, mode: "implement" | "fix"): Promise<void> {
		try {
			if (!(await this.worktree.pathExists(worktree.directory_path))) {
				await this.failTerminal(worktree.worktree_id, issue, `Worktree directory is missing: ${worktree.directory_path}`, "worktree");
				return;
			}

			let current = worktree;
			let profile = await buildRuntimeProfile(current.directory_path);
			await this.db.logProcessing(current.worktree_id, "runtime_profile", profile.supported ? "supported" : "unsupported", formatRuntimeProfile(profile));
			if (!profile.supported) {
				await this.failTerminal(current.worktree_id, issue, profile.unsupportedReasons.join("; ") || "Repository runtime is not supported", "runtime_profile");
				return;
			}

			const storedVerifyCommands = this.parseVerifyCommands(current.verify_commands);
			if (forceImplementation || !current.plan || storedVerifyCommands.length === 0) {
				await this.db.logProcessing(current.worktree_id, "implementation", "started", "Running structured coding agent");
				const result = await this.agent.run({
					directory: current.directory_path,
					issueTitle: current.issue_title || issue.title,
					issueBody: issue.body || "",
					requestText,
					mode,
					plan: current.plan ?? undefined,
					verifyCommands: storedVerifyCommands
				});

				await this.db.updateWorktreePlan(current.worktree_id, result.plan, [], result.verifyCommands, result.prTitle);
				await this.db.logProcessing(current.worktree_id, "implementation", "completed", result.plan);
				const refreshed = await this.db.getWorktreeById(current.worktree_id);
				if (!refreshed) {
					throw new Error(`Worktree ${current.worktree_id} disappeared`);
				}
				current = refreshed;
			}

			profile = await buildRuntimeProfile(current.directory_path);
			if (!profile.supported) {
				await this.failTerminal(current.worktree_id, issue, profile.unsupportedReasons.join("; ") || "Repository runtime is not supported", "runtime_profile");
				return;
			}

			const verification = await this.verifyWithHealing(current, issue, requestText);
			if (!verification.verified) {
				await this.handleCycleFailure(current.worktree_id, issue, verification.lastError);
				return;
			}

			const ready = await this.db.getWorktreeById(current.worktree_id);
			if (!ready) {
				throw new Error(`Worktree ${current.worktree_id} disappeared`);
			}
			await this.deliver(ready, issue);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`Worktree ${worktree.worktree_id} failed: ${message}`);
			await this.handleCycleFailure(worktree.worktree_id, issue, message);
		}
	}

	async processIssue(issue: GitHubIssue, commentId: number, commentText: string, mentionedBy: string): Promise<void> {
		const issueNumber = issue.number;
		const issueTitle = issue.title;
		logger.info(`Processing issue #${issueNumber} from comment ${commentId} by @${mentionedBy}`);

		let worktreeId: number | null = null;
		try {
			const { directory, branchName } = await this.worktree.createWorktree(issueNumber, issueTitle);
			worktreeId = await this.db.createWorktree(issueNumber, branchName, directory, {
				commentId,
				issueTitle
			});
			await this.db.attachCommentToWorktree(commentId, worktreeId);
			await this.db.logProcessing(worktreeId, "worktree", "created", directory);

			const worktree = await this.db.getWorktreeById(worktreeId);
			if (!worktree) {
				throw new Error(`Worktree ${worktreeId} was not persisted`);
			}
			await this.executeWorktree(worktree, issue, commentText, true, "implement");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`Failed to start issue #${issueNumber}: ${message}`);
			if (worktreeId) {
				await this.handleCycleFailure(worktreeId, issue, message);
			} else {
				await this.db.updateCommentStatus(commentId, "pending");
			}
		}
	}

	async processFollowUp(worktree: Worktree, issue: GitHubIssue, commentId: number, commentText: string): Promise<void> {
		await this.db.resumeWorktreeForMention(worktree.worktree_id);
		await this.db.attachCommentToWorktree(commentId, worktree.worktree_id);
		await this.db.logProcessing(worktree.worktree_id, "follow_up", "started", commentText.slice(0, 500));

		const resumed = await this.db.getWorktreeById(worktree.worktree_id);
		if (!resumed) {
			await this.db.updateCommentStatus(commentId, "failed");
			return;
		}
		await this.executeWorktree(resumed, issue, commentText, true, "fix");
	}

	async retryActiveWorktrees(): Promise<void> {
		const cutoff = Date.now() - this.config.retryInterval;
		const worktrees = await this.db.getActiveWorktreesForRetry(cutoff);
		if (worktrees.length === 0) {
			return;
		}

		logger.info(`Found ${worktrees.length} active worktrees to retry`);
		for (const worktree of worktrees) {
			let issue: GitHubIssue | null = null;
			try {
				issue = await this.github.fetchIssue(worktree.issue_number);
				const requestText = await this.currentRequestText(worktree, issue.body || "Continue implementing the issue");
				const hasPlan = Boolean(worktree.plan) && this.parseVerifyCommands(worktree.verify_commands).length > 0;
				await this.executeWorktree(worktree, issue, requestText, !hasPlan, hasPlan ? "fix" : "implement");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error(`Retry failed for worktree ${worktree.worktree_id}: ${message}`);
				if (issue) {
					await this.handleCycleFailure(worktree.worktree_id, issue, message);
				}
			}
		}
	}

	async cleanupMergedWorktrees(): Promise<void> {
		const completedWorktrees = await this.db.getCompletedWorktreesWithPR();
		if (completedWorktrees.length === 0) {
			return;
		}

		for (const worktree of completedWorktrees) {
			try {
				const match = worktree.pr_url?.match(/\/pull\/(\d+)$/);
				if (!match) {
					logger.warn(`Invalid PR URL for worktree ${worktree.worktree_id}: ${worktree.pr_url}`);
					continue;
				}

				const prNumber = Number.parseInt(match[1], 10);
				const status = await this.github.getPullRequestStatus(prNumber);
				if (status === "merged") {
					await this.worktree.cleanupWorktree(worktree.directory_path);
					await this.db.deleteWorktree(worktree.worktree_id);
					logger.info(`Cleaned up merged worktree ${worktree.worktree_id}`);
				}
			} catch (error) {
				logger.error(`Failed to cleanup worktree ${worktree.worktree_id}`, {
					error: error instanceof Error ? error.message : String(error)
				});
			}
		}
	}
}

function createAgentRunner(config: Config, ai: AIService | null, worktree: WorktreeService, repoContext: RepoContext, vm?: VmService): AgentRunner {
	if (config.agentHarness === "claude") {
		return new ClaudeHarnessService(
			{
				bin: config.claudeBin,
				permissionMode: config.claudePermissionMode,
				timeoutMs: config.claudeTimeoutMs,
				vmWorkflowFile: config.vmWorkflowFile,
				vmRef: repoContext.defaultBranch,
				...(config.claudeModel ? { model: config.claudeModel } : {})
			},
			{ repoContext, worktreeReader: worktree }
		);
	}

	if (!ai) {
		throw new Error("AGENT_HARNESS=openai requires AI_API_BASE_URL, AI_API_KEY and AI_MODEL");
	}
	return new RepositoryAgentService(ai, worktree, repoContext, config.agentMaxTurns, vm);
}

function createProcessor(config: Config, db: DatabaseService, github: GitHubClient, ai: AIService | null, repoContext: RepoContext): ProcessorService {
	const worktree = new WorktreeService({
		basePath: config.worktreeBasePath,
		repoPath: config.repoPath,
		defaultBranch: repoContext.defaultBranch,
		commandTimeoutMs: config.commandTimeoutMs
	});
	const vm = new GitHubVmService(github, config.vmWorkflowFile, repoContext.defaultBranch);
	const runner = createAgentRunner(config, ai, worktree, repoContext, vm);
	return new ProcessorService(db, github, ai, worktree, repoContext, config, runner);
}

export async function processIssue(
	issue: GitHubIssue,
	commentId: number,
	commentText: string,
	mentionedBy: string,
	config: Config,
	db: DatabaseService,
	github: GitHubClient,
	ai: AIService | null
): Promise<void> {
	const repoContext = await github.buildRepoContext();
	const processor = createProcessor(config, db, github, ai, repoContext);
	await processor.processIssue(issue, commentId, commentText, mentionedBy);
}

export async function processFollowUp(
	worktree: Worktree,
	issue: GitHubIssue,
	commentId: number,
	commentText: string,
	config: Config,
	db: DatabaseService,
	github: GitHubClient,
	ai: AIService | null
): Promise<void> {
	const repoContext = await github.buildRepoContext();
	const processor = createProcessor(config, db, github, ai, repoContext);
	await processor.processFollowUp(worktree, issue, commentId, commentText);
}

export async function retryActiveWorktrees(config: Config, db: DatabaseService, github: GitHubClient, ai: AIService | null = null): Promise<void> {
	const repoContext = await github.buildRepoContext();
	const processor = createProcessor(config, db, github, ai, repoContext);
	await processor.retryActiveWorktrees();
}

export async function cleanupMergedWorktrees(db: DatabaseService, github: GitHubClient, config: Config): Promise<void> {
	const repoContext = await github.buildRepoContext();
	const processor = createProcessor(config, db, github, null, repoContext);
	await processor.cleanupMergedWorktrees();
}
