import { exec, execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { logger } from "@kagchi/robochi-core";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const IGNORED_DIRECTORIES = new Set([".git", "node_modules", "dist", "build", "target", ".bun", ".next", "coverage"]);
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 7;
const MAX_FILE_BYTES = 512_000;

export interface WorktreeConfig {
	basePath: string;
	repoPath: string;
	defaultBranch: string;
	commandTimeoutMs: number;
}

export interface CommitResult {
	changed: boolean;
	branchAvailable: boolean;
}

interface CommandResult {
	stdout: string;
	stderr: string;
}

export class WorktreeService {
	private config: WorktreeConfig;
	private readonly blockedCommandPatterns = [
		/\bgit\s+(config|add|commit|push|reset|clean|checkout|switch|branch|worktree)\b/,
		/\brm\s+-[^&|;]*[rf]/,
		/\bsudo\b/,
		/\b(su|shutdown|reboot|halt|poweroff)\b/,
		/\b(dd|mkfs|mount|umount)\b/,
		/\bdocker\s+(run|exec|compose|build|up|down|restart|rm|rmi|system)\b/,
		/\bkubectl\s+(delete|apply|replace|patch)\b/,
		/[;&|]\s*(rm\s+-|sudo\b|git\s+(config|add|commit|push|reset|clean))/,
		/\b(npm|pnpm|yarn|python|python3|pip|pip3|cargo|rustup|gh)\b/,
		/(^|\s)(mvn|gradle)(\s|$)/,
		/<<|>>?|<\//,
		/(^|&&|;|\|)\s*(rm|mv|cp|touch|tee|ln|chmod|chown|mkdir|rmdir)\b/,
		/\.\.(\/|$)/,
		/\bnode_modules\b/
	];
	private readonly longRunningVerificationPatterns = [/(^|&&|;|\|)\s*(bun|npm|pnpm|yarn)\s+(run\s+)?(dev|start|serve|watch|preview)\b/, /(^|&&|;)\s*(dev|serve|watch|preview)\b/];

	constructor(config: WorktreeConfig) {
		this.config = config;
	}

	private assertSafeCommand(command: string): void {
		const normalized = command.trim();

		if (!normalized) {
			throw new Error("Refusing to run empty command");
		}

		for (const pattern of this.blockedCommandPatterns) {
			if (pattern.test(normalized)) {
				throw new Error(`Blocked unsafe command: ${command}`);
			}
		}
	}

	private assertFiniteVerificationCommand(command: string): void {
		for (const pattern of this.longRunningVerificationPatterns) {
			if (pattern.test(command)) {
				throw new Error(`Blocked long-running verification command: ${command}`);
			}
		}
	}

	private commandEnvironment(): NodeJS.ProcessEnv {
		const allowedKeys = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SHELL", "USER", "CI"];
		const environment: NodeJS.ProcessEnv = {};

		for (const key of allowedKeys) {
			const value = process.env[key];
			if (value !== undefined) {
				environment[key] = value;
			}
		}

		return environment;
	}

	private async runGit(args: string[], cwd = this.config.repoPath): Promise<CommandResult> {
		const result = (await execFileAsync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: 10 * 1024 * 1024
		})) as unknown as CommandResult;

		return {
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? ""
		};
	}

	private async remoteBranchExists(branchName: string): Promise<boolean> {
		try {
			const result = await this.runGit(["ls-remote", "--heads", "origin", branchName]);
			return result.stdout.trim().length > 0;
		} catch {
			return false;
		}
	}

	private async localHeadExists(): Promise<boolean> {
		try {
			await this.runGit(["rev-parse", "--verify", "HEAD"]);
			return true;
		} catch {
			return false;
		}
	}

	private async configureArtifactExclusions(): Promise<void> {
		const gitDirectory = (await this.runGit(["rev-parse", "--git-dir"])).stdout.trim();
		const absoluteGitDirectory = path.resolve(this.config.repoPath, gitDirectory);
		const excludePath = path.join(absoluteGitDirectory, "info", "exclude");
		const marker = "# robochi generated artifacts";
		let current = "";

		try {
			current = await fs.readFile(excludePath, "utf8");
		} catch {
			await fs.mkdir(path.dirname(excludePath), { recursive: true });
		}

		if (!current.includes(marker)) {
			await fs.appendFile(excludePath, `\n${marker}\nnode_modules/\n**/node_modules/\ndist/\n**/dist/\nbuild/\ntarget/\n.bun/\ncoverage/\n.env\n.env.local\n`, "utf8");
		}
	}

	async ensureRepositoryReady(): Promise<void> {
		try {
			await fs.mkdir(this.config.basePath, { recursive: true });
			await this.runGit(["rev-parse", "--git-dir"]);
			await this.configureArtifactExclusions();
			await this.runGit(["fetch", "origin", "--prune"]);

			const defaultBranch = this.config.defaultBranch;
			const remoteExists = await this.remoteBranchExists(defaultBranch);

			if (!remoteExists) {
				logger.warn(`Remote branch ${defaultBranch} does not exist; bootstrapping repository`);
				await this.runGit(["checkout", "-B", defaultBranch]);

				if (!(await this.localHeadExists())) {
					await this.runGit(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "chore: initialize repository"]);
				}

				await this.runGit(["push", "-u", "origin", defaultBranch]);
				return;
			}

			await this.runGit(["checkout", "-B", defaultBranch, `origin/${defaultBranch}`]);
			await this.runGit(["reset", "--hard", `origin/${defaultBranch}`]);
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to prepare repository: ${error.message}`);
			}
			throw error;
		}
	}

	async createWorktree(issueNumber: number, issueTitle: string): Promise<{ directory: string; branchName: string }> {
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
		const slug =
			issueTitle
				.toLowerCase()
				.trim()
				.replace(/[^a-z0-9\s-]/g, "")
				.replace(/\s+/g, "-")
				.replace(/-+/g, "-")
				.replace(/^-|-$/g, "")
				.slice(0, 40) || "issue";
		const branchName = `feat/robochi/${slug}-${timestamp}`;
		const directory = path.join(this.config.basePath, `issue-${issueNumber}-${timestamp}`);

		try {
			await this.ensureRepositoryReady();
			await this.runGit(["worktree", "add", "-b", branchName, directory, `origin/${this.config.defaultBranch}`]);
			logger.info(`Created worktree for issue #${issueNumber} at ${directory}`);
			return { directory, branchName };
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to create worktree for issue #${issueNumber}: ${error.message}`);
			}
			throw error;
		}
	}

	async pathExists(directory: string): Promise<boolean> {
		try {
			await fs.access(directory);
			return true;
		} catch {
			return false;
		}
	}

	private async assertNoSymlinkComponents(root: string, target: string): Promise<void> {
		const relative = path.relative(root, target);

		if (!relative) {
			return;
		}

		let current = root;
		for (const segment of relative.split(path.sep)) {
			current = path.join(current, segment);
			try {
				const stat = await fs.lstat(current);
				if (stat.isSymbolicLink()) {
					throw new Error(`Symbolic links are not allowed: ${relative}`);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return;
				}
				throw error;
			}
		}
	}

	private async resolvePath(directory: string, relativePath: string, options: { allowRoot?: boolean; forWrite?: boolean } = {}): Promise<string> {
		const normalized = relativePath.replaceAll("\\", "/").trim();
		const allowRoot = options.allowRoot ?? false;

		if (!normalized || normalized === ".") {
			if (allowRoot) {
				return fs.realpath(directory);
			}
			throw new Error("A file path is required");
		}

		if (path.isAbsolute(normalized) || normalized.includes("\0")) {
			throw new Error(`Invalid path: ${relativePath}`);
		}

		const segments = normalized.split("/");
		if (segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git" || segment.toLowerCase() === "node_modules")) {
			throw new Error(`Path escapes the worktree: ${relativePath}`);
		}

		const root = await fs.realpath(directory);
		const target = path.resolve(root, normalized);
		if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
			throw new Error(`Path escapes the worktree: ${relativePath}`);
		}

		await this.assertNoSymlinkComponents(root, target);

		if (options.forWrite) {
			await fs.mkdir(path.dirname(target), { recursive: true });
			const parent = await fs.realpath(path.dirname(target));
			if (parent !== root && !parent.startsWith(`${root}${path.sep}`)) {
				throw new Error(`Path escapes the worktree: ${relativePath}`);
			}
			return target;
		}

		const realTarget = await fs.realpath(target);
		if (realTarget !== root && !realTarget.startsWith(`${root}${path.sep}`)) {
			throw new Error(`Path escapes the worktree: ${relativePath}`);
		}
		return realTarget;
	}

	async listFiles(directory: string, relativePath = "."): Promise<string[]> {
		const target = await this.resolvePath(directory, relativePath, { allowRoot: true });
		const stat = await fs.stat(target);
		if (!stat.isDirectory()) {
			throw new Error(`Not a directory: ${relativePath}`);
		}

		const entries = await fs.readdir(target, { withFileTypes: true });
		const root = await fs.realpath(directory);
		return entries
			.filter((entry) => !IGNORED_DIRECTORIES.has(entry.name))
			.map((entry) => {
				const fullPath = path.join(target, entry.name);
				const rendered = path.relative(root, fullPath);
				return entry.isDirectory() ? `${rendered}/` : rendered;
			})
			.sort();
	}

	async getRepositoryTree(directory: string): Promise<string[]> {
		const root = await fs.realpath(directory);
		const files: string[] = [];

		const walk = async (current: string, depth: number): Promise<void> => {
			if (depth > MAX_TREE_DEPTH || files.length >= MAX_TREE_ENTRIES) {
				return;
			}

			const entries = await fs.readdir(current, { withFileTypes: true });
			for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
				if (files.length >= MAX_TREE_ENTRIES || IGNORED_DIRECTORIES.has(entry.name)) {
					continue;
				}

				const absolutePath = path.join(current, entry.name);
				const relativePath = path.relative(root, absolutePath);
				if (entry.isDirectory()) {
					await walk(absolutePath, depth + 1);
				} else if (entry.isFile()) {
					files.push(relativePath);
				}
			}
		};

		await walk(root, 0);
		return files;
	}

	async readFile(directory: string, relativePath: string, maxBytes = MAX_FILE_BYTES): Promise<string> {
		const target = await this.resolvePath(directory, relativePath);
		const stat = await fs.stat(target);
		if (!stat.isFile()) {
			throw new Error(`Not a file: ${relativePath}`);
		}
		if (stat.size > maxBytes) {
			throw new Error(`File is too large to read: ${relativePath}`);
		}

		const content = await fs.readFile(target, "utf8");
		if (content.includes("\0")) {
			throw new Error(`Refusing to read binary file: ${relativePath}`);
		}
		return content;
	}

	async writeFile(directory: string, relativePath: string, content: string): Promise<void> {
		if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
			throw new Error(`File is too large to write: ${relativePath}`);
		}

		const target = await this.resolvePath(directory, relativePath, { forWrite: true });
		try {
			const stat = await fs.lstat(target);
			if (stat.isDirectory()) {
				throw new Error(`Cannot overwrite a directory: ${relativePath}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}

		await fs.writeFile(target, content, "utf8");
	}

	async deleteFile(directory: string, relativePath: string): Promise<void> {
		const target = await this.resolvePath(directory, relativePath);
		const stat = await fs.lstat(target);
		if (!stat.isFile()) {
			throw new Error(`Can only delete files: ${relativePath}`);
		}
		await fs.unlink(target);
	}

	async runCommand(directory: string, command: string): Promise<CommandResult> {
		this.assertSafeCommand(command);
		this.assertFiniteVerificationCommand(command);
		logger.info(`Executing in worktree: ${command}`);

		try {
			const result = (await execAsync(command, {
				cwd: directory,
				env: this.commandEnvironment(),
				maxBuffer: 10 * 1024 * 1024,
				timeout: this.config.commandTimeoutMs
			})) as unknown as CommandResult;

			return {
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? ""
			};
		} catch (error) {
			const commandError = error as { stdout?: string; stderr?: string; message?: string };
			const details = [commandError.message, commandError.stdout, commandError.stderr].filter(Boolean).join("\n");
			throw new Error(details || `Command failed: ${command}`);
		}
	}

	async executeInWorktree(directory: string, commands: string[]): Promise<void> {
		for (const command of commands) {
			const result = await this.runCommand(directory, command);
			if (result.stdout) {
				logger.info(`Command output: ${result.stdout.trim()}`);
			}
			if (result.stderr) {
				logger.warn(`Command stderr: ${result.stderr.trim()}`);
			}
		}
	}

	async verifyWorktree(directory: string, verifyCommands: string[]): Promise<{ success: boolean; errorOutput: string }> {
		if (verifyCommands.length === 0) {
			return { success: false, errorOutput: "No verification commands were available" };
		}

		logger.info(`Running ${verifyCommands.length} verification check(s)...`);
		const errorOutputs: string[] = [];

		for (const command of verifyCommands) {
			try {
				this.assertSafeCommand(command);
				this.assertFiniteVerificationCommand(command);
				const result = await this.runCommand(directory, command);
				if (result.stdout) {
					logger.info(`Output: ${result.stdout.trim().slice(0, 500)}`);
				}
				if (result.stderr) {
					logger.warn(`Stderr: ${result.stderr.trim().slice(0, 500)}`);
				}
				logger.info(`Passed: ${command}`);
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				logger.error(`Failed: ${command}\n${errorMessage}`);
				errorOutputs.push(`Command: ${command}\nError: ${errorMessage}`);
			}
		}

		return {
			success: errorOutputs.length === 0,
			errorOutput: errorOutputs.join("\n\n")
		};
	}

	async commitAndPush(directory: string, branchName: string, issueNumber: number): Promise<CommitResult> {
		try {
			await this.runGit(["add", "-A"], directory);
			const status = await this.runGit(["status", "--porcelain"], directory);
			const changed = status.stdout.trim().length > 0;

			if (changed) {
				await this.runGit(["-c", "commit.gpgsign=false", "commit", "-m", `feat: implement solution for issue #${issueNumber}`], directory);
				await this.runGit(["push", "-u", "origin", branchName], directory);
				logger.info(`Pushed branch ${branchName} to remote`);
				return { changed: true, branchAvailable: true };
			}

			const branchAvailable = await this.remoteBranchExists(branchName);
			if (!branchAvailable) {
				logger.warn("No changes to commit and the branch does not exist remotely");
			}
			return { changed: false, branchAvailable };
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to commit and push: ${error.message}`);
			}
			throw error;
		}
	}

	async cleanupWorktree(directory: string): Promise<void> {
		try {
			await this.runGit(["worktree", "remove", directory, "--force"]);
			logger.info(`Cleaned up worktree at ${directory}`);
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to cleanup worktree at ${directory}: ${error.message}`);
			}
			throw error;
		}
	}
}
