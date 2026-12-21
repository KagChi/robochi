import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { logger } from "@kagchi/robochi-core";
import type { RepoContext } from "../github";
import type { AgentRunner, AgentRunOptions, AgentRunResult } from "./agent";
import type { AssistantService, IntentClassification } from "./ai";
import { buildRuntimeProfile, formatRuntimeProfile } from "./runtime-profile";

const execFileAsync = promisify(execFile);

const MAX_PROMPT_CHARS = 60_000;
const MAX_RESULT_CHARS = 8_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** Environment variables forwarded to the Claude Code CLI process. */
const FORWARDED_ENVIRONMENT_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"SHELL",
	"TERM",
	"LANG",
	"LC_ALL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"CI",
	"NO_COLOR",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_MODEL",
	"ANTHROPIC_DEFAULT_OPUS_MODEL",
	"ANTHROPIC_DEFAULT_SONNET_MODEL",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CONFIG_DIR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"AWS_REGION",
	"AWS_PROFILE",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"CLOUD_ML_REGION",
	"ANTHROPIC_VERTEX_PROJECT_ID",
	"GH_TOKEN",
	"GH_REPO",
	"IS_SANDBOX"
];

const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] as const;
export type ClaudePermissionMode = (typeof PERMISSION_MODES)[number];

export interface ClaudeHarnessConfig {
	bin: string;
	model?: string;
	permissionMode: ClaudePermissionMode;
	timeoutMs: number;
	extraArgs?: string[];
	/** Workflow file the agent's `create_vm` tool dispatches (GitHub Actions container). */
	vmWorkflowFile?: string;
	/** Git ref the VM workflow runs against. */
	vmRef?: string;
	/** Path to the MCP server script that exposes create_vm / vm_status. */
	vmMcpServerPath?: string;
}

export interface ClaudeJsonResult {
	type?: string;
	subtype?: string;
	is_error?: boolean;
	result?: string;
	api_error?: string;
	num_turns?: number;
	total_cost_usd?: number;
	session_id?: string;
	duration_ms?: number;
}

const DEFAULT_HARNESS_CONFIG: ClaudeHarnessConfig = {
	bin: "claude",
	permissionMode: "bypassPermissions",
	timeoutMs: 1_800_000
};

function truncate(value: string, maxLength: number): string {
	return value.length > maxLength ? `${value.slice(0, maxLength)}\n[truncated]` : value;
}

/**
 * Extract the JSON result object printed by `claude -p --output-format json`.
 * Some CLI versions print extra lines before/after the JSON payload, so fall
 * back to scanning from the last `{` when a straight parse fails.
 */
/** Pull a `PR_TITLE: …` line out of the agent summary; returns the rest as the summary. */
export function extractPullRequestTitle(text: string): { title?: string; summary: string } {
	let title: string | undefined;
	const kept: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*PR_TITLE:\s*(.+?)\s*$/i.exec(line);
		if (match && !title) {
			title = match[1].replace(/^[\s"'`]+|[\s"'`]+$/g, "").trim() || undefined;
			continue;
		}
		kept.push(line);
	}
	return { title, summary: kept.join("\n").trim() };
}

export function parseClaudeJsonResult(raw: string): ClaudeJsonResult {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("Claude harness returned no output");
	}

	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as ClaudeJsonResult;
		}
	} catch {
		// Fall through to the line-by-line extraction below.
	}

	const lines = trimmed.split(/\r?\n/);
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trim();
		if (!line.startsWith("{")) {
			continue;
		}
		try {
			const parsed = JSON.parse(line) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as ClaudeJsonResult;
			}
		} catch {
			// Keep scanning older lines.
		}
	}

	throw new Error("Claude harness returned output that is not valid JSON");
}

/** Build the argv passed to the Claude Code CLI. Exported for tests. */
export function buildClaudeArgs(prompt: string, config: ClaudeHarnessConfig, options: { tools?: "none" | "default"; systemPrompt?: string; mcpConfig?: string } = {}): string[] {
	const args = ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--permission-mode", config.permissionMode];

	if (config.model) {
		args.push("--model", config.model);
	}
	if (options.systemPrompt) {
		args.push("--append-system-prompt", options.systemPrompt);
	}
	if (options.tools === "none") {
		args.push("--tools", "");
	}
	if (options.mcpConfig) {
		args.push("--mcp-config", options.mcpConfig);
	}
	if (config.extraArgs?.length) {
		args.push(...config.extraArgs);
	}

	return args;
}

function claudeEnvironment(config: ClaudeHarnessConfig): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const key of FORWARDED_ENVIRONMENT_KEYS) {
		const value = process.env[key];
		if (value !== undefined) {
			environment[key] = value;
		}
	}
	// The MCP server that backs the agent's create_vm / vm_status tools reads these.
	environment.ROBOCHI_VM_WORKFLOW_FILE = config.vmWorkflowFile ?? "robochi-vm.yml";
	environment.ROBOCHI_VM_REF = config.vmRef ?? "main";
	return environment;
}

