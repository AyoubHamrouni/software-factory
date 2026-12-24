import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../src/cli/security-commands.ts";
import { verifySecurityDiff } from "../src/core/security/verify.ts";

describe("Security finding disposition across shifted lines", () => {
	let testDir: string;
	let repoDir: string;
	let policyFile: string;

	// Assembled at runtime so the committed source carries no secret-shaped
	// literal; the written fixture files still contain a flaggable pattern.
	const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "sec-disposition-"));
		repoDir = join(testDir, "repo");
		mkdirSync(repoDir, { recursive: true });
		policyFile = join(testDir, "trusted-policy.json");
		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Disposition Tester"]);
		runGit(["config", "user.email", "disposition@example.com"]);
	});

	afterEach(() => {
		try {
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	async function initPolicy(): Promise<void> {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand([
			"security",
			"policy",
			"init",
			"--profile",
			"preview-secrets",
			"--output",
			policyFile,
			"--repo",
			repoDir,
		]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	}

	it("labels a shifted pre-existing secret as preexisting (still blocking per policy)", async () => {
		// Base already contains the secret on line 2.
		writeFileSync(join(repoDir, "secret.txt"), `header = "ok"\nkey = "${fakeAwsKey}"\n`);
		runGit(["add", "."]);
		runGit(["commit", "-m", "base with secret"]);
		const base = runGit(["rev-parse", "HEAD"]);

		// Head only inserts lines above; the secret itself is untouched.
		writeFileSync(
			join(repoDir, "secret.txt"),
			`// inserted line one\n// inserted line two\nheader = "ok"\nkey = "${fakeAwsKey}"\n`,
		);
		runGit(["add", "."]);
		runGit(["commit", "-m", "shift secret down"]);
		const head = runGit(["rev-parse", "HEAD"]);

		await initPolicy();
		const outDir = join(testDir, "shifted-bundle");
		mkdirSync(outDir, { recursive: true });
		const result = await verifySecurityDiff({
			repoPath: repoDir,
			baseRef: base,
			headRef: head,
			policyPath: policyFile,
			outputDir: outDir,
		});

		const secrets = result.report.findings.filter((f) => f.checkId === "gitleaks");
		expect(secrets.length).toBeGreaterThanOrEqual(1);
		for (const finding of secrets) {
			expect(finding.disposition).toBe("preexisting");
		}
		// Per the security report contract, preexisting blocking findings
		// are disclosed — not suppressed — so the verdict still fails.
		// The disposition label is what this case pins down.
		expect(result.report.verdict).toBe("fail");
	}, 120000);

	it("still blocks a genuinely new secret on an unchanged line", async () => {
		writeFileSync(join(repoDir, "notes.txt"), 'header = "ok"\n');
		runGit(["add", "."]);
		runGit(["commit", "-m", "clean base"]);
		const base = runGit(["rev-parse", "HEAD"]);

		writeFileSync(join(repoDir, "notes.txt"), `header = "ok"\nkey = "${fakeAwsKey}"\n`);
		runGit(["add", "."]);
		runGit(["commit", "-m", "add secret"]);
		const head = runGit(["rev-parse", "HEAD"]);

		await initPolicy();
		const outDir = join(testDir, "new-bundle");
		mkdirSync(outDir, { recursive: true });
		const result = await verifySecurityDiff({
			repoPath: repoDir,
			baseRef: base,
			headRef: head,
			policyPath: policyFile,
			outputDir: outDir,
		});

		const secrets = result.report.findings.filter((f) => f.checkId === "gitleaks");
		expect(secrets.length).toBeGreaterThanOrEqual(1);
		expect(secrets.some((f) => f.disposition === "new")).toBe(true);
		expect(result.report.verdict).toBe("fail");
	}, 120000);
});
