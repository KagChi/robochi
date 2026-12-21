import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { DatabaseService } from "@kagchi/robochi-core";
import { SQL } from "bun";
import type { Config } from "../config";
import type { GitHubClient, GitHubIssue, RepoContext } from "../github";
import type { AgentChatMessage, AgentToolCall, AgentToolTurn, AIService } from "./ai";
import { buildPullRequestTitle, ProcessorService } from "./processor";
import { WorktreeService } from "./worktree";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];
const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const schema = `robochi_processor_test_${process.pid}`;

/** Direct (non-pooler) connection pinned to the test schema: Neon's pooler rejects startup options. */
function schemaUrl(baseUrl: string, name: string): string {
	const url = new URL(baseUrl);
	url.hostname = url.hostname.replace("-pooler.", ".");
	url.searchParams.set("options", `-c search_path=${name}`);
	return url.toString();
}
const describeProcessor = DATABASE_URL ? describe : describe.skip;
const databases: DatabaseService[] = [];

let admin: SQL | null = null;

beforeAll(async () => {
	if (!DATABASE_URL) {
		return;
	}
	admin = new SQL(schemaUrl(DATABASE_URL, "public"), { max: 1 });
	await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await admin.unsafe(`CREATE SCHEMA ${schema}`);
});

beforeEach(async () => {
	if (!admin) {
		return;
	}
	await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await admin.unsafe(`CREATE SCHEMA ${schema}`);
});

afterAll(async () => {
	if (admin) {
		await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await admin.close();
	}
});

function toolCall(name: string, args: Record<string, unknown>, index = 0): AgentToolCall {
	return {
		id: `call_${name}_${index}`,
		type: "function",
		function: { name, arguments: JSON.stringify(args) }
	};
}

function toolTurn(calls: AgentToolCall[]): AgentToolTurn {
	return {
		assistantMessage: { role: "assistant", content: null, tool_calls: calls },
		toolCalls: calls
	};
}

class ScriptedAI {
	private turn = 0;
	private readonly turns: AgentToolTurn[];

	constructor(turns: AgentToolTurn[]) {
		this.turns = turns;
	}

	async nextToolTurn(_messages: AgentChatMessage[], _mode: "implement" | "fix"): Promise<AgentToolTurn> {
		return this.turns[this.turn++] ?? toolTurn([toolCall("finish", { plan: "Done" })]);
	}
}

async function git(cwd: string, args: string[]): Promise<string> {
	const result = await execFileAsync("git", args, { cwd, encoding: "utf8" });
	return String(result.stdout);
}

interface ProcessorFixture {
	remotePath: string;
	db: DatabaseService;
	processor: ProcessorService;
	issue: GitHubIssue;
	comments: string[];
	pullRequests: Array<{ head: string; base: string; title: string }>;
}

async function createFixture(aiTurns: AgentToolTurn[], maxRetryCycles = 3): Promise<ProcessorFixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-processor-"));
	temporaryDirectories.push(root);
	const remotePath = path.join(root, "remote.git");
	const repoPath = path.join(root, "repo");
	await git(root, ["init", "--bare", remotePath]);
	await git(root, ["clone", remotePath, repoPath]);
	await git(repoPath, ["config", "user.email", "robochi@example.com"]);
	await git(repoPath, ["config", "user.name", "Robochi Bot"]);

	const db = new DatabaseService(schemaUrl(DATABASE_URL as string, schema));
	databases.push(db);
	const worktree = new WorktreeService({
		basePath: path.join(root, "worktrees"),
		repoPath,
		defaultBranch: "main",
		commandTimeoutMs: 30_000
	});
	const repoContext: RepoContext = {
		name: "kagchi/repo-test",
		description: "",
		language: null,
		defaultBranch: "main",
		tree: [],
		readme: null
	};
	const ai = new ScriptedAI(aiTurns);
	const issue = { number: 1, title: "Init Bun project", body: "Create the initial project", pull_request: undefined } as GitHubIssue;
	const comments: string[] = [];
	const pullRequests: Array<{ head: string; base: string; title: string }> = [];
	const github = {
		fetchIssueComments: async () => comments.map((body, index) => ({ id: index + 1, body, user: { login: "robochi" } })),
		createIssueComment: async (_issueNumber: number, body: string) => {
			comments.push(body);
			return { body } as never;
		},
		findOrCreatePullRequestForBranch: async (head: string, base: string, title: string) => {
			pullRequests.push({ head, base, title });
			return { html_url: "https://github.com/kagchi/repo-test/pull/12", number: 12 } as never;
		}
	} as unknown as GitHubClient;
	const config = {
		ghToken: "token",
		ghRepo: "kagchi/repo-test",
		pollInterval: 30_000,
		aiApiBaseUrl: "https://example.com/v1",
		aiApiKey: "secret",
		aiModel: "model",
		worktreeBasePath: path.join(root, "worktrees"),
		repoPath,
		databaseUrl: DATABASE_URL as string,
		maxRetryCycles,
		retryInterval: 300_000,
		agentMaxTurns: 5,
		commandTimeoutMs: 30_000,
		agentHarness: "openai",
		claudeBin: "claude",
		claudePermissionMode: "bypassPermissions",
		claudeTimeoutMs: 30_000,
		runOnce: false,
		dispatchMode: false,
		workflowFile: "robochi.yml",
		vmWorkflowFile: "robochi-vm.yml"
	} satisfies Config;
	const processor = new ProcessorService(db, github, ai as unknown as AIService, worktree, repoContext, config);

	return { remotePath, db, processor, issue, comments, pullRequests };
}