function buildAgentPrompt(options: AgentRunOptions, repoContext: RepoContext | null, runtimeProfileText: string, tree: string[]): string {
	const contextLines: string[] = [
		"You are Robochi, an autonomous software engineering agent working in an isolated Git worktree.",
		"Your current working directory is the repository worktree root. Use the Read, Write, Edit, Glob, Grep and Bash tools to inspect and change it.",
		"",
		"Rules:",
		"- Work only inside the current working directory (the worktree). Do not read or write paths outside it.",
		"- Do not run git commands that change history or remote state (git commit, git push, git checkout, git branch, git reset, git worktree). The worker handles commits, pushes and pull requests for you. `git status` and `git diff` are fine.",
		"- Never inspect node_modules or dependency internals unless the issue explicitly requires it.",
		"- Keep Bash commands finite and non-interactive. Never start dev, start, serve, watch or preview servers.",
		"- Implement the issue completely, then run the repository's verification commands (build, type-check, lint, tests) and fix any failures before finishing.",
		"- Finish with a concise summary of what you changed and which commands you ran to verify it.",
		"- Add one line `PR_TITLE: <title>` to that final message: a conventional-commit style pull request title (feat:, fix:, refactor:, docs:, test:, chore:) that describes the change itself, not the issue number.",
		"- You have two extra tools through MCP: `create_vm` (spawns a fresh disposable GitHub Actions container with Bun 1.5 and the repository checked out, and runs a shell command in it) and `vm_status` (lists VM runs or reads one run's status and log tail). Use `create_vm` when you need a clean runtime or an isolated environment for a command, then poll `vm_status` for the result."
	];

	if (repoContext) {
		contextLines.push(
			"",
			`Repository: ${repoContext.name}`,
			`Description: ${repoContext.description || "(none)"}`,
			`Language: ${repoContext.language || "unknown"}`,
			`Default branch: ${repoContext.defaultBranch}`
		);
		if (repoContext.readme) {
			contextLines.push("", "README excerpt:", repoContext.readme.slice(0, 2500));
		}
	}

	contextLines.push("", `Issue title: ${options.issueTitle}`, "Issue body:", options.issueBody || "(none)", "", "Work request:", options.requestText || "(none)", "", `Mode: ${options.mode}`);

	if (options.plan) {
		contextLines.push("", "Current plan:", options.plan);
	}
	if (options.verifyCommands?.length) {
		contextLines.push("", "Current verification commands:", options.verifyCommands.join("\n"));
	}
	if (options.errorOutput) {
		contextLines.push("", "Verification errors to fix:", options.errorOutput.slice(0, 6000));
	}

	contextLines.push("", "Runtime profile:", runtimeProfileText, "", "Repository tree:", tree.length > 0 ? tree.join("\n") : "(empty)", "", "Start working on this issue now.");

	return truncate(contextLines.join("\n"), MAX_PROMPT_CHARS);
}

export class ClaudeHarnessService implements AgentRunner, AssistantService {
	private readonly config: ClaudeHarnessConfig;
	private repoContext: RepoContext | null;
	private readonly worktreeReader: { getRepositoryTree(directory: string): Promise<string[]> } | null;

	constructor(config: Partial<ClaudeHarnessConfig> = {}, deps: { repoContext?: RepoContext | null; worktreeReader?: { getRepositoryTree(directory: string): Promise<string[]> } | null } = {}) {
		this.config = { ...DEFAULT_HARNESS_CONFIG, ...config };
		this.repoContext = deps.repoContext ?? null;
		this.worktreeReader = deps.worktreeReader ?? null;
	}

	private async execClaude(prompt: string, options: { cwd: string; tools?: "none" | "default"; systemPrompt?: string; mcpConfig?: string }): Promise<ClaudeJsonResult> {
		const args = buildClaudeArgs(prompt, this.config, { tools: options.tools, systemPrompt: options.systemPrompt, mcpConfig: options.mcpConfig });
		const startedAt = Date.now();

		let stdout = "";
		let stderr = "";
		try {
			const result = (await execFileAsync(this.config.bin, args, {
				cwd: options.cwd,
				env: claudeEnvironment(this.config),
				encoding: "utf8",
				timeout: this.config.timeoutMs,
				maxBuffer: MAX_BUFFER_BYTES
			})) as unknown as { stdout?: string; stderr?: string };
			stdout = result.stdout ?? "";
			stderr = result.stderr ?? "";
		} catch (error) {
			const failure = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
			stdout = failure.stdout ?? "";
			stderr = failure.stderr ?? "";
			if (failure.killed) {
				throw new Error(`Claude harness timed out after ${this.config.timeoutMs}ms`);
			}
			if (!stdout.trim()) {
				const details = [failure.message, stderr].filter(Boolean).join("\n");
				throw new Error(`Claude harness failed to run: ${details || "unknown error"}`);
			}
			// Claude Code can exit non-zero while still printing a structured result payload.
		}

		const durationMs = Date.now() - startedAt;
		const parsed = parseClaudeJsonResult(stdout);
		const cost = typeof parsed.total_cost_usd === "number" ? `$${parsed.total_cost_usd.toFixed(4)}` : "n/a";
		logger.info(`Claude harness turn finished in ${durationMs}ms (turns=${parsed.num_turns ?? "?"}, cost=${cost})`);

		if (parsed.is_error || (parsed.subtype && parsed.subtype !== "success")) {
			const reason = parsed.result || parsed.api_error || `subtype=${parsed.subtype}`;
			throw new Error(`Claude harness error: ${reason}`);
		}

		return parsed;
	}

