import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../src/cli/security-commands.ts";

describe("Security Diff CLI Commands and Artifacts", () => {
	let testRepoDir: string;
	let outputDir: string;
	let policyFile: string;
	let baseCommit: string;
	let headCommit: string;

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: testRepoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		testRepoDir = mkdtempSync(join(tmpdir(), "sec-cmd-repo-"));
		outputDir = join(mkdtempSync(join(tmpdir(), "sec-cmd-out-")), "bundle");
		const policyDir = mkdtempSync(join(tmpdir(), "sec-cmd-pol-"));
		policyFile = join(policyDir, "policy.json");

		// Initialize repo
		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Test Committer"]);
		runGit(["config", "user.email", "committer@example.com"]);

		writeFileSync(join(testRepoDir, "app.ts"), "export const val = 42;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Base commit"]);
		baseCommit = runGit(["rev-parse", "HEAD"]);

		// Write owner policy
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			}),
		);
	});

	afterEach(() => {
		try {
			rmSync(testRepoDir, { recursive: true, force: true });
			rmSync(outputDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("returns false for non-security command", async () => {
		const handled = await handleSecurityCommand(["other-command"]);
		expect(handled).toBe(false);
	});

	it("displays help and exits with 0 for 'security help'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "--help"]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	});

	it("exits with code 3 on missing required options", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "verify", "--repo", testRepoDir]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(3);
	});

	it("executes clean verification, writes atomic bundle, and exits with 0", async () => {
		// Add clean change
		writeFileSync(join(testRepoDir, "feature.ts"), "export const greeting = 'hello';\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add clean feature"]);
		headCommit = runGit(["rev-parse", "HEAD"]);

		process.exitCode = undefined;
		const handled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			testRepoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);

		// Assert bundle artifacts
		expect(existsSync(join(outputDir, "report.json"))).toBe(true);
		expect(existsSync(join(outputDir, "report.md"))).toBe(true);
		expect(existsSync(join(outputDir, "manifest.json"))).toBe(true);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.schemaVersion).toBe(1);
		expect(report.verdict).toBe("pass");
		expect(report.findings).toEqual([]);

		const manifest = JSON.parse(readFileSync(join(outputDir, "manifest.json"), "utf8"));
		expect(manifest.files.length).toBe(2);
		expect(manifest.files.some((f: { path: string }) => f.path === "report.json")).toBe(true);
		expect(manifest.files.some((f: { path: string }) => f.path === "report.md")).toBe(true);
	});

	it("executes verification with secret leak, redacts output, and exits with 1", async () => {
		// Add secret leak
		const secret = "AKIAIOSFODNN7EXAMPLE";
		writeFileSync(join(testRepoDir, "credentials.env"), `AWS_KEY=${secret}\n`);
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add secret"]);
		headCommit = runGit(["rev-parse", "HEAD"]);

		process.exitCode = undefined;
		const handled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			testRepoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(1);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("fail");
		expect(report.findings.length).toBeGreaterThanOrEqual(1);

		const md = readFileSync(join(outputDir, "report.md"), "utf8");
		expect(md).toContain("FAILED");
		// Secret MUST NOT exist in report.json or report.md
		expect(readFileSync(join(outputDir, "report.json"), "utf8")).not.toContain(secret);
		expect(md).not.toContain(secret);
	});

	it("refuses to overwrite existing non-empty bundle directory and exits with 3", async () => {
		mkdirSync(outputDir, { recursive: true });
		writeFileSync(join(outputDir, "unrelated.txt"), "existing file");

		writeFileSync(join(testRepoDir, "clean.ts"), "console.log('hi');\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean"]);
		headCommit = runGit(["rev-parse", "HEAD"]);

		process.exitCode = undefined;
		const handled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			testRepoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(3);
	});
});
