import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverWorkspaceContract } from "../src/workspace/contract-discovery.ts";

const temporaryDirectories: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temporaryDirectories.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of temporaryDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Workspace Contract Auto-Discovery", () => {
	it("prefers explicit .factory.json or .runtime.json if present", () => {
		const dir = createTempDir("explicit-config-");
		writeFileSync(
			join(dir, ".factory.json"),
			JSON.stringify({
				packageManager: "pnpm",
				buildCommand: "pnpm run compile",
				testCommand: "pnpm run test:ci",
				lintCommand: "pnpm run lint:strict",
				typecheckCommand: "pnpm run typecheck",
			}),
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("explicit-config");
		expect(contract.packageManager).toBe("pnpm");
		expect(contract.buildCommand).toBe("pnpm run compile");
		expect(contract.testCommand).toBe("pnpm run test:ci");
		expect(contract.lintCommand).toBe("pnpm run lint:strict");
		expect(contract.typecheckCommand).toBe("pnpm run typecheck");
	});

	it("auto-detects Node.js npm project with scripts", () => {
		const dir = createTempDir("node-npm-");
		writeFileSync(join(dir, "package-lock.json"), "{}", "utf8");
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "test-node-app",
				scripts: {
					test: "vitest run",
					build: "tsc -b",
					check: "biome check",
				},
			}),
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("auto-detected");
		expect(contract.packageManager).toBe("npm");
		expect(contract.testCommand).toBe("npm test");
		expect(contract.buildCommand).toBe("npm run build");
		expect(contract.lintCommand).toBe("npm run check");
	});

	it("auto-detects Node.js pnpm project from pnpm-lock.yaml", () => {
		const dir = createTempDir("node-pnpm-");
		writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'", "utf8");
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "pnpm-app",
				scripts: {
					test: "jest",
					lint: "eslint .",
					typecheck: "tsc --noEmit",
				},
			}),
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("auto-detected");
		expect(contract.packageManager).toBe("pnpm");
		expect(contract.testCommand).toBe("pnpm test");
		expect(contract.lintCommand).toBe("pnpm run lint");
		expect(contract.typecheckCommand).toBe("pnpm run typecheck");
	});

	it("auto-detects Rust project from Cargo.toml", () => {
		const dir = createTempDir("rust-cargo-");
		writeFileSync(
			join(dir, "Cargo.toml"),
			`[package]
name = "rust-service"
version = "0.1.0"
`,
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("auto-detected");
		expect(contract.packageManager).toBe("cargo");
		expect(contract.buildCommand).toBe("cargo build");
		expect(contract.testCommand).toBe("cargo test");
		expect(contract.lintCommand).toBe("cargo clippy");
		expect(contract.typecheckCommand).toBe("cargo check");
	});

	it("auto-detects Python poetry project", () => {
		const dir = createTempDir("py-poetry-");
		writeFileSync(join(dir, "poetry.lock"), "", "utf8");
		writeFileSync(
			join(dir, "pyproject.toml"),
			`[tool.poetry]
name = "fastapi-service"
version = "0.1.0"
`,
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("auto-detected");
		expect(contract.packageManager).toBe("poetry");
		expect(contract.testCommand).toBe("poetry run pytest");
	});

	it("auto-detects Go project from go.mod", () => {
		const dir = createTempDir("go-mod-");
		writeFileSync(
			join(dir, "go.mod"),
			`module github.com/test/app
go 1.23
`,
			"utf8",
		);

		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("auto-detected");
		expect(contract.packageManager).toBe("go");
		expect(contract.buildCommand).toBe("go build ./...");
		expect(contract.testCommand).toBe("go test ./...");
	});

	it("returns unknown when no recognizable project files exist", () => {
		const dir = createTempDir("empty-dir-");
		const contract = discoverWorkspaceContract(dir);
		expect(contract.source).toBe("none");
		expect(contract.packageManager).toBe("unknown");
	});
});
