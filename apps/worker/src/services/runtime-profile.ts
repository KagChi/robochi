import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface RuntimeProfile {
	supported: boolean;
	emptyRepository: boolean;
	runtimes: string[];
	packageManagers: string[];
	buildFiles: string[];
	availableCommands: string[];
	defaultVerifyCommands: string[];
	unsupportedReasons: string[];
}

interface PackageJson {
	scripts?: Record<string, string>;
}

const VERIFY_SCRIPT_PRIORITY = ["type-check", "check", "lint", "test", "build"];

async function fileExists(directory: string, filePath: string): Promise<boolean> {
	try {
		const stat = await fs.stat(path.join(directory, filePath));
		return stat.isFile();
	} catch {
		return false;
	}
}

async function readTextFile(directory: string, filePath: string): Promise<string | null> {
	try {
		return await fs.readFile(path.join(directory, filePath), "utf8");
	} catch {
		return null;
	}
}

async function isRepositoryEmpty(directory: string): Promise<boolean> {
	try {
		const entries = await fs.readdir(directory, { withFileTypes: true });
		return entries.every((entry) => entry.name === ".git" || entry.name === ".gitkeep");
	} catch {
		return true;
	}
}

function pushUnique(target: string[], value: string): void {
	if (!target.includes(value)) {
		target.push(value);
	}
}

function parseMakeTargets(content: string): string[] {
	return content
		.split("\n")
		.map((line) => {
			const match = line.match(/^([A-Za-z0-9_.-]+):(?:\s|$)/);
			return match?.[1] ?? null;
		})
		.filter((target): target is string => target !== null && !target.startsWith("."));
}

function parsePackageJson(content: string): PackageJson | null {
	try {
		return JSON.parse(content) as PackageJson;
	} catch {
		return null;
	}
}

export async function buildRuntimeProfile(directory: string): Promise<RuntimeProfile> {
	const emptyRepository = await isRepositoryEmpty(directory);
	const runtimes: string[] = [];
	const packageManagers: string[] = [];
	const buildFiles: string[] = [];
	const availableCommands: string[] = [];
	const defaultVerifyCommands: string[] = [];
	const unsupportedReasons: string[] = [];

	const packageJsonText = await readTextFile(directory, "package.json");
	if (packageJsonText) {
		pushUnique(runtimes, "javascript-typescript");
		pushUnique(buildFiles, "package.json");
		pushUnique(packageManagers, "bun");

		const packageJson = parsePackageJson(packageJsonText);
		const scripts = packageJson?.scripts ?? {};
		for (const scriptName of Object.keys(scripts)) {
			pushUnique(availableCommands, `bun run ${scriptName}`);
		}
		for (const scriptName of VERIFY_SCRIPT_PRIORITY) {
			if (scripts[scriptName]) {
				defaultVerifyCommands.push(`bun run ${scriptName}`);
			}
		}

		if ((await fileExists(directory, "package-lock.json")) || (await fileExists(directory, "pnpm-lock.yaml")) || (await fileExists(directory, "yarn.lock"))) {
			unsupportedReasons.push("npm, pnpm, or yarn lockfile found; Docker runtime will use bun instead of those package managers");
		}
	}

	for (const filePath of ["bun.lock", "bun.lockb", "tsconfig.json", "biome.json"]) {
		if (await fileExists(directory, filePath)) {
			pushUnique(buildFiles, filePath);
		}
	}

	if (await fileExists(directory, "go.mod")) {
		pushUnique(runtimes, "go");
		pushUnique(buildFiles, "go.mod");
		pushUnique(availableCommands, "go test ./...");
		defaultVerifyCommands.push("go test ./...");
	}

	const hasMavenWrapper = await fileExists(directory, "mvnw");
	const hasGradleWrapper = await fileExists(directory, "gradlew");
	const hasPom = await fileExists(directory, "pom.xml");
	const hasBuildGradle = (await fileExists(directory, "build.gradle")) || (await fileExists(directory, "build.gradle.kts"));

	if (hasPom || hasBuildGradle || hasMavenWrapper || hasGradleWrapper) {
		pushUnique(runtimes, "java");
		if (hasPom) {
			pushUnique(buildFiles, "pom.xml");
		}
		if (hasBuildGradle) {
			pushUnique(buildFiles, "build.gradle");
		}
		if (hasMavenWrapper) {
			pushUnique(buildFiles, "mvnw");
			pushUnique(availableCommands, "./mvnw test");
			defaultVerifyCommands.push("./mvnw test");
		} else if (hasPom) {
			unsupportedReasons.push("pom.xml found without ./mvnw; Docker runtime has JDK but no system mvn");
		}
		if (hasGradleWrapper) {
			pushUnique(buildFiles, "gradlew");
			pushUnique(availableCommands, "./gradlew test");
			defaultVerifyCommands.push("./gradlew test");
		} else if (hasBuildGradle) {
			unsupportedReasons.push("Gradle build file found without ./gradlew; Docker runtime has JDK but no system gradle");
		}
	}

	const makefileText = (await readTextFile(directory, "Makefile")) ?? (await readTextFile(directory, "makefile"));
	if (makefileText) {
		pushUnique(runtimes, "make");
		pushUnique(buildFiles, "Makefile");
		const targets = parseMakeTargets(makefileText);
		for (const target of targets) {
			pushUnique(availableCommands, `make ${target}`);
		}
		for (const target of ["test", "check", "lint", "build"]) {
			if (targets.includes(target)) {
				defaultVerifyCommands.push(`make ${target}`);
			}
		}
	}

	if (await fileExists(directory, "Cargo.toml")) {
		unsupportedReasons.push("Cargo.toml found; Docker runtime does not support Rust/Cargo yet");
	}

	if ((await fileExists(directory, "pyproject.toml")) || (await fileExists(directory, "requirements.txt")) || (await fileExists(directory, "uv.lock"))) {
		unsupportedReasons.push("Python project files found; Docker runtime does not support Python/pip/uv yet");
	}

	const blockingReasons = unsupportedReasons.filter((reason) => !reason.includes("will use bun instead"));
	if (!emptyRepository && runtimes.length === 0 && blockingReasons.length === 0) {
		unsupportedReasons.push("No supported Docker runtime detected for this repository");
	}

	const finalBlockingReasons = unsupportedReasons.filter((reason) => !reason.includes("will use bun instead"));

	return {
		supported: (emptyRepository || runtimes.length > 0) && finalBlockingReasons.length === 0,
		emptyRepository,
		runtimes,
		packageManagers,
		buildFiles,
		availableCommands,
		defaultVerifyCommands,
		unsupportedReasons
	};
}

export function formatRuntimeProfile(profile: RuntimeProfile): string {
	return `Supported: ${profile.supported ? "yes" : "no"}
Empty repository: ${profile.emptyRepository ? "yes" : "no"}
Runtimes: ${profile.runtimes.join(", ") || "none"}
Package managers: ${profile.packageManagers.join(", ") || "none"}
Build files: ${profile.buildFiles.join(", ") || "none"}
Available commands: ${profile.availableCommands.join(", ") || "none"}
Default verification commands: ${profile.defaultVerifyCommands.join(", ") || "none"}
Unsupported reasons: ${profile.unsupportedReasons.join("; ") || "none"}`;
}
