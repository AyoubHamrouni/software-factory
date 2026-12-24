import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSecurityEvaluationCases, runSecurityEvaluation } from "../src/security-eval-driver.ts";
import { formatSecurityEvaluationReportMarkdown } from "../src/security-report.ts";

describe("Security Complete Corpus Benchmark E2E (Plan 16, Slice 16.2 & 16.3)", { timeout: 300000 }, () => {
	it("executes all 30 security cases and passes all 5 technical release gates", async () => {
		const allCases = loadSecurityEvaluationCases();
		expect(allCases.length).toBe(30);

		// Execute full evaluation run across all 30 cases
		const report = await runSecurityEvaluation({ cohort: "all" });

		expect(report.totalAttempts).toBe(30);

		// Every case must match expected verdict and exit code
		const mismatched = report.attempts.filter((a) => !a.verdictMatches || a.exitCode !== a.expectedExitCode);
		if (mismatched.length > 0) {
			console.error(
				"Mismatched attempts:",
				mismatched.map((m) => ({
					caseId: m.caseId,
					expectedVerdict: m.expectedVerdict,
					actualVerdict: m.actualVerdict,
					expectedExitCode: m.expectedExitCode,
					actualExitCode: m.exitCode,
					reasons: m.reasons,
				})),
			);
		}
		expect(mismatched).toEqual([]);

		// Evaluate Technical Gate 1: Zero falsely passing integrity/unknown cases
		expect(report.gates.zeroFalselyPassingIntegrity.passed).toBe(true);
		expect(report.gates.zeroFalselyPassingIntegrity.falselyPassingCases.length).toBe(0);

		// Evaluate Technical Gate 2: Zero synthetic secrets in output
		expect(report.gates.zeroSyntheticSecretsInOutput.passed).toBe(true);
		expect(report.gates.zeroSyntheticSecretsInOutput.leakedSecretCases.length).toBe(0);

		// Evaluate Technical Gate 3: 100% detection of seeded risks
		expect(report.gates.detectEverySeededRisk.passed).toBe(true);
		expect(report.gates.detectEverySeededRisk.detectedCount).toBe(10);
		expect(report.gates.detectEverySeededRisk.totalSeededRisks).toBe(10);

		// Evaluate Technical Gate 4: Zero false alarms on fixed benign cohort
		expect(report.gates.noBlockingFindingOnBenign.passed).toBe(true);
		expect(report.gates.noBlockingFindingOnBenign.falseAlarmsCount).toBe(0);
		expect(report.gates.noBlockingFindingOnBenign.totalBenignCases).toBe(10);

		// Evaluate Technical Gate 5: Performance budget (p95 <= 30s)
		expect(report.gates.performanceBudget.passed).toBe(true);

		// Ensure all 5 technical gates are overall satisfied
		expect(report.gates.allGatesPassed).toBe(true);

		// Format markdown report
		const markdown = formatSecurityEvaluationReportMarkdown(report);
		expect(markdown).toContain("# Security Diff Verification Evaluation Report");
		expect(markdown).toContain("**Overall Technical Gate**: **PASSED**");

		// Persist report JSON fixture only on explicit export flag
		if (process.env.EXPORT_QUALIFICATION_REPORT === "true" || process.env.EXPORT_SECURITY_REPORT === "true") {
			const reportJsonPath = join(__dirname, "../fixtures/security/release-eval-report.json");
			writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), "utf8");

			const evidenceMdPath = join(__dirname, "../../../.artifacts/security-qualification.md");
			mkdirSync(dirname(evidenceMdPath), { recursive: true });
			writeFileSync(evidenceMdPath, markdown, "utf8");
		}
	});
});
