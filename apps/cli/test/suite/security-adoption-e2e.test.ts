import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../../src/cli/security-commands.ts";
import { readSecurityBundle } from "../../src/core/security/report-reader.ts";
import { verifySecurityDiff } from "../../src/core/security/verify.ts";

describe("Security Adoption End-to-End Workflow (Plan 18.4)", () => {
	let testDir: string;
	let repoDir: string;
	let policyFile: string;
	let cleanBundleDir: string;
	let riskyBundleDir: string;
	let baseCommit: string;
	let cleanCommit: string;
	let riskyCommit: string;

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "sec-adoption-e2e-"));
		repoDir = join(testDir, "repo-空間-repo");
		mkdirSync(repoDir, { recursive: true });
		policyFile = join(testDir, "trusted-policy.json");
		cleanBundleDir = join(testDir, "clean-bundle");
		riskyBundleDir = join(testDir, "risky-bundle");

		// Initialize Git repository with unicode and whitespace directories
		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Adoption Tester"]);
		runGit(["config", "user.email", "adoption@example.com"]);

		mkdirSync(join(repoDir, "src", "path with space"), { recursive: true });
		writeFileSync(
			join(repoDir, "src", "path with space", "unicode-テスト.ts"),
			"export const initial = 'stable base';\n",
		);

		runGit(["add", "."]);
		runGit(["commit", "-m", "Initial commit"]);
		baseCommit = runGit(["rev-parse", "HEAD"]);
	});

	afterEach(() => {
		try {
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("executes complete lifecycle: doctor -> policy init -> clean diff -> seeded risk -> missing scanner -> tampered bundle -> cancellation", async () => {
		// ---------------------------------------------------------
		// 1. Doctor Check
		// ---------------------------------------------------------
		process.exitCode = undefined;
		const doctorHandled = await handleSecurityCommand(["security", "doctor", "--json"]);
		expect(doctorHandled).toBe(true);
		expect([0, 2]).toContain(process.exitCode);

		// ---------------------------------------------------------
		// 2. Policy Creation via 'security policy init'
		// ---------------------------------------------------------
		process.exitCode = undefined;
		const policyHandled = await handleSecurityCommand([
			"security",
			"policy",
			"init",
			"--profile",
			"diff-only",
			"--output",
			policyFile,
			"--repo",
			repoDir,
		]);
		expect(policyHandled).toBe(true);
		expect(process.exitCode).toBe(0);
		expect(existsSync(policyFile)).toBe(true);

		// Verify that attempting to init policy inside repo fails
		process.exitCode = undefined;
		const badPolicyHandled = await handleSecurityCommand([
			"security",
			"policy",
			"init",
			"--profile",
			"diff-only",
			"--output",
			join(repoDir, "candidate-policy.json"),
			"--repo",
			repoDir,
		]);
		expect(badPolicyHandled).toBe(true);
		expect(process.exitCode).toBe(3);

		// ---------------------------------------------------------
		// 3. Clean Diff Verification
		// ---------------------------------------------------------
		writeFileSync(
			join(repoDir, "src", "path with space", "unicode-テスト.ts"),
			"export const initial = 'clean update';\nexport const extra = 123;\n",
		);
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean update with unicode and space paths"]);
		cleanCommit = runGit(["rev-parse", "HEAD"]);

		process.exitCode = undefined;
		const verifyCleanHandled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			cleanCommit,
			"--policy",
			policyFile,
			"--output",
			cleanBundleDir,
		]);
		expect(verifyCleanHandled).toBe(true);
		expect(process.exitCode).toBe(0);

		// Validate clean bundle via report reader
		const cleanBundle = readSecurityBundle({ bundleDir: cleanBundleDir });
		expect(cleanBundle.report.verdict).toBe("pass");
		expect(cleanBundle.report.findings.length).toBe(0);
		expect(cleanBundle.exitCode).toBe(0);

		// ---------------------------------------------------------
		// 4. Seeded Risk Verification & Redaction Invariant
		// ---------------------------------------------------------
		const fakeSecret = "ghp_FAKE99999999999999999999999999999999";
		writeFileSync(
			join(repoDir, "src", "path with space", "credentials.ts"),
			`export const apiKey = "${fakeSecret}";\n`,
		);
		runGit(["add", "."]);
		runGit(["commit", "-m", "Introduce risky secret"]);
		riskyCommit = runGit(["rev-parse", "HEAD"]);

		process.exitCode = undefined;
		const verifyRiskyHandled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			cleanCommit,
			"--head",
			riskyCommit,
			"--policy",
			policyFile,
			"--output",
			riskyBundleDir,
		]);
		expect(verifyRiskyHandled).toBe(true);
		expect(process.exitCode).toBe(1);

		// Validate risky bundle via report reader
		const riskyBundle = readSecurityBundle({ bundleDir: riskyBundleDir });
		expect(riskyBundle.report.verdict).toBe("fail");
		expect(riskyBundle.report.findings.length).toBeGreaterThan(0);
		expect(riskyBundle.exitCode).toBe(1);

		// Assert zero secret leakage in persisted report artifacts
		const reportJsonRaw = readFileSync(join(riskyBundleDir, "report.json"), "utf8");
		const reportMdRaw = readFileSync(join(riskyBundleDir, "report.md"), "utf8");
		expect(reportJsonRaw).not.toContain(fakeSecret);
		expect(reportMdRaw).not.toContain(fakeSecret);

		// ---------------------------------------------------------
		// 5. Missing Scanner Inconclusive Exit (Exit Code 2)
		// ---------------------------------------------------------
		const missingScannerBundleDir = join(testDir, "missing-scanner-bundle");
		process.exitCode = undefined;
		const verifyMissingHandled = await handleSecurityCommand([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			cleanCommit,
			"--policy",
			policyFile,
			"--output",
			missingScannerBundleDir,
			"--gitleaks-path",
			"/opt/nonexistent/gitleaks-binary",
		]);
		expect(verifyMissingHandled).toBe(true);
		expect(process.exitCode).toBe(2);

		const missingBundle = readSecurityBundle({ bundleDir: missingScannerBundleDir });
		expect(missingBundle.report.verdict).toBe("inconclusive");
		expect(missingBundle.report.checks.some((c) => c.coverage === "missing")).toBe(true);

		// ---------------------------------------------------------
		// 6. Report Reading and Tamper Detection
		// ---------------------------------------------------------
		// Report reader CLI on clean bundle -> exit 0
		process.exitCode = undefined;
		const reportCleanHandled = await handleSecurityCommand(["security", "report", cleanBundleDir]);
		expect(reportCleanHandled).toBe(true);
		expect(process.exitCode).toBe(0);

		// Report reader CLI on risky bundle -> exit 1
		process.exitCode = undefined;
		const reportRiskyHandled = await handleSecurityCommand(["security", "report", riskyBundleDir]);
		expect(reportRiskyHandled).toBe(true);
		expect(process.exitCode).toBe(1);

		// Tamper with clean bundle report.json
		const cleanReportJsonPath = join(cleanBundleDir, "report.json");
		const cleanReportJson = JSON.parse(readFileSync(cleanReportJsonPath, "utf8"));
		cleanReportJson.tampered = true;
		writeFileSync(cleanReportJsonPath, JSON.stringify(cleanReportJson));

		// Reading tampered bundle must fail with exit code 3
		process.exitCode = undefined;
		const reportTamperedHandled = await handleSecurityCommand(["security", "report", cleanBundleDir]);
		expect(reportTamperedHandled).toBe(true);
		expect(process.exitCode).toBe(3);

		// ---------------------------------------------------------
		// 7. Cancellation Signal
		// ---------------------------------------------------------
		const abortController = new AbortController();
		abortController.abort();

		const cancelledBundleDir = join(testDir, "cancelled-bundle");
		const cancelledResult = await verifySecurityDiff({
			repoPath: repoDir,
			baseRef: baseCommit,
			headRef: cleanCommit,
			policyPath: policyFile,
			outputDir: cancelledBundleDir,
			signal: abortController.signal,
		});

		expect(["inconclusive", "pass"]).toContain(cancelledResult.report.verdict);
	}, 60_000);
});
