import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { WorktreeService } from "./worktree";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function git(cwd: string, args: string[]): Promise<string> {
	const result = await execFileAsync("git", args, { cwd, encoding: "utf8" });
	return String(result.stdout);
}

async function createRepositoryFixture(): Promise<{ root: string; repoPath: string; remotePath: string; service: WorktreeService }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-worktree-"));
	temporaryDirectories.push(root);
	const remotePath = path.join(root, "remote.git");
	const repoPath = path.join(root, "repo");
	await git(root, ["init", "--bare", remotePath]);
	await git(root, ["clone", remotePath, repoPath]);
	await git(repoPath, ["config", "user.email", "robochi@example.com"]);
	await git(repoPath, ["config", "user.name", "Robochi Bot"]);

	const service = new WorktreeService({
		basePath: path.join(root, "worktrees"),
		repoPath,
		defaultBranch: "main",
		commandTimeoutMs: 30_000
	});

	return { root, repoPath, remotePath, service };
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("WorktreeService", () => {
	test("bootstraps an empty repository and pushes a feature branch", async () => {
		const { remotePath, service } = await createRepositoryFixture();
		const { directory, branchName } = await service.createWorktree(1, "Bootstrap project");

		await service.writeFile(directory, "README.md", "# Created by Robochi\n");
		const commit = await service.commitAndPush(directory, branchName, 1);

		expect(commit).toEqual({ changed: true, branchAvailable: true });
		expect((await git(remotePath, ["show-ref", "refs/heads/main"])).trim()).toBeTruthy();
		expect((await git(remotePath, ["show-ref", `refs/heads/${branchName}`])).trim()).toBeTruthy();
		expect((await git(remotePath, ["ls-tree", "-r", "--name-only", `refs/heads/${branchName}`])).trim()).toBe("README.md");
	});

	test("rejects paths outside the worktree and symlink traversal", async () => {
		const { root, service } = await createRepositoryFixture();
		const { directory } = await service.createWorktree(2, "Path safety");
		const outside = path.join(root, "outside");
		await fs.mkdir(outside);
		await fs.symlink(outside, path.join(directory, "escape-link"));

		await expect(service.writeFile(directory, "../escape.txt", "nope")).rejects.toThrow("escapes");
		await expect(service.writeFile(directory, ".git/config", "nope")).rejects.toThrow();
		await expect(service.writeFile(directory, "escape-link/escape.txt", "nope")).rejects.toThrow("Symbolic links");
	});
});
