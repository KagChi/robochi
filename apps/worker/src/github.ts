import { logger } from "@kagchi/robochi-core";
import { Octokit } from "octokit";

type OctokitIssue = Awaited<ReturnType<Octokit["rest"]["issues"]["listForRepo"]>>["data"][number];
type OctokitComment = Awaited<ReturnType<Octokit["rest"]["issues"]["listComments"]>>["data"][number];
type OctokitUser = Awaited<ReturnType<Octokit["rest"]["users"]["getAuthenticated"]>>["data"];
type OctokitPullRequest = Awaited<ReturnType<Octokit["rest"]["pulls"]["get"]>>["data"];

export type GitHubIssue = OctokitIssue;
export type GitHubComment = OctokitComment;
export type GitHubUser = OctokitUser;
export type GitHubPullRequest = OctokitPullRequest;
export interface RepoContext {
	name: string;
	description: string;
	language: string | null;
	defaultBranch: string;
	tree: string[];
	readme: string | null;
}

export class GitHubClient {
	private octokit: Octokit;
	private owner: string;
	private repo: string;

	constructor(token: string, repository: string) {
		this.octokit = new Octokit({ auth: token });
		const [owner, repo] = repository.split("/");
		if (!owner || !repo) {
			throw new Error(`Invalid repository format: "${repository}". Expected format: owner/repo`);
		}
		this.owner = owner;
		this.repo = repo;
	}

