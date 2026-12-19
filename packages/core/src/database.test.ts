import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { DatabaseService } from "./database";

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const schema = `robochi_test_${process.pid}`;

/** Direct (non-pooler) connection pinned to the test schema: Neon's pooler rejects startup options. */
function schemaUrl(baseUrl: string, name: string): string {
	const url = new URL(baseUrl);
	url.hostname = url.hostname.replace("-pooler.", ".");
	url.searchParams.set("options", `-c search_path=${name}`);
	return url.toString();
}
const describeDb = DATABASE_URL ? describe : describe.skip;

let admin: SQL | null = null;
const fixtures: DatabaseService[] = [];

beforeAll(async () => {
	if (!DATABASE_URL) {
		return;
	}
	admin = new SQL(schemaUrl(DATABASE_URL, "public"), { max: 1 });
	await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await admin.unsafe(`CREATE SCHEMA ${schema}`);
});

beforeEach(async () => {
	if (!admin) {
		return;
	}
	await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await admin.unsafe(`CREATE SCHEMA ${schema}`);
});

afterEach(async () => {
	for (const db of fixtures.splice(0)) {
		await db.close();
	}
});

afterAll(async () => {
	if (admin) {
		await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		await admin.close();
	}
});

function createDatabase(): DatabaseService {
	const db = new DatabaseService(schemaUrl(DATABASE_URL as string, schema));
	fixtures.push(db);
	return db;
}

describeDb("DatabaseService", () => {
	test("persists a mention as a durable comment request", async () => {
		const db = createDatabase();
		const inserted = await db.enqueueComment({
			commentId: 42,
			issueNumber: 1,
			issueTitle: "Init project",
			body: "@robochi work on this",
			mentionedBy: "kagchi"
		});

		expect(inserted).toBe(true);
		expect(
			await db.enqueueComment({
				commentId: 42,
				issueNumber: 1,
				issueTitle: "Init project",
				body: "@robochi work on this",
				mentionedBy: "kagchi"
			})
		).toBe(false);

		const request = await db.getCommentRequest(42);
		expect(request?.status).toBe("pending");
		expect(request?.comment_body).toContain("@robochi");

		await db.updateCommentIntent(42, "work_on_it");
		expect((await db.getCommentRequest(42))?.intent).toBe("work_on_it");
	}, 30_000);

	test("tracks retry cycles and exactly-once notification claims", async () => {
		const db = createDatabase();
		const worktreeId = await db.createWorktree(1, "feat/test", "/tmp/worktree", {
			commentId: 42,
			issueTitle: "Init project"
		});
		await db.enqueueComment({ commentId: 42, issueNumber: 1, issueTitle: "Init project", body: "work", mentionedBy: "kagchi" });
		await db.attachCommentToWorktree(42, worktreeId);
		expect((await db.getCommentRequest(42))?.status).toBe("processing");

		expect(await db.incrementWorktreeRetryCycle(worktreeId)).toBe(1);
		expect(await db.incrementWorktreeRetryCycle(worktreeId)).toBe(2);
		await db.resumeWorktreeForMention(worktreeId);
		expect((await db.getWorktreeById(worktreeId))?.retry_cycles).toBe(0);

		expect(await db.markFailureNotified(worktreeId)).toBe(true);
		expect(await db.markFailureNotified(worktreeId)).toBe(false);
		expect(await db.markFinalNotified(worktreeId)).toBe(true);
		expect(await db.markFinalNotified(worktreeId)).toBe(false);

		await db.updateWorktreeStatus(worktreeId, "completed", "https://github.com/o/r/pull/1");
		await db.updateWorktreeStatus(worktreeId, "failed");
		expect((await db.getWorktreeById(worktreeId))?.pr_url).toBe("https://github.com/o/r/pull/1");

		await db.completeCommentsForWorktree(worktreeId, "completed");
		expect((await db.getCommentRequest(42))?.status).toBe("completed");
	}, 30_000);
});
