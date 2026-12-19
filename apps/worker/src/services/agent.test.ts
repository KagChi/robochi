import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { RepoContext } from "../github";
import { type AgentToolProvider, RepositoryAgentService } from "./agent";
import type { AgentChatMessage, AgentToolCall, AgentToolTurn } from "./ai";
import { WorktreeService } from "./worktree";

const temporaryDirectories: string[] = [];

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

class FakeAgent implements AgentToolProvider {
	private readonly turns: AgentToolTurn[];
	public calls = 0;

	constructor(turns: AgentToolTurn[]) {
		this.turns = turns;
	}

	async nextToolTurn(_messages: AgentChatMessage[], _mode: "implement" | "fix"): Promise<AgentToolTurn> {
		const turn = this.turns[this.calls] ?? toolTurn([toolCall("finish", { plan: "Done" }, this.calls)]);
		this.calls++;
		return turn;
	}
}

const repoContext: RepoContext = {
	name: "kagchi/repo-test",
	description: "",
	language: null,
	defaultBranch: "main",
	tree: [],
	readme: null
};

async function createFixture(maxTurns = 5): Promise<{ root: string; directory: string; worktree: WorktreeService; agent: FakeAgent; service: RepositoryAgentService }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-agent-"));
	temporaryDirectories.push(root);
	const directory = path.join(root, "worktree");
	await fs.mkdir(directory);
	const worktree = new WorktreeService({
		basePath: path.join(root, "base"),
		repoPath: path.join(root, "repo"),
		defaultBranch: "main",
		commandTimeoutMs: 10_000
	});
	const agent = new FakeAgent([
		toolTurn([
			toolCall("write_file", { path: "package.json", content: JSON.stringify({ scripts: { check: "bun --version" } }) }, 0),
			toolCall("write_file", { path: "src/index.ts", content: "export const value = 1;\n" }, 1)
		]),
		toolTurn([toolCall("finish", { plan: "Created a Bun project", verify_commands: ["bun run check"] })])
	]);
	const service = new RepositoryAgentService(agent, worktree, repoContext, maxTurns);
	return { root, directory, worktree, agent, service };
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("RepositoryAgentService", () => {
	test("applies structured writes and derives verification from the refreshed runtime", async () => {
		const { directory, worktree, agent, service } = await createFixture();
		const result = await service.run({
			directory,
			issueTitle: "Init Bun project",
			issueBody: "Create a small project",
			requestText: "Implement this",
			mode: "implement"
		});

		expect(agent.calls).toBe(2);
		expect(result.verifyCommands).toEqual(["bun run check"]);
		expect(JSON.parse(await worktree.readFile(directory, "package.json")).scripts.check).toBe("bun --version");
		expect(await worktree.readFile(directory, "src/index.ts")).toContain("value = 1");
	});

	test("fails when the agent never finishes", async () => {
		const { directory, worktree } = await createFixture(2);
		const agent = new FakeAgent([toolTurn([toolCall("list_files", { path: "." })]), toolTurn([toolCall("list_files", { path: "." })])]);
		const bounded = new RepositoryAgentService(agent, worktree, repoContext, 2);

		await expect(
			bounded.run({
				directory,
				issueTitle: "Never finishes",
				issueBody: "",
				requestText: "Inspect",
				mode: "implement"
			})
		).rejects.toThrow("did not finish");
	});
});