	/** MCP config that gives the agent the create_vm / vm_status tools, when the script is on disk. */
	private vmMcpConfig(): string | undefined {
		if (!process.env.GH_TOKEN || !process.env.GH_REPO) {
			return undefined;
		}
		const script = this.config.vmMcpServerPath ?? path.resolve(process.cwd(), "apps/worker/src/services/vm-mcp-server.mjs");
		if (!fs.existsSync(script)) {
			logger.warn(`VM MCP server not found at ${script}; create_vm tool disabled`);
			return undefined;
		}
		return JSON.stringify({ mcpServers: { "robochi-vm": { command: "bun", args: [script] } } });
	}

	async run(options: AgentRunOptions): Promise<AgentRunResult> {
		const runtimeProfile = await buildRuntimeProfile(options.directory);
		const runtimeProfileText = formatRuntimeProfile(runtimeProfile);
		let tree: string[] = [];
		if (this.worktreeReader) {
			try {
				tree = await this.worktreeReader.getRepositoryTree(options.directory);
			} catch (error) {
				logger.warn(`Claude harness could not read repository tree: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const prompt = buildAgentPrompt(options, this.repoContext, runtimeProfileText, tree);
		const parsed = await this.execClaude(prompt, { cwd: options.directory, tools: "default", mcpConfig: this.vmMcpConfig() });
		const { title: prTitle, summary: strippedSummary } = extractPullRequestTitle((parsed.result ?? "").trim());
		const summary = truncate(strippedSummary, MAX_RESULT_CHARS) || "Implemented the requested issue";

		return {
			plan: summary,
			verifyCommands: options.verifyCommands ?? [],
			...(prTitle ? { prTitle } : {})
		};
	}

	private async complete(prompt: string, cwd = process.cwd()): Promise<string> {
		const parsed = await this.execClaude(prompt, { cwd, tools: "none" });
		const result = (parsed.result ?? "").trim();
		if (!result) {
			throw new Error("Claude harness returned an empty response");
		}
		return result;
	}

	async classifyIntent(issueTitle: string, issueBody: string, commentText: string): Promise<IntentClassification> {
		const explicitWorkRequest = /\b(work on|implement|fix|develop|solve|continue|go ahead|do it|create (?:a )?(?:pr|pull request)|open (?:a )?(?:pr|pull request))\b/i;
		if (explicitWorkRequest.test(commentText)) {
			return "work_on_it";
		}

		const prompt = `Classify the user's GitHub comment about an issue as either "work_on_it" or "general_question".

Use "work_on_it" when the user explicitly asks you to implement, fix, develop, work on, solve, continue, or open a pull request for the issue.
Use "general_question" when the user only asks for information, clarification, help, or discussion.

Issue Title: ${issueTitle}

Issue Body:
${issueBody}

Comment:
${commentText}

Respond with only one label: work_on_it or general_question.`;

		const answer = (await this.complete(prompt)).toLowerCase();
		if (answer.includes("work_on_it")) {
			return "work_on_it";
		}
		if (answer.includes("general_question")) {
			return "general_question";
		}

		logger.warn(`Unexpected Claude intent classification response: ${answer.slice(0, 120)}, defaulting to general_question`);
		return "general_question";
	}

	async answerQuestion(repoContext: RepoContext, issueTitle: string, issueBody: string, commentText: string): Promise<string> {
		const prompt = `You are a helpful GitHub bot assistant working on the repository ${repoContext.name}.

Repository context:
- Language: ${repoContext.language || "unknown"}
- Description: ${repoContext.description || "(none)"}
- Default branch: ${repoContext.defaultBranch}
- Root files: ${repoContext.tree.join(", ") || "(empty)"}

${repoContext.readme ? `README (excerpt):\n${repoContext.readme.slice(0, 3000)}` : ""}

Answer the user's question about the issue concisely and accurately.

Be:
- Direct and to the point
- Technical but clear
- Markdown formatted when helpful
- Specific to THIS repository's stack and conventions

Do not offer to implement the solution unless explicitly asked.

Issue Title: ${issueTitle}

Issue Body:
${issueBody}

User Question:
${commentText}

Answer:`;

		return this.complete(prompt);
	}

	/** Update the repo context used in agent prompts after the worker fetches it. */
	setRepoContext(repoContext: RepoContext | null): void {
		this.repoContext = repoContext;
	}
}

export function createClaudeHarness(
	config: ClaudeHarnessConfig,
	repoContext: RepoContext | null,
	worktreeReader?: { getRepositoryTree(directory: string): Promise<string[]> } | null
): ClaudeHarnessService {
	return new ClaudeHarnessService(config, { repoContext, worktreeReader });
}

export { PERMISSION_MODES };
