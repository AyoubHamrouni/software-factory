import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../src/cli/security-commands.ts";
import { readSecurityBundle } from "../src/core/security/report-reader.ts";
import { SecurityVerificationInputError, verifySecurityDiff } from "../src/core/security/verify.ts";

describe("Security Report Reader", () => {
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

	beforeEach(async () => {
		testRepoDir = mkdtempSync(join(tmpdir(), "sec-reader-repo-"));
		outputDir = join(mkdtempSync(join(tmpdir(), "sec-reader-out-")), "bundle");
		const policyDir = mkdtempSync(join(tmpdir(), "sec-reader-pol-"));
		policyFile = join(policyDir, "policy.json");

		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Reader Tester"]);
		runGit(["config", "user.email", "reader@example.com"]);

		writeFileSync(join(testRepoDir, "app.ts"), "export const a = 1;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Initial"]);
		baseCommit = runGit(["rev-parse", "HEAD"]);

		writeFileSync(join(testRepoDir, "app.ts"), "export const a = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Update"]);
		headCommit = runGit(["rev-parse", "HEAD"]);

		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			}),
		);

		await verifySecurityDiff({
			repoPath: testRepoDir,
			baseRef: baseCommit,
			headRef: headCommit,
			policyPath: policyFile,
			outputDir,
		});
	});

	afterEach(() => {
		try {
			rmSync(testRepoDir, { recursive: true, force: true });
			rmSync(outputDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("successfully reads and verifies integrity of a generated report bundle", () => {
		const result = readSecurityBundle({ bundleDir: outputDir });

		expect(result.report).toBeDefined();
		expect(result.report.schemaVersion).toBe(1);
		expect(result.report.verdict).toBe("pass");
		expect(result.manifest.files.length).toBe(2);
		expect(result.exitCode).toBe(0);
		expect(result.markdown).toContain("Security Verification Report");
	});

	it("detects tampering when report.json is modified after bundle generation", () => {
		const reportPath = join(outputDir, "report.json");
		const original = JSON.parse(readFileSync(reportPath, "utf8"));
		original.tampered = true;
		writeFileSync(reportPath, JSON.stringify(original));

		expect(() => readSecurityBundle({ bundleDir: outputDir })).toThrow(
			/Bundle manifest integrity check failed.*tampering detected/,
		);
	});

	it("detects tampering when report.md is modified after bundle generation", () => {
		const mdPath = join(outputDir, "report.md");
		writeFileSync(mdPath, "# Tampered Report\n");

		expect(() => readSecurityBundle({ bundleDir: outputDir })).toThrow(
			/Bundle manifest integrity check failed.*tampering detected/,
		);
	});

	it("rejects reading bundle with symbolic link files", () => {
		// Create a separate bundle with a symlink in it
		const badBundleDir = mkdtempSync(join(tmpdir(), "bad-bundle-"));
		try {
			const targetFile = join(badBundleDir, "real.txt");
			writeFileSync(targetFile, "real");
			const linkFile = join(badBundleDir, "report.json");
			symlinkSync(targetFile, linkFile);
			writeFileSync(
				join(badBundleDir, "manifest.json"),
				JSON.stringify({
					reportId: "test",
					createdAt: new Date().toISOString(),
					files: [{ path: "report.json", sha256: "somehash" }],
				}),
			);

			expect(() => readSecurityBundle({ bundleDir: badBundleDir })).toThrow(SecurityVerificationInputError);
		} finally {
			rmSync(badBundleDir, { recursive: true, force: true });
		}
	});

	it("handles CLI invocation 'security report <bundle-dir>'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "report", outputDir]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	});

	it("handles CLI invocation 'security report <bundle-dir> --json'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "report", outputDir, "--json"]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	});

	it("exits with 3 on missing bundle directory argument", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "report"]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(3);
	});
});
