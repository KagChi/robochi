import { logger } from "@kagchi/robochi-core";
import type { RepoContext } from "../github";
import type { AgentChatMessage, AgentToolCall, AgentToolTurn } from "./ai";
import { buildRuntimeProfile, formatRuntimeProfile } from "./runtime-profile";
import type { VmService } from "./vm";
import type { WorktreeService } from "./worktree";

const MAX_TOOL_CALLS_PER_TURN = 10;
const MAX_WRITE_BYTES = 1_500_000;

export interface AgentToolProvider {
	nextToolTurn(messages: AgentChatMessage[], mode: "implement" | "fix"): Promise<AgentToolTurn>;
}

export interface AgentRunOptions {
	directory: string;
	issueTitle: string;
	issueBody: string;
	requestText: string;
	mode: "implement" | "fix";
	plan?: string;
	verifyCommands?: string[];
	errorOutput?: string;
}

export interface AgentRunResult {
	plan: string;
	verifyCommands: string[];
	/** Conventional-commit style PR title written by the agent. */
	prTitle?: string;
}

/**
 * Contract implemented by every coding-agent backend. The OpenAI tool-loop
 * (`RepositoryAgentService`) and the Claude Code harness
 * (`ClaudeHarnessService`) both satisfy it.
 */
export interface AgentRunner {
	run(options: AgentRunOptions): Promise<AgentRunResult>;
}

interface ExecutedTool {
	content: string;
	finished?: boolean;
	plan?: string;
	verifyCommands?: string[];
	prTitle?: string;
}

function truncate(value: string, maxLength = 8000): string {
	return value.length > maxLength ? `${value.slice(0, maxLength)}\n[truncated]` : value;
}

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Tool argument "${name}" must be a non-empty string`);
	}
	return value;
}

function optionalString(value: unknown, name: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Tool argument "${name}" must be a string`);
	}
	return value;
}