	async fetchIssues(): Promise<GitHubIssue[]> {
		try {
			const issues: GitHubIssue[] = [];
			for (let page = 1; page <= 10; page++) {
				const { data } = await this.octokit.rest.issues.listForRepo({
					owner: this.owner,
					repo: this.repo,
					state: "open",
					per_page: 100,
					page
				});
				issues.push(...data);
				if (data.length < 100) {
					break;
				}
			}
			return issues;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to fetch issues: ${error.message}`);
			}
			throw error;
		}
	}

	async fetchIssue(issueNumber: number): Promise<GitHubIssue> {
		try {
			const { data } = await this.octokit.rest.issues.get({
				owner: this.owner,
				repo: this.repo,
				issue_number: issueNumber
			});

			return data;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to fetch issue #${issueNumber}: ${error.message}`);
			}
			throw error;
		}
	}

	async getAuthenticatedUser(): Promise<GitHubUser> {
		try {
			const { data } = await this.octokit.rest.users.getAuthenticated();
			return data;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to fetch authenticated user: ${error.message}`);
			}
			throw error;
		}
	}

	async fetchIssueComments(issueNumber: number): Promise<GitHubComment[]> {
		try {
			const comments: GitHubComment[] = [];
			for (let page = 1; page <= 10; page++) {
				const { data } = await this.octokit.rest.issues.listComments({
					owner: this.owner,
					repo: this.repo,
					issue_number: issueNumber,
					per_page: 100,
					page
				});
				comments.push(...data);
				if (data.length < 100) {
					break;
				}
			}
			return comments;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to fetch comments for issue #${issueNumber}: ${error.message}`);
			}
			throw error;
		}
	}

	async createPullRequest(head: string, base: string, title: string, body: string): Promise<GitHubPullRequest> {
		try {
			const { data } = await this.octokit.rest.pulls.create({
				owner: this.owner,
				repo: this.repo,
				head,
				base,
				title,
				body
			});

			return data;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to create pull request: ${error.message}`);
			}
			throw error;
		}
	}

	async findOpenPullRequestByBranch(branchName: string): Promise<GitHubPullRequest | null> {
		const { data } = await this.octokit.rest.pulls.list({
			owner: this.owner,
			repo: this.repo,
			state: "open",
			head: `${this.owner}:${branchName}`,
			per_page: 100
		});

		return (data[0] as unknown as GitHubPullRequest | undefined) ?? null;
	}

	async findOrCreatePullRequestForBranch(branchName: string, base: string, title: string, body: string): Promise<GitHubPullRequest> {
		const existing = await this.findOpenPullRequestByBranch(branchName);
		if (existing) {
			return existing;
		}

		try {
			return await this.createPullRequest(branchName, base, title, body);
		} catch (error) {
			// A restart may have created the PR after the lookup. Reuse it instead
			// of failing the job or opening a duplicate.
			const afterFailure = await this.findOpenPullRequestByBranch(branchName);
			if (afterFailure) {
				return afterFailure;
			}
			throw error;
		}
	}

	async getPullRequestStatus(pullNumber: number): Promise<"open" | "closed" | "merged"> {
		try {
			const { data } = await this.octokit.rest.pulls.get({
				owner: this.owner,
				repo: this.repo,
				pull_number: pullNumber
			});

			if (data.merged) {
				return "merged";
			}

			return data.state as "open" | "closed";
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to get pull request status for PR #${pullNumber}: ${error.message}`);
			}
			throw error;
		}
	}

	async createIssueComment(issueNumber: number, body: string): Promise<GitHubComment> {
		try {
			const { data } = await this.octokit.rest.issues.createComment({
				owner: this.owner,
				repo: this.repo,
				issue_number: issueNumber,
				body
			});

			return data;
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to create comment on issue #${issueNumber}: ${error.message}`);
			}
			throw error;
		}
	}

	/** Dispatch a workflow run (a fresh GitHub-hosted runner / VM) with string inputs. */
	async dispatchWorkflow(workflowFile: string, ref: string, inputs: Record<string, string>): Promise<void> {
		try {
			await this.octokit.request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
				owner: this.owner,
				repo: this.repo,
				workflow_id: workflowFile,
				ref,
				inputs
			});
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to dispatch workflow ${workflowFile}: ${error.message}`);
			}
			throw error;
		}
	}

	/** Recent runs of a workflow file (newest first). */
	async listWorkflowRuns(
		workflowFile: string,
		limit = 5
	): Promise<Array<{ id: number; status: string | null; conclusion: string | null; displayTitle: string | null; createdAt: string; htmlUrl: string }>> {
		const { data } = await this.octokit.rest.actions.listWorkflowRuns({ owner: this.owner, repo: this.repo, workflow_id: workflowFile, per_page: limit });
		return data.workflow_runs.map((run) => ({
			id: run.id,
			status: run.status,
			conclusion: run.conclusion ?? null,
			displayTitle: run.display_title ?? null,
			createdAt: run.created_at,
			htmlUrl: run.html_url
		}));
	}

	/** Read one workflow run's status/conclusion. */
	async getWorkflowRun(runId: number): Promise<{ id: number; name: string | null; status: string | null; conclusion: string | null; htmlUrl: string }> {
		const { data } = await this.octokit.rest.actions.getWorkflowRun({ owner: this.owner, repo: this.repo, run_id: runId });
		return { id: data.id, name: data.name ?? null, status: data.status, conclusion: data.conclusion, htmlUrl: data.html_url };
	}

	/** List the jobs (each job is one VM) of a workflow run. */
	async listWorkflowRunJobs(runId: number): Promise<Array<{ id: number; name: string; status: string; conclusion: string | null }>> {
		const { data } = await this.octokit.rest.actions.listJobsForWorkflowRun({ owner: this.owner, repo: this.repo, run_id: runId, per_page: 100 });
		return data.jobs.map((job) => ({ id: job.id, name: job.name, status: job.status, conclusion: job.conclusion ?? null }));
	}

	/** Download the plain-text log of one job. */
	async getWorkflowJobLogs(jobId: number): Promise<string> {
		const { data } = await this.octokit.rest.actions.downloadJobLogsForWorkflowRun({ owner: this.owner, repo: this.repo, job_id: jobId });
		return typeof data === "string" ? data : String(data ?? "");
	}

	async getRepoFileContent(path: string): Promise<string | null> {
		try {
			const { data } = await this.octokit.rest.repos.getContent({
				owner: this.owner,
				repo: this.repo,
				path
			});

			if (!("content" in data) || data.type !== "file") {
				return null;
			}

			return Buffer.from(data.content, "base64").toString("utf8");
		} catch (error) {
			const status = (error as { status?: number }).status;
			if (status === 404) {
				return null;
			}
			if (error instanceof Error) {
				logger.error(`Failed to fetch file ${path}: ${error.message}`);
			}
			return null;
		}
	}

	async getRepoTree(): Promise<string[]> {
		try {
			const { data } = await this.octokit.rest.repos.getContent({
				owner: this.owner,
				repo: this.repo,
				path: ""
			});

			if (!Array.isArray(data)) {
				return [];
			}

			return data.map((item) => `${item.name} (${item.type})`);
		} catch (error) {
			if (error instanceof Error) {
				logger.warn(`Repository tree unavailable: ${error.message}`);
			}
			return [];
		}
	}

	async getRepoInfo(): Promise<{ name: string; description: string; language: string | null; defaultBranch: string }> {
		try {
			const { data } = await this.octokit.rest.repos.get({
				owner: this.owner,
				repo: this.repo
			});

			return {
				name: data.full_name,
				description: data.description || "",
				language: data.language,
				defaultBranch: data.default_branch
			};
		} catch (error) {
			if (error instanceof Error) {
				logger.error(`Failed to fetch repo info: ${error.message}`);
			}
			return { name: `${this.owner}/${this.repo}`, description: "", language: null, defaultBranch: "main" };
		}
	}

	async buildRepoContext(): Promise<RepoContext> {
		const [info, tree, readme] = await Promise.all([this.getRepoInfo(), this.getRepoTree(), this.getRepoFileContent("README.md").then((r) => r || this.getRepoFileContent("readme.md"))]);

		return {
			name: info.name,
			description: info.description,
			language: info.language,
			defaultBranch: info.defaultBranch,
			tree,
			readme
		};
	}
}
