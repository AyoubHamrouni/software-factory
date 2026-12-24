import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../src/cli/security-commands.ts";
import { initSecurityPolicy } from "../src/core/security/policy-init.ts";
import { SecurityVerificationInputError } from "../src/core/security/verify.ts";

describe("Security Policy Init", () => {
	let tempDir: string;
	let repoDir: string;
	let policyFile: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "sec-policy-test-"));
		repoDir = mkdtempSync(join(tmpdir(), "sec-repo-test-"));
		policyFile = join(tempDir, "policy.json");
	});

	afterEach(() => {
		try {
			rmSync(tempDir, { recursive: true, force: true });
			rmSync(repoDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("initializes a valid standard-diff / diff-only policy file", () => {
		const result = initSecurityPolicy({
			profile: "diff-only",
			outputPath: policyFile,
		});

		expect(result.policy.schemaVersion).toBe(1);
		expect(result.policy.profile).toBe("diff-only");
		expect(result.policy.requiredChecks).toEqual(["gitleaks", "semgrep"]);
		expect(result.policy.rules?.expectedScannerVersions?.gitleaks).toBeDefined();
		expect(result.policy.rules?.expectedScannerVersions?.semgrep).toBeDefined();

		expect(existsSync(policyFile)).toBe(true);
		const written = JSON.parse(readFileSync(policyFile, "utf8"));
		expect(written.profile).toBe("diff-only");
	});

	it("initializes a preview-secrets / minimal-diff policy file", () => {
		const result = initSecurityPolicy({
			profile: "minimal-diff",
			outputPath: policyFile,
		});

		expect(result.policy.profile).toBe("preview-secrets");
		expect(result.policy.requiredChecks).toEqual(["gitleaks"]);
	});

	it("initializes an observed-execution policy file with trace-capability requirement", () => {
		const result = initSecurityPolicy({
			profile: "observed-execution",
			outputPath: policyFile,
		});

		expect(result.policy.profile).toBe("observed-execution");
		expect(result.policy.requiredChecks).toContain("trace-capability");
	});

	it("refuses to write policy inside candidate repository", () => {
		const insideRepoPolicy = join(repoDir, "policy.json");
		expect(() =>
			initSecurityPolicy({
				profile: "diff-only",
				outputPath: insideRepoPolicy,
				repoPath: repoDir,
			}),
		).toThrow(SecurityVerificationInputError);
	});

	it("refuses to overwrite existing policy file without force flag", () => {
		writeFileSync(policyFile, "existing content");
		expect(() =>
			initSecurityPolicy({
				profile: "diff-only",
				outputPath: policyFile,
			}),
		).toThrow(SecurityVerificationInputError);

		// With force: true, should succeed
		const result = initSecurityPolicy({
			profile: "diff-only",
			outputPath: policyFile,
			force: true,
		});
		expect(result.policy.profile).toBe("diff-only");
	});

	it("handles CLI invocation 'security policy init --profile diff-only --output <path>'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand([
			"security",
			"policy",
			"init",
			"--profile",
			"diff-only",
			"--output",
			policyFile,
			"--force",
		]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
		expect(existsSync(policyFile)).toBe(true);
	});

	it("exits with 3 on missing required options for 'security policy init'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "policy", "init"]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(3);
	});

	it("handles CLI invocation 'security policy --help'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "policy", "--help"]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	});
});
