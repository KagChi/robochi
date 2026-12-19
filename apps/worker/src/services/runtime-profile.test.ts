import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildRuntimeProfile } from "./runtime-profile";

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "robochi-runtime-"));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("buildRuntimeProfile", () => {
	test("marks an empty repository as bootstrap-capable", async () => {
		const directory = await createTemporaryDirectory();
		const profile = await buildRuntimeProfile(directory);

		expect(profile.emptyRepository).toBe(true);
		expect(profile.supported).toBe(true);
		expect(profile.defaultVerifyCommands).toEqual([]);
	});

	test("discovers Bun scripts after project files are created", async () => {
		const directory = await createTemporaryDirectory();
		await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ scripts: { check: "biome check .", test: "bun test" } }));

		const profile = await buildRuntimeProfile(directory);

		expect(profile.emptyRepository).toBe(false);
		expect(profile.supported).toBe(true);
		expect(profile.packageManagers).toContain("bun");
		expect(profile.defaultVerifyCommands).toEqual(["bun run check", "bun run test"]);
	});

	test("rejects a non-empty repository with no supported runtime", async () => {
		const directory = await createTemporaryDirectory();
		await fs.writeFile(path.join(directory, "README.md"), "# Documentation only");

		const profile = await buildRuntimeProfile(directory);

		expect(profile.emptyRepository).toBe(false);
		expect(profile.supported).toBe(false);
		expect(profile.unsupportedReasons.join(" ")).toContain("No supported Docker runtime");
	});
});
