import { DatabaseService, logger, type ProcessedComment } from "@kagchi/robochi-core";
import { type Config, loadConfig } from "./config";
import { GitHubClient, type GitHubIssue } from "./github";
import { AIService, type AssistantService } from "./services/ai";
import { ClaudeHarnessService } from "./services/claude-harness";
import { configureGitIdentity } from "./services/git-identity";
import { containsBotMention } from "./services/mentions";
import { cleanupMergedWorktrees, processFollowUp, processIssue, retryActiveWorktrees } from "./services/processor";

let isShuttingDown = false;

function createAssistant(config: Config): AssistantService {
	if (config.agentHarness === "claude") {
		return new ClaudeHarnessService({
			bin: config.claudeBin,
			permissionMode: config.claudePermissionMode,
			timeoutMs: config.claudeTimeoutMs,
			...(config.claudeModel ? { model: config.claudeModel } : {})
		});
	}

	if (!config.aiApiBaseUrl || !config.aiApiKey || !config.aiModel) {
		throw new Error("AGENT_HARNESS=openai requires AI_API_BASE_URL, AI_API_KEY and AI_MODEL");
	}
	return new AIService(config.aiApiBaseUrl, config.aiApiKey, config.aiModel);
}

async function processQueuedComment(
	issue: GitHubIssue,
	request: ProcessedComment,
	botUsername: string,
	config: Config,
	db: DatabaseService,
	githubClient: GitHubClient,
	assistant: AssistantService,
	aiService: AIService | null
): Promise<void> {
	let intent = request.intent;

	try {
		if (!intent) {
			intent = await assistant.classifyIntent(issue.title, issue.body || "", request.comment_body || "");
			await db.updateCommentIntent(request.comment_id, intent);
		}

		if (intent === "general_question") {
			const repoContext = await githubClient.buildRepoContext();
			const answer = await assistant.answerQuestion(repoContext, issue.title, issue.body || "", request.comment_body || "");
			await githubClient.createIssueComment(issue.number, answer);
			await db.updateCommentStatus(request.comment_id, "completed");
			logger.info(`Answered @${botUsername} mention on issue #${issue.number}`);
			return;
		}

		const existingJob = await db.getPersistentWorktreeForIssue(issue.number);
		if (existingJob) {
			logger.info(`Attaching mention to existing worktree ${existingJob.worktree_id} for issue #${issue.number}`);
			await processFollowUp(existingJob, issue, request.comment_id, request.comment_body || "", config, db, githubClient, aiService);
		} else {
			await processIssue(issue, request.comment_id, request.comment_body || "", request.mentioned_by, config, db, githubClient, aiService);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error(`Failed to process comment ${request.comment_id} on issue #${issue.number}: ${message}`);
		if (intent === "general_question") {
			await db.updateCommentStatus(request.comment_id, "pending");
		} else {
			const job = await db.getPersistentWorktreeForIssue(issue.number);
			if (!job) {
				await db.updateCommentStatus(request.comment_id, "pending");
			}
		}
	}
}

/**
 * Claim a pending mention and dispatch a workflow run for it: every task gets
 * its own fresh GitHub-hosted runner (VM), which is the worker's unit of work.
 */
async function dispatchTask(issue: GitHubIssue, commentId: number, config: Config, db: DatabaseService, githubClient: GitHubClient): Promise<boolean> {
	const claimed = await db.claimCommentForDispatch(commentId);
	if (!claimed) {
		return false;
	}
	try {
		const repoContext = await githubClient.buildRepoContext();
		await githubClient.dispatchWorkflow(config.workflowFile, repoContext.defaultBranch, {
			issue_number: String(issue.number),
			comment_id: String(commentId)
		});
		logger.info(`Dispatched a fresh runner for issue #${issue.number} (comment ${commentId})`);
		return true;
	} catch (error) {
		await db.updateCommentStatus(commentId, "pending");
		throw error;
	}
}

async function processComments(
	issues: GitHubIssue[],
	botUsername: string,
	config: Config,
	db: DatabaseService,
	githubClient: GitHubClient,
	assistant: AssistantService,
	aiService: AIService | null
): Promise<void> {
	for (const issue of issues) {
		if (issue.pull_request) {
			continue;
		}

		try {
			const comments = await githubClient.fetchIssueComments(issue.number);
			for (const comment of comments) {
				if (config.targetCommentId !== undefined && comment.id !== config.targetCommentId) {
					continue;
				}
				if (comment.user?.login === botUsername) {
					continue;
				}

				const existing = await db.getCommentRequest(comment.id);
				if (existing) {
					if (existing.status === "pending") {
						if (config.dispatchMode) {
							await dispatchTask(issue, comment.id, config, db, githubClient);
						} else {
							await processQueuedComment(issue, existing, botUsername, config, db, githubClient, assistant, aiService);
						}
					} else if (existing.status === "dispatched" && config.targetCommentId === comment.id) {
						// This run was dispatched by the scheduler for this mention: do the work here.
						await processQueuedComment(issue, existing, botUsername, config, db, githubClient, assistant, aiService);
					}
					continue;
				}

				const body = comment.body || "";
				if (!containsBotMention(body, botUsername)) {
					continue;
				}

				await db.enqueueComment({
					commentId: comment.id,
					issueNumber: issue.number,
					issueTitle: issue.title,
					body,
					mentionedBy: comment.user?.login || "unknown"
				});

				const queued = await db.getCommentRequest(comment.id);
				if (queued?.status === "pending") {
					if (config.dispatchMode) {
						await dispatchTask(issue, comment.id, config, db, githubClient);
					} else {
						await processQueuedComment(issue, queued, botUsername, config, db, githubClient, assistant, aiService);
					}
				}
			}
		} catch (error) {
			logger.error(`Error processing issue #${issue.number}`, {
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}
}

async function main(): Promise<void> {
	let db: DatabaseService | null = null;

	try {
		const config = loadConfig();
		logger.info("Worker starting...", {
			repo: config.ghRepo,
			pollInterval: config.pollInterval,
			retryInterval: config.retryInterval,
			maxRetryCycles: config.maxRetryCycles
		});

		db = new DatabaseService(config.databaseUrl);
		const githubClient = new GitHubClient(config.ghToken, config.ghRepo);
		const assistant = createAssistant(config);
		const aiService = assistant instanceof AIService ? assistant : null;
		let botUsername: string;
		let gitIdentity: ReturnType<typeof configureGitIdentity>;
		if (config.botUsername) {
			// GitHub Actions (or a GitHub App installation token) cannot call GET /user,
			// so the bot login and commit identity are provided via configuration.
			botUsername = config.botUsername;
			gitIdentity = configureGitIdentity({ login: botUsername, id: 0, email: `${botUsername}@users.noreply.github.com` });
		} else {
			const authenticatedUser = await githubClient.getAuthenticatedUser();
			botUsername = authenticatedUser.login;
			gitIdentity = configureGitIdentity(authenticatedUser);
		}
		logger.info(`Authenticated as @${botUsername}`);
		logger.info(`Agent harness: ${config.agentHarness}`);
		logger.info(`Git commits will use the ${gitIdentity.name} identity`);

		let backoffDelay = 0;
		const maxBackoff = 300_000;
		let lastRetryCheck = 0;
		const loopStartedAt = Date.now();

		while (!isShuttingDown) {
			try {
				const issues = await githubClient.fetchIssues();
				logger.info(`Fetched ${issues.length} open issues from ${config.ghRepo}`);
				const scopedIssues = config.targetIssue ? issues.filter((issue) => issue.number === config.targetIssue) : issues;
				await processComments(scopedIssues, botUsername, config, db, githubClient, assistant, aiService);

				const now = Date.now();
				if (now - lastRetryCheck >= config.retryInterval) {
					try {
						await retryActiveWorktrees(config, db, githubClient, aiService);
					} catch (error) {
						logger.error("Error during retry task", {
							error: error instanceof Error ? error.message : String(error)
						});
					}

					try {
						await cleanupMergedWorktrees(db, githubClient, config);
					} catch (error) {
						logger.error("Error during cleanup task", {
							error: error instanceof Error ? error.message : String(error)
						});
					}

					lastRetryCheck = now;
				}

				backoffDelay = 0;
				await new Promise((resolve) => setTimeout(resolve, config.pollInterval));
				if (config.loopForMs) {
					if (Date.now() - loopStartedAt >= config.loopForMs) {
						logger.info(`LOOP_FOR_MS (${config.loopForMs}ms) elapsed; exiting`);
						break;
					}
				} else if (config.runOnce) {
					logger.info("RUN_ONCE set; exiting after a single cycle");
					break;
				}
			} catch (error) {
				backoffDelay = Math.min(backoffDelay === 0 ? 5000 : backoffDelay * 2, maxBackoff);
				logger.error(`Error in main loop, retrying in ${backoffDelay}ms`, {
					error: error instanceof Error ? error.message : String(error)
				});
				await new Promise((resolve) => setTimeout(resolve, backoffDelay));
			}
		}

		logger.info("Worker stopped");
	} catch (error) {
		logger.error("Fatal error:", {
			error: error instanceof Error ? error.message : String(error)
		});
		process.exit(1);
	} finally {
		if (db) {
			await db.close();
		}
	}
}

process.on("SIGINT", () => {
	logger.info("Received SIGINT, shutting down gracefully...");
	isShuttingDown = true;
});

process.on("SIGTERM", () => {
	logger.info("Received SIGTERM, shutting down gracefully...");
	isShuttingDown = true;
});

main();
