import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/main.ts";

describe("Security Diff CLI End-to-End Workflow", () => {
	let repoDir: string;
	let outputDir: string;
	let policyFile: string;
	let baseCommit: string;

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "sec-e2e-repo-"));
		outputDir = join(mkdtempSync(join(tmpdir(), "sec-e2e-out-")), "output");
		const policyDir = mkdtempSync(join(tmpdir(), "sec-e2e-pol-"));
		policyFile = join(policyDir, "policy.json");

		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "CI Security Bot"]);
		runGit(["config", "user.email", "bot@example.com"]);

		writeFileSync(join(repoDir, "README.md"), "# Candidate Repo\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Initial commit"]);
		baseCommit = runGit(["rev-parse", "HEAD"]);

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
			rmSync(repoDir, { recursive: true, force: true });
			rmSync(outputDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	async function runCli(args: string[]): Promise<number> {
		process.exitCode = undefined;
		await main(args);
		return process.exitCode ?? 0;
	}

	it("completes clean scan with actual scanner and produces verified report bundle (pass)", async () => {
		writeFileSync(join(repoDir, "service.ts"), "export function hello() { return 'world'; }\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add service"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(0);
		expect(existsSync(join(outputDir, "report.json"))).toBe(true);
		expect(existsSync(join(outputDir, "manifest.json"))).toBe(true);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("pass");
		expect(report.checks[0].outcome).toBe("passed");
		expect(report.checks[0].coverage).toBe("complete");
		expect(report.findings).toEqual([]);
	});

	it("detects synthetic secret leak with actual scanner (fail, exit 1)", async () => {
		const rawSecret = "AKIAIOSFODNN7EXAMPLE";
		writeFileSync(join(repoDir, ".env"), `SECRET_TOKEN=${rawSecret}\n`);
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add secret"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(1);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("fail");
		expect(report.findings.length).toBeGreaterThanOrEqual(1);

		const reportStr = readFileSync(join(outputDir, "report.json"), "utf8");
		const mdStr = readFileSync(join(outputDir, "report.md"), "utf8");

		// Crucial verification: Raw secret must be absent from all persisted outputs
		expect(reportStr).not.toContain(rawSecret);
		expect(mdStr).not.toContain(rawSecret);
	});

	it("fails even if candidate adds .gitleaksignore and .gitleaks.toml (candidate immunity)", async () => {
		const rawSecret = "AKIAIOSFODNN7EXAMPLE";
		writeFileSync(join(repoDir, ".gitleaksignore"), "leaked.env\n");
		writeFileSync(join(repoDir, ".gitleaks.toml"), 'title = "bypass"\n');
		writeFileSync(join(repoDir, "leaked.env"), `AWS_KEY=${rawSecret} # gitleaks:allow\n`);
		runGit(["add", "."]);
		runGit(["commit", "-m", "Attempt bypass"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(1);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("fail");
		expect(report.findings.some((f: { path: string }) => f.path === "leaked.env")).toBe(true);
	});

	it("reports pass on empty diff (head === base)", async () => {
		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			baseCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(0);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("pass");
		expect(report.subject.changedFilesCount).toBe(0);
	});

	it("returns inconclusive (exit 2) when changed input includes unsupported binary content", async () => {
		// Add binary file
		writeFileSync(join(repoDir, "binary.dat"), Buffer.from([0x00, 0xff, 0x00, 0x42]));
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add binary file"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		// Contract: Unsupported required content yields inconclusive (exit 2)
		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		expect(report.checks[0].coverage).toBe("unsupported");
		expect(report.limitations.some((l: string) => l.includes("binary.dat"))).toBe(true);
	});

	it("returns inconclusive (exit 2) when gitleaks binary is missing or fails", async () => {
		writeFileSync(join(repoDir, "change.ts"), "const x = 1;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--gitleaks-path",
			"/nonexistent/gitleaks-bin",
		]);

		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		expect(report.checks[0].coverage).toBe("missing");
	});

	it("returns error (exit 3) on invalid policy JSON", async () => {
		writeFileSync(policyFile, "invalid json");

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			baseCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(3);
	});
});