afterEach(async () => {
	for (const db of databases.splice(0)) {
		await db.close();
	}
	await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describeProcessor("ProcessorService", () => {
	test("completes an empty repository issue and opens one pull request", async () => {
		const fixture = await createFixture([
			toolTurn([
				toolCall(
					"write_file",
					{
						path: "package.json",
						content: JSON.stringify({ name: "generated-project", private: true, scripts: { check: "bun --version" } })
					},
					0
				),
				toolCall("write_file", { path: "src/index.ts", content: "export const initialized = true;\n" }, 1)
			]),
			toolTurn([toolCall("finish", { plan: "Initialized the project and added a source file", pr_title: "feat: scaffold the bun workspace" })])
		]);

		await fixture.db.enqueueComment({ commentId: 100, issueNumber: 1, issueTitle: fixture.issue.title, body: "@robochi work on this", mentionedBy: "kagchi" });
		await fixture.processor.processIssue(fixture.issue, 100, "@robochi work on this", "kagchi");

		const saved = await fixture.db.getPersistentWorktreeForIssue(1);
		expect(saved?.status).toBe("completed");
		expect(saved?.pr_url).toBe("https://github.com/kagchi/repo-test/pull/12");
		expect(fixture.pullRequests).toHaveLength(1);
		expect(fixture.pullRequests[0].base).toBe("main");
		expect(fixture.pullRequests[0].title).toBe("feat: scaffold the bun workspace");
		expect(fixture.comments).toHaveLength(1);
		expect(fixture.comments[0]).toContain("https://github.com/kagchi/repo-test/pull/12");
		expect((await fixture.db.getCommentRequest(100))?.status).toBe("completed");
		expect((await git(fixture.remotePath, ["show-ref", `refs/heads/${saved?.branch_name}`])).trim()).toBeTruthy();
	}, 60_000);

	test("exhausts retries once and does not duplicate a failure notification", async () => {
		const fixture = await createFixture([toolTurn([toolCall("finish", { plan: "Nothing changed", verify_commands: [] })])], 1);
		await fixture.db.enqueueComment({ commentId: 100, issueNumber: 1, issueTitle: fixture.issue.title, body: "@robochi work on this", mentionedBy: "kagchi" });

		await fixture.processor.processIssue(fixture.issue, 100, "@robochi work on this", "kagchi");
		const failed = await fixture.db.getPersistentWorktreeForIssue(1);
		expect(failed?.status).toBe("failed");
		expect(failed?.failure_notified).toBe(1);
		expect(fixture.comments).toHaveLength(1);

		await fixture.db.enqueueComment({ commentId: 101, issueNumber: 1, issueTitle: fixture.issue.title, body: "@robochi add a README", mentionedBy: "kagchi" });
		if (failed) {
			await fixture.processor.processFollowUp(failed, fixture.issue, 101, "@robochi add a README");
		}

		expect(fixture.comments).toHaveLength(1);
		expect((await fixture.db.getCommentRequest(101))?.status).toBe("failed");
	}, 60_000);

	test("builds conventional PR titles from issue titles", () => {
		expect(buildPullRequestTitle({ number: 4, title: "Add GET /health endpoint" })).toBe("feat: Add GET /health endpoint (#4)");
		expect(buildPullRequestTitle({ number: 5, title: "Fix crash on empty note body." })).toBe("fix: Fix crash on empty note body (#5)");
		expect(buildPullRequestTitle({ number: 6, title: "Refactor the notes store" })).toBe("refactor: Refactor the notes store (#6)");
		expect(buildPullRequestTitle({ number: 7, title: "Update README screenshots" })).toBe("chore: Update README screenshots (#7)");
		expect(buildPullRequestTitle({ number: 8, title: "   " })).toBe("chore: resolve issue (#8)");
	});
});
