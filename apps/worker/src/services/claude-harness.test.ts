import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildClaudeArgs, ClaudeHarnessService, extractPullRequestTitle, parseClaudeJsonResult } from "./claude-harness";

const temporaryDirectories: string[] = [];

async function createStubBin(scriptBody: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-claude-"));
	temporaryDirectories.push(root);
	const bin = path.join(root, "claude-stub.sh");
	await fs.writeFile(bin, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
	return bin;
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("parseClaudeJsonResult", () => {
	test("parses a plain JSON result object", () => {
		const parsed = parseClaudeJsonResult('{"type":"result","subtype":"success","is_error":false,"result":"done"}');
		expect(parsed.result).toBe("done");
		expect(parsed.is_error).toBe(false);
	});

	test("extracts the last JSON object when extra lines surround it", () => {
		const parsed = parseClaudeJsonResult('warning line\n{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n');
		expect(parsed.result).toBe("ok");
	});

	test("rejects empty or non-JSON output", () => {
		expect(() => parseClaudeJsonResult("")).toThrow("no output");
		expect(() => parseClaudeJsonResult("not json at all")).toThrow("not valid JSON");
	});
});

describe("extractPullRequestTitle", () => {
	test("pulls the PR_TITLE line out of the summary", () => {
		const { title, summary } = extractPullRequestTitle("Did the work\nPR_TITLE: fix: handle empty note body\nRan tests");
		expect(title).toBe("fix: handle empty note body");
		expect(summary).toBe("Did the work\nRan tests");
	});

	test("returns no title when the line is missing", () => {
		expect(extractPullRequestTitle("Just a summary").title).toBeUndefined();
	});
});

describe("buildClaudeArgs", () => {
	test("builds print-mode args with permission mode and model", () => {
		const args = buildClaudeArgs("do the thing", { bin: "claude", model: "claude-sonnet-4-5", permissionMode: "acceptEdits", timeoutMs: 1000 });
		expect(args).toEqual(["-p", "do the thing", "--output-format", "json", "--no-session-persistence", "--permission-mode", "acceptEdits", "--model", "claude-sonnet-4-5"]);
	});

	test("disables tools for one-shot completions", () => {
		const args = buildClaudeArgs("say hi", { bin: "claude", permissionMode: "bypassPermissions", timeoutMs: 1000 }, { tools: "none" });
		expect(args).toContain("--tools");
		expect(args[args.indexOf("--tools") + 1]).toBe("");
	});
});

describe("ClaudeHarnessService", () => {
	test("runs the coding agent through the Claude CLI in the worktree cwd", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-worktree-"));
		temporaryDirectories.push(directory);
		await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ scripts: { check: "bun --version" } }));

		const bin = await createStubBin(
			`printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"Created files and ran bun run check\\nPR_TITLE: feat: scaffold the workspace","num_turns":3,"total_cost_usd":0.02}'`
		);
		const harness = new ClaudeHarnessService({ bin, permissionMode: "bypassPermissions", timeoutMs: 10_000 });

		const result = await harness.run({
			directory,
			issueTitle: "Init",
			issueBody: "Create files",
			requestText: "Implement it",
			mode: "implement",
			verifyCommands: ["bun run check"]
		});

		expect(result.plan).toContain("Created files");
		expect(result.plan).not.toContain("PR_TITLE");
		expect(result.prTitle).toBe("feat: scaffold the workspace");
		expect(result.verifyCommands).toEqual(["bun run check"]);
	});

	test("throws with the CLI error message when the result reports is_error", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-worktree-"));
		temporaryDirectories.push(directory);
		await fs.writeFile(path.join(directory, "package.json"), "{}");

		const bin = await createStubBin('printf \'{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login","api_error":"no_credential"}\'');
		const harness = new ClaudeHarnessService({ bin, permissionMode: "bypassPermissions", timeoutMs: 10_000 });

		await expect(
			harness.run({
				directory,
				issueTitle: "Init",
				issueBody: "",
				requestText: "Implement it",
				mode: "implement"
			})
		).rejects.toThrow("Not logged in");
	});

	test("classifies explicit work requests without calling the model", async () => {
		const bin = await createStubBin('printf \'{"type":"result","subtype":"success","is_error":false,"result":"general_question"}\'');
		const harness = new ClaudeHarnessService({ bin, permissionMode: "bypassPermissions", timeoutMs: 10_000 });
		expect(await harness.classifyIntent("t", "b", "@robochi please implement this")).toBe("work_on_it");
	});

	test("falls back to the model label for ambiguous comments", async () => {
		const bin = await createStubBin('printf \'{"type":"result","subtype":"success","is_error":false,"result":"work_on_it"}\'');
		const harness = new ClaudeHarnessService({ bin, permissionMode: "bypassPermissions", timeoutMs: 10_000 });
		expect(await harness.classifyIntent("t", "b", "@robochi could you look at this?")).toBe("work_on_it");
	});
});
