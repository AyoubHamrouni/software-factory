import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "poetry" | "pipenv" | "pip" | "go" | "unknown";

export interface DiscoveredWorkspaceContract {
	packageManager: PackageManager;
	buildCommand?: string;
	testCommand?: string;
	lintCommand?: string;
	typecheckCommand?: string;
	source: "explicit-config" | "auto-detected" | "none";
}

/**
 * Automatically discovers workspace execution contracts (package manager, build, test, lint, typecheck).
 * Prioritizes explicit configuration (.factory.json, .runtime.json) before inspecting project manifests.
 */
export function discoverWorkspaceContract(workspaceRoot: string): DiscoveredWorkspaceContract {
	// 1. Check for explicit configuration (.factory.json or .runtime.json)
	for (const configFile of [".factory.json", ".runtime.json"]) {
		const configPath = join(workspaceRoot, configFile);
		if (existsSync(configPath)) {
			try {
				const parsed = JSON.parse(readFileSync(configPath, "utf8"));
				return {
					packageManager: parsed.packageManager ?? "unknown",
					buildCommand: parsed.buildCommand,
					testCommand: parsed.testCommand,
					lintCommand: parsed.lintCommand,
					typecheckCommand: parsed.typecheckCommand,
					source: "explicit-config",
				};
			} catch {
				// Malformed config: ignore and fall through to auto-detection
			}
		}
	}

	// 2. Node.js ecosystem detection
	const packageJsonPath = join(workspaceRoot, "package.json");
	if (existsSync(packageJsonPath)) {
		let pm: PackageManager = "npm";
		if (existsSync(join(workspaceRoot, "pnpm-lock.yaml"))) {
			pm = "pnpm";
		} else if (existsSync(join(workspaceRoot, "yarn.lock"))) {
			pm = "yarn";
		} else if (existsSync(join(workspaceRoot, "bun.lockb")) || existsSync(join(workspaceRoot, "bun.lock"))) {
			pm = "bun";
		} else if (existsSync(join(workspaceRoot, "package-lock.json"))) {
			pm = "npm";
		}

		let scripts: Record<string, string> = {};
		try {
			const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
			scripts = pkg.scripts ?? {};
		} catch {
			// ignore JSON error
		}

		const testCommand = scripts.test ? `${pm} test` : undefined;
		const buildCommand = scripts.build ? `${pm} run build` : undefined;
		const lintCommand = scripts.lint ? `${pm} run lint` : scripts.check ? `${pm} run check` : undefined;
		const typecheckCommand = scripts.typecheck
			? `${pm} run typecheck`
			: scripts["check:types"]
				? `${pm} run check:types`
				: undefined;

		return {
			packageManager: pm,
			buildCommand,
			testCommand,
			lintCommand,
			typecheckCommand,
			source: "auto-detected",
		};
	}

	// 3. Rust Cargo detection
	const cargoTomlPath = join(workspaceRoot, "Cargo.toml");
	if (existsSync(cargoTomlPath)) {
		return {
			packageManager: "cargo",
			buildCommand: "cargo build",
			testCommand: "cargo test",
			lintCommand: "cargo clippy",
			typecheckCommand: "cargo check",
			source: "auto-detected",
		};
	}

	// 4. Python detection
	const pyprojectPath = join(workspaceRoot, "pyproject.toml");
	const poetryLockPath = join(workspaceRoot, "poetry.lock");
	const pipfilePath = join(workspaceRoot, "Pipfile");
	if (existsSync(poetryLockPath) || existsSync(pyprojectPath)) {
		const isPoetry = existsSync(poetryLockPath);
		return {
			packageManager: isPoetry ? "poetry" : "pip",
			buildCommand: isPoetry ? "poetry build" : undefined,
			testCommand: isPoetry ? "poetry run pytest" : "pytest",
			lintCommand: isPoetry ? "poetry run ruff check" : "ruff check",
			typecheckCommand: isPoetry ? "poetry run mypy ." : "mypy .",
			source: "auto-detected",
		};
	}
	if (existsSync(pipfilePath)) {
		return {
			packageManager: "pipenv",
			testCommand: "pipenv run pytest",
			source: "auto-detected",
		};
	}

	// 5. Go detection
	const goModPath = join(workspaceRoot, "go.mod");
	if (existsSync(goModPath)) {
		return {
			packageManager: "go",
			buildCommand: "go build ./...",
			testCommand: "go test ./...",
			lintCommand: "golangci-lint run",
			source: "auto-detected",
		};
	}

	return {
		packageManager: "unknown",
		source: "none",
	};
}
