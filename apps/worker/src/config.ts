/**
 * Configuration loader with zod schema validation
 */
import { z } from "zod";

const permissionModes = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] as const;

const configSchema = z
	.object({
		ghToken: z.string().min(1, "GH_TOKEN is required"),
		ghRepo: z
			.string()
			.min(1, "GH_REPO is required")
			.regex(/^[^/]+\/[^/]+$/, "GH_REPO must be in format: owner/repo"),
		pollInterval: z.number().int().positive().default(30000),
		agentHarness: z.enum(["claude", "openai"]).default("claude"),
		aiApiBaseUrl: z.string().url("AI_API_BASE_URL must be a valid URL").optional(),
		aiApiKey: z.string().min(1, "AI_API_KEY is required").optional(),
		aiModel: z.string().min(1, "AI_MODEL is required").optional(),
		claudeBin: z.string().min(1, "CLAUDE_BIN must not be empty").default("claude"),
		claudeModel: z.string().min(1).optional(),
		claudePermissionMode: z.enum(permissionModes).default("bypassPermissions"),
		claudeTimeoutMs: z.number().int().positive().default(1_800_000),
		worktreeBasePath: z.string().min(1, "WORKTREE_BASE_PATH is required"),
		repoPath: z.string().min(1, "REPO_PATH is required").default("./repo"),
		databaseUrl: z
			.string()
			.min(1, "DATABASE_URL is required")
			.regex(/^postgres(ql)?:\/\//, "DATABASE_URL must be a postgres:// connection string"),
		maxRetryCycles: z.number().int().positive().default(3),
		retryInterval: z.number().int().positive().default(300000),
		agentMaxTurns: z.number().int().positive().default(50),
		commandTimeoutMs: z.number().int().positive().default(600000),
		runOnce: z.boolean().default(false),
		loopForMs: z.number().int().positive().optional(),
		dispatchMode: z.boolean().default(false),
		workflowFile: z.string().min(1).default("robochi.yml"),
		vmWorkflowFile: z.string().min(1).default("robochi-vm.yml"),
		targetIssue: z.number().int().positive().optional(),
		targetCommentId: z.number().int().positive().optional(),
		botUsername: z.string().min(1).optional()
	})
	.superRefine((value, ctx) => {
		if (value.agentHarness !== "openai") {
			return;
		}
		const required: Array<[keyof typeof value, string]> = [
			["aiApiBaseUrl", "AI_API_BASE_URL"],
			["aiApiKey", "AI_API_KEY"],
			["aiModel", "AI_MODEL"]
		];
		for (const [key, envName] of required) {
			if (!value[key]) {
				ctx.addIssue({ code: "custom", path: [key], message: `${envName} is required when AGENT_HARNESS=openai` });
			}
		}
	});

export type Config = z.infer<typeof configSchema>;

function optionalNumber(value: string | undefined, fallback: number): number {
	return value ? parseInt(value, 10) : fallback;
}

export function loadConfig(): Config {
	const rawConfig = {
		ghToken: process.env.GH_TOKEN,
		ghRepo: process.env.GH_REPO,
		pollInterval: optionalNumber(process.env.POLL_INTERVAL, 30000),
		agentHarness: (process.env.AGENT_HARNESS || "claude").toLowerCase(),
		aiApiBaseUrl: process.env.AI_API_BASE_URL || undefined,
		aiApiKey: process.env.AI_API_KEY || undefined,
		aiModel: process.env.AI_MODEL || undefined,
		claudeBin: process.env.CLAUDE_BIN || "claude",
		claudeModel: process.env.CLAUDE_MODEL || undefined,
		claudePermissionMode: process.env.CLAUDE_PERMISSION_MODE || "bypassPermissions",
		claudeTimeoutMs: optionalNumber(process.env.CLAUDE_TIMEOUT_MS, 1_800_000),
		worktreeBasePath: process.env.WORKTREE_BASE_PATH,
		repoPath: process.env.REPO_PATH || "./repo",
		databaseUrl: process.env.DATABASE_URL,
		maxRetryCycles: optionalNumber(process.env.MAX_RETRY_CYCLES, 3),
		retryInterval: optionalNumber(process.env.RETRY_INTERVAL_MS, 300000),
		agentMaxTurns: optionalNumber(process.env.AGENT_MAX_TURNS, 50),
		commandTimeoutMs: optionalNumber(process.env.COMMAND_TIMEOUT_MS, 600000),
		runOnce: process.env.RUN_ONCE === "1" || process.env.RUN_ONCE === "true",
		loopForMs: process.env.LOOP_FOR_MS ? optionalNumber(process.env.LOOP_FOR_MS, 0) || undefined : undefined,
		dispatchMode: process.env.DISPATCH_MODE === "1" || process.env.DISPATCH_MODE === "true",
		workflowFile: process.env.ROBOCHI_WORKFLOW_FILE || "robochi.yml",
		vmWorkflowFile: process.env.ROBOCHI_VM_WORKFLOW_FILE || "robochi-vm.yml",
		targetIssue: process.env.TARGET_ISSUE ? optionalNumber(process.env.TARGET_ISSUE, 0) || undefined : undefined,
		targetCommentId: process.env.TARGET_COMMENT_ID ? optionalNumber(process.env.TARGET_COMMENT_ID, 0) || undefined : undefined,
		botUsername: process.env.BOT_USERNAME || undefined
	};

	return configSchema.parse(rawConfig);
}
