import { afterEach, describe, expect, test } from "bun:test";
import { configureGitIdentity, resolveGitIdentity } from "./git-identity";

const originalEnvironment = {
	GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
	GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
	GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
	GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL
};

afterEach(() => {
	for (const [key, value] of Object.entries(originalEnvironment)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
});

describe("git identity", () => {
	test("uses the token user's public email when available", () => {
		expect(resolveGitIdentity({ login: "robochi", id: 7, email: "bot@example.com" })).toEqual({ name: "robochi", email: "bot@example.com" });
	});

	test("falls back to the token user's GitHub noreply address", () => {
		expect(resolveGitIdentity({ login: "robochi", id: 306500957, email: null })).toEqual({ name: "robochi", email: "306500957+robochi@users.noreply.github.com" });
	});

	test("configures author and committer identity from the token user", () => {
		const identity = configureGitIdentity({ login: "robochi", id: 306500957, email: null });

		expect(identity).toEqual({ name: "robochi", email: "306500957+robochi@users.noreply.github.com" });
		expect(process.env.GIT_AUTHOR_NAME).toBe(identity.name);
		expect(process.env.GIT_AUTHOR_EMAIL).toBe(identity.email);
		expect(process.env.GIT_COMMITTER_NAME).toBe(identity.name);
		expect(process.env.GIT_COMMITTER_EMAIL).toBe(identity.email);
	});
});
