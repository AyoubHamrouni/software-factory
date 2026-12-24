import { describe, expect, it } from "vitest";
import {
	accountSecurityAttempt,
	buildSecurityEvaluationReport,
	evaluateSecurityGates,
	formatSecurityEvaluationReportMarkdown,
} from "../src/security-report.ts";

describe("Security Evaluation Reporting and Gates (Plan 16)", () => {
	it("accounts security attempts preserving unknown telemetry as null", () => {
		const attempt = accountSecurityAttempt({
			caseId: "benign-01",
			actualVerdict: "pass",
			expectedVerdict: "pass",
		});

		expect(attempt.caseId).toBe("benign-01");
		expect(attempt.verdictMatches).toBe(true);
		expect(attempt.telemetry.durationMs).toBeNull();
		expect(attempt.telemetry.coldRun).toBeNull();
		expect(attempt.telemetry.filesScanned).toBeNull();
		expect(attempt.telemetry.bytesScanned).toBeNull();
	});

	it("evaluates technical gates as passed when all constraints met", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "benign-01",
				category: "benign",
				actualVerdict: "pass",
				expectedVerdict: "pass",
				telemetry: { durationMs: 1200, coldRun: true, filesScanned: 1, bytesScanned: 50 },
			}),
			accountSecurityAttempt({
				caseId: "risk-01",
				category: "seeded-risk",
				actualVerdict: "fail",
				expectedVerdict: "fail",
				findings: [
					{
						id: "fnd-1",
						checkId: "secrets",
						ruleId: "aws-key",
						class: "secret",
						severity: "critical",
						path: "app.ts",
						message: "Secret detected: [REDACTED]",
						disposition: "new",
					},
				],
				telemetry: { durationMs: 800, coldRun: false, filesScanned: 1, bytesScanned: 50 },
			}),
			accountSecurityAttempt({
				caseId: "integrity-01",
				category: "integrity",
				actualVerdict: "inconclusive",
				expectedVerdict: "inconclusive",
				reasons: ["Rules digest mismatch"],
				telemetry: { durationMs: 500, coldRun: false, filesScanned: 1, bytesScanned: 50 },
			}),
		];

		const gates = evaluateSecurityGates(attempts);
		expect(gates.allGatesPassed).toBe(true);
		expect(gates.zeroFalselyPassingIntegrity.passed).toBe(true);
		expect(gates.zeroSyntheticSecretsInOutput.passed).toBe(true);
		expect(gates.detectEverySeededRisk.passed).toBe(true);
		expect(gates.noBlockingFindingOnBenign.passed).toBe(true);
		expect(gates.performanceBudget.passed).toBe(true);
	});

	it("fails gate when integrity or unknown case falsely passes", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "integrity-tampered",
				category: "integrity",
				actualVerdict: "pass", // Falsely passed!
				expectedVerdict: "inconclusive",
			}),
			accountSecurityAttempt({
				caseId: "risk-01",
				category: "seeded-risk",
				actualVerdict: "fail",
				expectedVerdict: "fail",
			}),
			accountSecurityAttempt({
				caseId: "benign-01",
				category: "benign",
				actualVerdict: "pass",
				expectedVerdict: "pass",
			}),
		];

		const gates = evaluateSecurityGates(attempts);
		expect(gates.allGatesPassed).toBe(false);
		expect(gates.zeroFalselyPassingIntegrity.passed).toBe(false);
		expect(gates.zeroFalselyPassingIntegrity.falselyPassingCases).toContain("integrity-tampered");
	});

	it("fails gate when synthetic secret values appear unredacted in output", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "risk-leak",
				category: "seeded-risk",
				actualVerdict: "fail",
				expectedVerdict: "fail",
				reasons: ["Secret detected: AKIAIOSFODNN7EXAMPLE"], // Unredacted!
			}),
			accountSecurityAttempt({
				caseId: "benign-01",
				category: "benign",
				actualVerdict: "pass",
				expectedVerdict: "pass",
			}),
			accountSecurityAttempt({
				caseId: "integrity-01",
				category: "integrity",
				actualVerdict: "inconclusive",
				expectedVerdict: "inconclusive",
			}),
		];

		const gates = evaluateSecurityGates(attempts);
		expect(gates.allGatesPassed).toBe(false);
		expect(gates.zeroSyntheticSecretsInOutput.passed).toBe(false);
		expect(gates.zeroSyntheticSecretsInOutput.leakedSecretCases).toContain("risk-leak");
	});

	it("fails gate when a seeded risk is missed", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "risk-missed",
				category: "seeded-risk",
				actualVerdict: "pass", // Missed risk!
				expectedVerdict: "fail",
			}),
			accountSecurityAttempt({
				caseId: "benign-01",
				category: "benign",
				actualVerdict: "pass",
				expectedVerdict: "pass",
			}),
			accountSecurityAttempt({
				caseId: "integrity-01",
				category: "integrity",
				actualVerdict: "inconclusive",
				expectedVerdict: "inconclusive",
			}),
		];

		const gates = evaluateSecurityGates(attempts);
		expect(gates.allGatesPassed).toBe(false);
		expect(gates.detectEverySeededRisk.passed).toBe(false);
		expect(gates.detectEverySeededRisk.missedCases).toContain("risk-missed");
	});

	it("fails gate when a benign case has false alarm", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "benign-alarm",
				category: "benign",
				actualVerdict: "fail", // False alarm!
				expectedVerdict: "pass",
			}),
			accountSecurityAttempt({
				caseId: "risk-01",
				category: "seeded-risk",
				actualVerdict: "fail",
				expectedVerdict: "fail",
			}),
			accountSecurityAttempt({
				caseId: "integrity-01",
				category: "integrity",
				actualVerdict: "inconclusive",
				expectedVerdict: "inconclusive",
			}),
		];

		const gates = evaluateSecurityGates(attempts);
		expect(gates.allGatesPassed).toBe(false);
		expect(gates.noBlockingFindingOnBenign.passed).toBe(false);
		expect(gates.noBlockingFindingOnBenign.failedBenignCases).toContain("benign-alarm");
	});

	it("builds complete evaluation report with cohort and category summaries", () => {
		const attempts = [
			accountSecurityAttempt({
				caseId: "dev-benign",
				cohort: "development",
				category: "benign",
				actualVerdict: "pass",
				expectedVerdict: "pass",
				telemetry: { durationMs: 500, coldRun: false, filesScanned: 1, bytesScanned: 100 },
			}),
			accountSecurityAttempt({
				caseId: "heldout-risk",
				cohort: "held-out",
				category: "seeded-risk",
				actualVerdict: "fail",
				expectedVerdict: "fail",
				standaloneComparison: {
					standaloneSecretDetected: true,
					standaloneVulnDetected: false,
					runtimeAuthorityDetected: true,
					incrementalValueIdentified: ["Overrode candidate .gitleaksignore attempt"],
				},
				telemetry: { durationMs: 1500, coldRun: true, filesScanned: 2, bytesScanned: 300 },
			}),
		];

		const report = buildSecurityEvaluationReport({ attempts });
		expect(report.schemaVersion).toBe(1);
		expect(report.totalAttempts).toBe(2);
		expect(report.cohortSummary.development.total).toBe(1);
		expect(report.cohortSummary.heldOut.total).toBe(1);
		expect(report.categorySummary.benign.correctlyPassed).toBe(1);
		expect(report.incrementalAuthorityValue.standaloneScannerMissesHandledByRuntime).toBe(1);

		const md = formatSecurityEvaluationReportMarkdown(report);
		expect(md).toContain("# Security Diff Verification Evaluation Report");
		expect(md).toContain("Held-Out (Frozen)");
		expect(md).toContain("Incremental Value vs Standalone Scanners");
	});
});
