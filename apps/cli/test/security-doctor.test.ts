import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleSecurityCommand } from "../src/cli/security-commands.ts";
import { runSecurityDoctor } from "../src/core/security/doctor.ts";

describe("Security Doctor", () => {
	let tempDir: string;
	let policyFile: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "sec-doctor-test-"));
		policyFile = join(tempDir, "policy.json");
	});

	afterEach(() => {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("runs doctor without policy and checks platform, scratch, and scanners", async () => {
		const report = await runSecurityDoctor();

		expect(report).toBeDefined();
		expect(["ready", "inconclusive", "invalid"]).toContain(report.status);
		expect(report.platform.os).toBe(process.platform);
		expect(report.platform.arch).toBe(process.arch);
		expect(report.isolation.networkEnforcement).toBe("unrestricted");
		expect(report.isolation.processSupervision).toBe("process-group");

		// Git should be available in standard test environment
		expect(report.scanners.git.found).toBe(true);

		const scratchCheck = report.checks.find((c) => c.code === "SCRATCH_WRITABLE");
		expect(scratchCheck).toBeDefined();
		expect(scratchCheck?.status).toBe("pass");

		expect(typeof report.nextStep).toBe("string");
		expect(report.nextStep.length).toBeGreaterThan(0);
	});

	it("evaluates policy with expectedScannerChecksums and detects checksum mismatch", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
				rules: {
					expectedScannerChecksums: {
						gitleaks: "0000000000000000000000000000000000000000000000000000000000000000",
					},
				},
			}),
		);

		const report = await runSecurityDoctor({ policyPath: policyFile });

		if (report.scanners.gitleaks.found) {
			const mismatchCheck = report.checks.find((c) => c.code === "CHECKSUM_MISMATCH");
			expect(mismatchCheck).toBeDefined();
			expect(mismatchCheck?.status).toBe("fail");
			expect(report.status).toBe("invalid");
		}
	});

	it("reports RULES_MISSING if policy points to a nonexistent semgrepRulesPath", async () => {
		const nonExistentRules = join(tempDir, "does-not-exist.yml");
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["gitleaks", "semgrep"],
				rules: {
					semgrepRulesPath: nonExistentRules,
				},
			}),
		);

		const report = await runSecurityDoctor({ policyPath: policyFile });
		const rulesMissingCheck = report.checks.find((c) => c.code === "RULES_MISSING");
		expect(rulesMissingCheck).toBeDefined();
		expect(rulesMissingCheck?.status).toBe("fail");
		expect(report.status).toBe("invalid");
	});

	it("handles CLI invocation 'security doctor --json'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "doctor", "--json"]);
		expect(handled).toBe(true);
		expect([0, 1, 2]).toContain(process.exitCode);
	});

	it("handles CLI invocation 'security doctor --help'", async () => {
		process.exitCode = undefined;
		const handled = await handleSecurityCommand(["security", "doctor", "--help"]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(0);
	});
});