function parseArguments(rawArguments: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(rawArguments) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("Tool arguments must be a JSON object");
		}
		return parsed as Record<string, unknown>;
	} catch (error) {
		throw new Error(`Invalid tool arguments: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export class RepositoryAgentService implements AgentRunner {
	private readonly ai: AgentToolProvider;
	private readonly worktree: WorktreeService;
	private readonly repoContext: RepoContext;
	private readonly maxTurns: number;
	private readonly vm?: VmService;

	constructor(ai: AgentToolProvider, worktree: WorktreeService, repoContext: RepoContext, maxTurns: number, vm?: VmService) {
		this.ai = ai;
		this.worktree = worktree;
		this.repoContext = repoContext;
		this.maxTurns = maxTurns;
		this.vm = vm;
	}

	private async buildSystemPrompt(options: AgentRunOptions): Promise<string> {
		const profile = await buildRuntimeProfile(options.directory);
		const tree = await this.worktree.getRepositoryTree(options.directory);

		return `You are Robochi, an autonomous software engineering agent working in an isolated Git worktree.

Use the provided tools to inspect and change the repository. You must call tools rather than describing an action in prose. Read files before replacing them, write complete file contents, and continue until the issue is implemented and internally verified.

Rules:
- Work only inside the current worktree. Tool path validation rejects absolute paths, parent traversal, .git access, and symlinks.
- Aim to complete within 25 tool turns. Do not inspect node_modules or dependency internals; use the repository's supported commands directly.
- Never read, list, grep, find, or run commands against node_modules. The runtime and framework APIs are already known; implement the issue without inspecting dependencies.
- Never use git commands. The worker handles commits, pushes, and pull requests.
- Never use destructive or privileged commands.
- Use run_command only for finite, non-interactive setup, build, lint, and test commands. Never run dev, start, serve, watch, or preview commands.
- Docker supports Bun, Go, Java through ./mvnw or ./gradlew, make/build-essential, and basic shell tools. npm, pnpm, yarn, Python, pip, Cargo, rustup, system mvn, system gradle, and gh are unavailable.
- An empty repository is valid at the start. Choose a supported stack from the issue and create the project files yourself.
- Use create_vm to run a command in a fresh disposable VM (a GitHub Actions container with the repo checked out) when you need a clean runtime; use vm_status to list VM runs or read one run's log tail.
- Do not call finish until the implementation is complete. Finish with a concise plan, optional finite verification commands, and a pr_title: a conventional-commit style pull request title (feat:, fix:, refactor:, docs:, test:, chore:) that describes the change rather than the issue number.

Repository: ${this.repoContext.name}
Description: ${this.repoContext.description || "(none)"}
Language: ${this.repoContext.language || "unknown"}
Default branch: ${this.repoContext.defaultBranch}

${this.repoContext.readme ? `README excerpt:\n${this.repoContext.readme.slice(0, 2500)}` : ""}

Issue title: ${options.issueTitle}
Issue body:
${options.issueBody}

Work request:
${options.requestText}

Mode: ${options.mode}
${options.plan ? `Current plan:\n${options.plan}\n` : ""}${options.verifyCommands?.length ? `Current verification commands:\n${options.verifyCommands.join("\n")}\n` : ""}${options.errorOutput ? `Verification errors to fix:\n${options.errorOutput.slice(0, 6000)}\n` : ""}
Runtime profile:
${formatRuntimeProfile(profile)}

Repository tree:
${tree.length > 0 ? tree.join("\n") : "(empty)"}`;
	}

	private async executeTool(call: AgentToolCall, directory: string, writtenBytes: { value: number }): Promise<ExecutedTool> {
		const args = parseArguments(call.function.arguments);

		switch (call.function.name) {
			case "list_files": {
				const path = optionalString(args.path, "path") ?? ".";
				const files = await this.worktree.listFiles(directory, path);
				return { content: files.length > 0 ? files.join("\n") : "(directory is empty)" };
			}
			case "read_file": {
				const path = requireString(args.path, "path");
				return { content: await this.worktree.readFile(directory, path) };
			}
			case "write_file": {
				const path = requireString(args.path, "path");
				const content = requireString(args.content, "content");
				const nextTotal = writtenBytes.value + Buffer.byteLength(content, "utf8");
				if (nextTotal > MAX_WRITE_BYTES) {
					throw new Error(`Total write limit exceeded (${MAX_WRITE_BYTES} bytes)`);
				}
				await this.worktree.writeFile(directory, path, content);
				writtenBytes.value = nextTotal;
				return { content: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${path}` };
			}
			case "delete_file": {
				const path = requireString(args.path, "path");
				await this.worktree.deleteFile(directory, path);
				return { content: `Deleted ${path}` };
			}
			case "run_command": {
				const command = requireString(args.command, "command");
				const result = await this.worktree.runCommand(directory, command);
				const sections: string[] = [];
				if (result.stdout.trim()) {
					sections.push(`stdout:\n${result.stdout.trim()}`);
				}
				if (result.stderr.trim()) {
					sections.push(`stderr:\n${result.stderr.trim()}`);
				}
				return { content: sections.length > 0 ? sections.join("\n\n") : "(command completed with no output)" };
			}
			case "create_vm":
			case "vm_status": {
				if (!this.vm) {
					return { content: "VM tools are not available in this run." };
				}
				try {
					if (call.function.name === "create_vm") {
						const command = requireString(args.command, "command");
						const label = optionalString(args.label, "label");
						return { content: await this.vm.createVm(command, label) };
					}
					const runId = typeof args.run_id === "number" ? args.run_id : undefined;
					return { content: await this.vm.vmStatus(runId) };
				} catch (error) {
					return { content: `VM tool failed: ${error instanceof Error ? error.message : String(error)}` };
				}
			}
			case "finish": {
				const plan = requireString(args.plan, "plan");
				const verifyCommands = Array.isArray(args.verify_commands) ? args.verify_commands.filter((command): command is string => typeof command === "string") : [];
				const prTitle = optionalString(args.pr_title, "pr_title")?.trim() || undefined;
				return { content: "Implementation finished", finished: true, plan, verifyCommands, ...(prTitle ? { prTitle } : {}) };
			}
			default:
				throw new Error(`Unknown tool: ${call.function.name}`);
		}
	}

	async run(options: AgentRunOptions): Promise<AgentRunResult> {
		const writtenBytes = { value: 0 };
		const messages: AgentChatMessage[] = [
			{ role: "system", content: await this.buildSystemPrompt(options) },
			{ role: "user", content: `Start working on this issue now. You have at most ${this.maxTurns} tool turns.` }
		];
		let plan = options.plan ?? "";
		let requestedVerifyCommands: string[] = [];
		let prTitle: string | undefined;
		let finished = false;

		for (let turn = 0; turn < this.maxTurns; turn++) {
			const assistantTurn = await this.ai.nextToolTurn(messages, options.mode);
			messages.push(assistantTurn.assistantMessage);

			for (const call of assistantTurn.toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN)) {
				let toolResult: ExecutedTool;
				try {
					toolResult = await this.executeTool(call, options.directory, writtenBytes);
					if (toolResult.finished) {
						plan = toolResult.plan ?? plan;
						requestedVerifyCommands = toolResult.verifyCommands ?? [];
						prTitle = toolResult.prTitle ?? prTitle;
						finished = true;
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					toolResult = { content: `Tool error: ${message}` };
					logger.warn(`Tool ${call.function.name} failed: ${message}`);
				}

				messages.push({
					role: "tool",
					tool_call_id: call.id,
					content: truncate(toolResult.content)
				});

				if (finished) {
					break;
				}
			}

			if (finished) {
				break;
			}
		}

		if (!finished) {
			throw new Error(`Agent did not finish within ${this.maxTurns} turns`);
		}

		const finalProfile = await buildRuntimeProfile(options.directory);
		if (!finalProfile.supported) {
			throw new Error(finalProfile.unsupportedReasons.join("; ") || "Repository runtime is not supported");
		}

		if (finalProfile.emptyRepository) {
			throw new Error("The agent finished without creating repository files");
		}

		const verifyCommands = finalProfile.defaultVerifyCommands.length > 0 ? finalProfile.defaultVerifyCommands : Array.from(new Set(requestedVerifyCommands));
		if (verifyCommands.length === 0) {
			throw new Error("No finite verification command is available for the generated project");
		}

		return {
			plan: plan || "Implemented the requested issue",
			verifyCommands,
			...(prTitle ? { prTitle } : {})
		};
	}
}
