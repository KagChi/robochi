import { describe, expect, test } from "bun:test";
import type { GitHubClient } from "../github";
import { GitHubVmService } from "./vm";

function fakeGithub() {
	const dispatched: Array<{ workflow: string; ref: string; inputs: Record<string, string> }> = [];
	const github = {
		dispatchWorkflow: async (workflow: string, ref: string, inputs: Record<string, string>) => {
			dispatched.push({ workflow, ref, inputs });
		},
		listWorkflowRuns: async () => [{ id: 42, status: "queued", conclusion: null, displayTitle: "robochi-vm · bun test", createdAt: "2026-01-01T00:00:00Z", htmlUrl: "https://example/run/42" }],
		getWorkflowRun: async (id: number) => ({ id, name: "Robochi VM", status: "completed", conclusion: "success", htmlUrl: "https://example/run/42" }),
		listWorkflowRunJobs: async () => [{ id: 7, name: "vm", status: "completed", conclusion: "success" }],
		getWorkflowJobLogs: async () => "line one\nline two PASS"
	} as unknown as GitHubClient;
	return { github, dispatched };
}

describe("GitHubVmService", () => {
	test("createVm dispatches the VM workflow with the command and label", async () => {
		const { github, dispatched } = fakeGithub();
		const vm = new GitHubVmService(github, "robochi-vm.yml", "main");

		const text = await vm.createVm("bun test", "run unit tests");

		expect(dispatched).toEqual([{ workflow: "robochi-vm.yml", ref: "main", inputs: { command: "bun test", label: "run unit tests" } }]);
		expect(text).toContain("VM dispatched");
	});

	test("createVm rejects an empty command", async () => {
		const { github } = fakeGithub();
		const vm = new GitHubVmService(github, "robochi-vm.yml", "main");
		await expect(vm.createVm("   ")).rejects.toThrow("non-empty command");
	});

	test("vmStatus lists runs and reads a run's log tail", async () => {
		const { github } = fakeGithub();
		const vm = new GitHubVmService(github, "robochi-vm.yml", "main");

		const list = await vm.vmStatus();
		expect(list).toContain("#42 queued");
		expect(list).toContain("robochi-vm · bun test");

		const status = await vm.vmStatus(42);
		expect(status).toContain("Run #42");
		expect(status).toContain("conclusion=success");
		expect(status).toContain("line two PASS");
	});
});
