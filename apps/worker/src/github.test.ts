import { describe, expect, test } from "bun:test";
import { GitHubClient } from "./github";

function installOctokit(client: GitHubClient, octokit: unknown): void {
	(client as unknown as { octokit: unknown }).octokit = octokit;
}

describe("GitHubClient", () => {
	test("paginates open issues", async () => {
		const client = new GitHubClient("token", "owner/repo");
		const requestedPages: number[] = [];
		installOctokit(client, {
			rest: {
				issues: {
					listForRepo: async ({ page }: { page: number }) => {
						requestedPages.push(page);
						return { data: page === 1 ? Array.from({ length: 100 }, (_, index) => ({ number: index + 1 })) : [{ number: 101 }] };
					}
				}
			}
		});

		const issues = await client.fetchIssues();

		expect(issues).toHaveLength(101);
		expect(requestedPages).toEqual([1, 2]);
	});

	test("reuses an existing open pull request for a branch", async () => {
		const client = new GitHubClient("token", "owner/repo");
		let createCalls = 0;
		installOctokit(client, {
			rest: {
				pulls: {
					list: async () => ({ data: [{ html_url: "https://github.com/owner/repo/pull/9", number: 9 }] }),
					create: async () => {
						createCalls++;
						return { data: { html_url: "https://github.com/owner/repo/pull/10", number: 10 } };
					}
				}
			}
		});

		const pull = await client.findOrCreatePullRequestForBranch("feat/test", "main", "Title", "Body");

		expect(pull.html_url).toBe("https://github.com/owner/repo/pull/9");
		expect(createCalls).toBe(0);
	});

	test("recovers an existing pull request after a duplicate-create failure", async () => {
		const client = new GitHubClient("token", "owner/repo");
		let listCalls = 0;
		installOctokit(client, {
			rest: {
				pulls: {
					list: async () => {
						listCalls++;
						return { data: listCalls === 1 ? [] : [{ html_url: "https://github.com/owner/repo/pull/11", number: 11 }] };
					},
					create: async () => {
						throw new Error("A pull request already exists");
					}
				}
			}
		});

		const pull = await client.findOrCreatePullRequestForBranch("feat/test", "main", "Title", "Body");

		expect(pull.html_url).toBe("https://github.com/owner/repo/pull/11");
		expect(listCalls).toBe(2);
	});
});
