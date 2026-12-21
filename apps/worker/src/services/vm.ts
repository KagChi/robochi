import { logger } from "@kagchi/robochi-core";
import type { GitHubClient } from "../github";

const MAX_LOG_CHARS = 4000;

/**
 * "VM" = one disposable GitHub Actions container job (`robochi-vm.yml`).
 * The agent creates one whenever it needs a clean runtime, and can read the
 * run's status/logs back afterwards.
 */
export interface VmService {
	createVm(command: string, label?: string): Promise<string>;
	vmStatus(runId?: number): Promise<string>;
}

export class GitHubVmService implements VmService {
	private readonly github: GitHubClient;
	private readonly workflowFile: string;
	private readonly ref: string;

	constructor(github: GitHubClient, workflowFile: string, ref: string) {
		this.github = github;
		this.workflowFile = workflowFile;
		this.ref = ref;
	}

	async createVm(command: string, label?: string): Promise<string> {
		const trimmed = command.trim();
		if (!trimmed) {
			throw new Error("create_vm requires a non-empty command");
		}
		await this.github.dispatchWorkflow(this.workflowFile, this.ref, {
			command: trimmed,
			label: (label || trimmed).replace(/\s+/g, " ").slice(0, 80)
		});
		logger.info(`Created a VM for command: ${trimmed.slice(0, 80)}`);
		return [
			`VM dispatched: workflow "${this.workflowFile}" on ${this.ref} (a fresh GitHub Actions container with Bun 1.5).`,
			`The VM checks out the repository and runs: ${trimmed}`,
			"Call vm_status() to find the run id, then vm_status(run_id) to read the result and log tail."
		].join("\n");
	}

	async vmStatus(runId?: number): Promise<string> {
		if (runId === undefined) {
			const runs = await this.github.listWorkflowRuns(this.workflowFile, 5);
			if (runs.length === 0) {
				return `No runs yet for workflow ${this.workflowFile}.`;
			}
			return runs.map((run) => `#${run.id} ${run.status ?? "?"}${run.conclusion ? ` (${run.conclusion})` : ""} — ${run.displayTitle ?? ""} @ ${run.createdAt} ${run.htmlUrl}`).join("\n");
		}

		const run = await this.github.getWorkflowRun(runId);
		const jobs = await this.github.listWorkflowRunJobs(runId);
		const lines = [`Run #${run.id}: status=${run.status ?? "?"} conclusion=${run.conclusion ?? "-"} ${run.htmlUrl}`];
		for (const job of jobs) {
			lines.push(`- job ${job.id} "${job.name}": ${job.status}${job.conclusion ? ` (${job.conclusion})` : ""}`);
		}
		const job = jobs[0];
		if (job) {
			try {
				const logs = await this.github.getWorkflowJobLogs(job.id);
				lines.push("", "Log tail:", logs.trim().slice(-MAX_LOG_CHARS));
			} catch (error) {
				lines.push("", `(log unavailable: ${error instanceof Error ? error.message : String(error)})`);
			}
		}
		return lines.join("\n");
	}
}
