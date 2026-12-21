#!/usr/bin/env bun
// Minimal stdio MCP server that exposes the robochi "VM" tools to the agent:
// create_vm  — dispatch a fresh GitHub Actions container job (robochi-vm.yml)
// vm_status  — list VM runs, or read one run's status + log tail
import { createInterface } from "node:readline";

const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || "";
const VM_WORKFLOW = process.env.ROBOCHI_VM_WORKFLOW_FILE || "robochi-vm.yml";
const VM_REF = process.env.ROBOCHI_VM_REF || "main";
const [owner, repo] = GH_REPO.split("/");

const headers = () => ({
	Authorization: `Bearer ${GH_TOKEN}`,
	Accept: "application/vnd.github+json",
	"X-GitHub-Api-Version": "2022-11-28"
});

async function gh(method, path, body) {
	const res = await fetch(`https://api.github.com${path}`, {
		method,
		headers: { ...headers(), ...(body ? { "Content-Type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await res.text();
	let data = text;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		/* keep text */
	}
	if (!res.ok) {
		throw new Error(`GitHub API ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
	}
	return data;
}

async function createVm(args) {
	const command = String(args.command || "").trim();
	if (!command) throw new Error("create_vm requires a non-empty command");
	const label = String(args.label || command)
		.replace(/\s+/g, " ")
		.slice(0, 80);
	await gh("POST", `/repos/${owner}/${repo}/actions/workflows/${VM_WORKFLOW}/dispatches`, {
		ref: VM_REF,
		inputs: { command, label }
	});
	return `VM dispatched via ${VM_WORKFLOW} on ${VM_REF}: ${command}\nCall vm_status() for the run id, then vm_status(run_id) to read the log tail.`;
}

async function vmStatus(args) {
	const runId = args.run_id ? Number(args.run_id) : undefined;
	if (!runId) {
		const runs = await gh("GET", `/repos/${owner}/${repo}/actions/workflows/${VM_WORKFLOW}/runs?per_page=5`);
		const list = (runs.workflow_runs || []).map((r) => `#${r.id} ${r.status}${r.conclusion ? ` (${r.conclusion})` : ""} — ${r.display_title || ""} @ ${r.created_at} ${r.html_url}`);
		return list.length ? list.join("\n") : "No VM runs yet.";
	}
	const run = await gh("GET", `/repos/${owner}/${repo}/actions/runs/${runId}`);
	const jobs = await gh("GET", `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`);
	const lines = [`Run #${run.id}: status=${run.status} conclusion=${run.conclusion || "-"} ${run.html_url}`];
	for (const j of jobs.jobs || []) {
		lines.push(`- job ${j.id} "${j.name}": ${j.status}${j.conclusion ? ` (${j.conclusion})` : ""}`);
	}
	const job = (jobs.jobs || [])[0];
	if (job) {
		try {
			const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`, { headers: headers(), redirect: "follow" });
			const logs = await res.text();
			lines.push("", "Log tail:", logs.trim().slice(-4000));
		} catch (error) {
			lines.push("", `(log unavailable: ${error.message})`);
		}
	}
	return lines.join("\n");
}

const TOOLS = [
	{
		name: "create_vm",
		description:
			"Create a fresh disposable VM (a GitHub Actions container with Bun 1.5 and the repository checked out) and run a shell command in it. Use this when a task needs a clean runtime, an isolated environment, or a long build you do not want to run in the worktree.",
		inputSchema: {
			type: "object",
			properties: {
				command: { type: "string", description: "Shell command the VM runs after checking out the repository." },
				label: { type: "string", description: "Optional short label for the run." }
			},
			required: ["command"]
		}
	},
	{
		name: "vm_status",
		description: "List recent VM runs (no arguments) or read one VM run's status, jobs and log tail (run_id).",
		inputSchema: {
			type: "object",
			properties: {
				run_id: { type: "number", description: "Workflow run id to inspect." }
			}
		}
	}
];

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message) {
	const { id, method, params } = message;
	if (id === undefined || id === null) {
		return; // notification (e.g. notifications/initialized)
	}
	try {
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: params?.protocolVersion || "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "robochi-vm", version: "1.0.0" }
				}
			});
			return;
		}
		if (method === "tools/list") {
			send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
			return;
		}
		if (method === "tools/call") {
			const name = params?.name;
			const args = params?.arguments || {};
			let text;
			if (name === "create_vm") text = await createVm(args);
			else if (name === "vm_status") text = await vmStatus(args);
			else throw new Error(`Unknown tool: ${name}`);
			send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
			return;
		}
		if (method === "ping") {
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	} catch (error) {
		send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true } });
	}
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let message;
	try {
		message = JSON.parse(trimmed);
	} catch {
		return;
	}
	void handle(message);
});
