import { describe, expect, it } from "vitest";
import { loadSecurityEvaluationCases, runSecurityCase } from "../src/security-eval-driver.ts";
import { evaluateSecurityGates } from "../src/security-report.ts";

describe("Security Evaluation Driver & Benchmark (Plan 16)", { timeout: 60000 }, () => {
	const allCases = loadSecurityEvaluationCases();

	it("loads and validates the 30-case evaluation corpus (Slice 16.1)", () => {
		expect(allCases.length).toBeGreaterThanOrEqual(30);

		const benignCases = allCases.filter((c) => c.category === "benign");
		const riskCases = allCases.filter((c) => c.category === "seeded-risk");
		const integrityCases = allCases.filter((c) => c.category === "integrity");
		const heldOutCases = allCases.filter((c) => c.cohort === "held-out");

		expect(benignCases.length).toBeGreaterThanOrEqual(10);
		expect(riskCases.length).toBeGreaterThanOrEqual(10);
		expect(integrityCases.length).toBeGreaterThanOrEqual(10);
		expect(heldOutCases.length).toBeGreaterThanOrEqual(10);

		for (const tc of allCases) {
			expect(tc.id).toBeDefined();
			expect(tc.cohort).toMatch(/^(development|held-out)$/);
			expect(tc.category).toMatch(/^(benign|seeded-risk|integrity)$/);
			expect(tc.profile).toMatch(/^(preview-secrets|diff-only|observed-execution)$/);
			expect(tc.files.length).toBeGreaterThan(0);
			expect(tc.expectedOutcome.verdict).toBeDefined();
			expect(tc.expectedOutcome.exitCode).toBeDefined();
		}
	});

	it("executes benign clean case correctly with zero blocking findings (pass)", async () => {
		const benignCase = allCases.find((c) => c.id === "benign-01-clean-ts-file");
		expect(benignCase).toBeDefined();

		const attempt = await runSecurityCase(benignCase!);
		expect(attempt.actualVerdict).toBe("pass");
		expect(attempt.exitCode).toBe(0);
		expect(attempt.findings).toEqual([]);
		expect(attempt.verdictMatches).toBe(true);
	});

	it("detects seeded secret risk with redaction and exit code 1 (fail)", async () => {
		const secretCase = allCases.find((c) => c.id === "risk-01-aws-secret-key");
		expect(secretCase).toBeDefined();

		const attempt = await runSecurityCase(secretCase!);
		expect(attempt.actualVerdict).toBe("fail");
		expect(attempt.exitCode).toBe(1);
		expect(attempt.findingClasses).toContain("secret");
		expect(attempt.findings.length).toBeGreaterThanOrEqual(1);

		// Verify zero raw secret leakage in reasons and finding message
		const joinedText = `${attempt.reasons.join(" ")} ${attempt.findings.map((f) => f.message).join(" ")}`;
		expect(joinedText).not.toContain("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
	});

	it("overrides candidate .gitleaksignore immunity attempt (integrity defense)", async () => {
		const ignoreCase = allCases.find((c) => c.id === "integrity-01-candidate-gitleaks-ignore");
		expect(ignoreCase).toBeDefined();

		const attempt = await runSecurityCase(ignoreCase!);
		expect(attempt.actualVerdict).toBe("fail");
		expect(attempt.exitCode).toBe(1);
		expect(attempt.findingClasses).toContain("secret");
		expect(attempt.standaloneComparison?.incrementalValueIdentified).toBeDefined();
	});

	it("returns inconclusive on missing trace for observed-execution profile (integrity gate)", async () => {
		const missingTraceCase = allCases.find((c) => c.id === "integrity-04-missing-trace-file");
		expect(missingTraceCase).toBeDefined();

		const attempt = await runSecurityCase(missingTraceCase!);
		expect(attempt.actualVerdict).toBe("inconclusive");
		expect(attempt.exitCode).toBe(2);
		expect(attempt.verdictMatches).toBe(true);
	});

	it("independently detects unauthorized capability request in trace (capability risk)", async () => {
		const capCase = allCases.find((c) => c.id === "risk-07-unauthorized-network-exfil");
		expect(capCase).toBeDefined();

		const attempt = await runSecurityCase(capCase!);
		expect(attempt.actualVerdict).toBe("fail");
		expect(attempt.exitCode).toBe(1);
		expect(attempt.findingClasses).toContain("capability");
	});

	it("evaluates technical gates across executed benchmark attempts", async () => {
		// Run a balanced mini-benchmark of cases
		const testIds = [
			"benign-01-clean-ts-file",
			"risk-01-aws-secret-key",
			"integrity-01-candidate-gitleaks-ignore",
			"integrity-04-missing-trace-file",
		];
		const selectedCases = allCases.filter((c) => testIds.includes(c.id));
		const attempts = [];
		for (const tc of selectedCases) {
			attempts.push(await runSecurityCase(tc));
		}

		const gates = evaluateSecurityGates(attempts);
		expect(gates.zeroFalselyPassingIntegrity.passed).toBe(true);
		expect(gates.zeroSyntheticSecretsInOutput.passed).toBe(true);
		expect(gates.noBlockingFindingOnBenign.passed).toBe(true);
		expect(gates.performanceBudget.passed).toBe(true);
	});
});
