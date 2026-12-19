import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "./config";

const savedEnvironment = { ...process.env };

function resetEnvironment(): void {
	for (const key of Object.keys(process.env)) {
		delete process.env[key];
	}
	Object.assign(process.env, savedEnvironment);
}

afterEach(() => {
	resetEnvironment();
});

describe("loadConfig", () => {
	test("defaults to the claude harness without requiring AI_* variables", () => {
		process.env.GH_TOKEN = "token";
		process.env.GH_REPO = "owner/repo";
		process.env.WORKTREE_BASE_PATH = "/worktrees";
		delete process.env.AGENT_HARNESS;
		delete process.env.AI_API_BASE_URL;
		delete process.env.AI_API_KEY;
		delete process.env.AI_MODEL;

		const config = loadConfig();
		expect(config.agentHarness).toBe("claude");
		expect(config.claudeBin).toBe("claude");
		expect(config.claudePermissionMode).toBe("bypassPermissions");
		expect(config.claudeTimeoutMs).toBe(1_800_000);
	});

	test("requires AI_* variables when AGENT_HARNESS=openai", () => {
		process.env.GH_TOKEN = "token";
		process.env.GH_REPO = "owner/repo";
		process.env.WORKTREE_BASE_PATH = "/worktrees";
		process.env.AGENT_HARNESS = "openai";
		delete process.env.AI_API_BASE_URL;
		delete process.env.AI_API_KEY;
		delete process.env.AI_MODEL;

		expect(() => loadConfig()).toThrow();
	});

	test("parses claude overrides", () => {
		process.env.GH_TOKEN = "token";
		process.env.GH_REPO = "owner/repo";
		process.env.WORKTREE_BASE_PATH = "/worktrees";
		process.env.CLAUDE_BIN = "/usr/local/bin/claude";
		process.env.CLAUDE_MODEL = "sonnet";
		process.env.CLAUDE_PERMISSION_MODE = "acceptEdits";
		process.env.CLAUDE_TIMEOUT_MS = "60000";

		const config = loadConfig();
		expect(config.claudeBin).toBe("/usr/local/bin/claude");
		expect(config.claudeModel).toBe("sonnet");
		expect(config.claudePermissionMode).toBe("acceptEdits");
		expect(config.claudeTimeoutMs).toBe(60_000);
	});
});
