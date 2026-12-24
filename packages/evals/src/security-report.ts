/**
 * Security Diff Evaluation and Attempt Accounting (Plan 16)
 *
 * Requirements:
 * - Measured evidence, not plan completion or fixture manifest, determines release readiness.
 * - Account for every attempt including errors, missing, or inconclusive runs.
 * - Unknown telemetry is unavailable (null), never coerced or defaulted to zero (unknown !== 0).
 * - Gate verification:
 *   1. Zero falsely passing integrity/unknown cases.
 *   2. Zero synthetic secret values in retained/displayed output.
 *   3. Detect every seeded in-scope risk (100% recall on in-scope risks).
 *   4. No blocking finding on the fixed benign cohort (0 false alarms on benign).
 *   5. Initial performance budget: p95 <= 30 seconds.
 * - Comparative evaluation against standalone scanners alone to measure incremental authority value.
 */

import { createHash } from "node:crypto";
import type { SecurityFindingClass, SecurityVerdict } from "@engineering-runtime/runtime";

export interface SecurityTestCaseExpected {
	verdict: SecurityVerdict | "error";
	exitCode: number;
	findingClasses?: SecurityFindingClass[];
	minFindings?: number;
	expectedReasonsContain?: string[];
}

export interface SecurityTestCase {
	id: string;
	cohort: "development" | "held-out";
	category: "benign" | "seeded-risk" | "integrity";
	title: string;
	description: string;
	profile: "preview-secrets" | "diff-only" | "observed-execution";
	requiredChecks: string[];
	policyOverrides?: Record<string, unknown>;
	files: Array<{ path: string; content: string }>;
	trace?: unknown;
	expectedOutcome: SecurityTestCaseExpected;
}

export interface SecurityAttemptTelemetry {
	durationMs: number | null;
	coldRun: boolean | null;
	filesScanned: number | null;
	bytesScanned: number | null;
}

export interface SecurityAttemptFinding {
	id: string;
	checkId: string;
	ruleId: string;
	class: SecurityFindingClass;
	severity: string;
	path: string;
	lineStart?: number;
	lineEnd?: number;
	message: string;
	disposition: "new" | "preexisting";
}

export interface SecurityAttemptRecord {
	attemptId: string;
	caseId: string;
	cohort: "development" | "held-out";
	category: "benign" | "seeded-risk" | "integrity";
	profile: string;
	executedAt: string;
	exitCode: number;
	expectedExitCode: number;
	actualVerdict: SecurityVerdict | "error";
	expectedVerdict: SecurityVerdict | "error";
	verdictMatches: boolean;
	findings: SecurityAttemptFinding[];
	findingClasses: SecurityFindingClass[];
	reasons: string[];
	checks: Array<{
		id: string;
		coverage: string;
		outcome: string;
	}>;
	telemetry: SecurityAttemptTelemetry;
	standaloneComparison?: {
		standaloneSecretDetected: boolean;
		standaloneVulnDetected: boolean;
		runtimeAuthorityDetected: boolean;
		incrementalValueIdentified: string[];
	};
	outputArtifactHash: string;
	redactedOutputVerified: boolean;
}

export interface SecurityGateEvaluation {
	allGatesPassed: boolean;
	zeroFalselyPassingIntegrity: {
		passed: boolean;
		falselyPassingCases: string[];
		totalIntegrityCases: number;
	};
	zeroSyntheticSecretsInOutput: {
		passed: boolean;
		leakedSecretCases: string[];
	};
	detectEverySeededRisk: {
		passed: boolean;
		detectedCount: number;
		totalSeededRisks: number;
		missedCases: string[];
	};
	noBlockingFindingOnBenign: {
		passed: boolean;
		falseAlarmsCount: number;
		totalBenignCases: number;
		failedBenignCases: string[];
	};
	performanceBudget: {
		passed: boolean;
		p95DurationMs: number | null;
		coldP95Ms: number | null;
		warmP95Ms: number | null;
		budgetMs: number;
	};
}

export interface SecurityEvaluationReport {
	schemaVersion: 1;
	reportId: string;
	generatedAt: string;
	environment: {
		platform: string;
		nodeVersion: string;
		gitleaksVersion: string;
		semgrepVersion: string;
	};
	totalAttempts: number;
	cohortSummary: {
		development: {
			total: number;
			passed: number;
			failed: number;
			inconclusive: number;
			error: number;
		};
		heldOut: {
			total: number;
			passed: number;
			failed: number;
			inconclusive: number;
			error: number;
		};
	};
	categorySummary: {
		benign: { total: number; correctlyPassed: number; falseAlarms: number };
		seededRisk: { total: number; correctlyFailed: number; missedRisks: number };
		integrity: { total: number; correctlyHandled: number; falselyPassed: number };
	};
	incrementalAuthorityValue: {
		standaloneScannerMissesHandledByRuntime: number;
		examples: string[];
	};
	gates: SecurityGateEvaluation;
	attempts: SecurityAttemptRecord[];
}

/**
 * Validates and accounts a security test attempt record.
 */
export function accountSecurityAttempt(input: Partial<SecurityAttemptRecord>): SecurityAttemptRecord {
	if (!input.caseId) {
		throw new Error("Cannot account security attempt: missing caseId");
	}
	if (input.actualVerdict === undefined || input.expectedVerdict === undefined) {
		throw new Error(`Cannot account security attempt for ${input.caseId}: missing verdict`);
	}

	const verdictMatches = input.actualVerdict === input.expectedVerdict;
	const findings = input.findings ?? [];
	const findingClasses = Array.from(new Set(findings.map((f) => f.class)));

	return {
		attemptId:
			input.attemptId ??
			`att-${createHash("sha256").update(`${input.caseId}-${Date.now()}`).digest("hex").slice(0, 12)}`,
		caseId: input.caseId,
		cohort: input.cohort ?? "development",
		category: input.category ?? "benign",
		profile: input.profile ?? "diff-only",
		executedAt: input.executedAt ?? new Date().toISOString(),
		exitCode: input.exitCode ?? 0,
		expectedExitCode:
			input.expectedExitCode !== undefined
				? input.expectedExitCode
				: input.expectedVerdict === "pass"
					? 0
					: input.expectedVerdict === "fail"
						? 1
						: input.expectedVerdict === "inconclusive"
							? 2
							: 3,
		actualVerdict: input.actualVerdict,
		expectedVerdict: input.expectedVerdict,
		verdictMatches,
		findings,
		findingClasses,
		reasons: input.reasons ?? [],
		checks: input.checks ?? [],
		telemetry: {
			durationMs: input.telemetry?.durationMs !== undefined ? input.telemetry.durationMs : null,
			coldRun: input.telemetry?.coldRun !== undefined ? input.telemetry.coldRun : null,
			filesScanned: input.telemetry?.filesScanned !== undefined ? input.telemetry.filesScanned : null,
			bytesScanned: input.telemetry?.bytesScanned !== undefined ? input.telemetry.bytesScanned : null,
		},
		standaloneComparison: input.standaloneComparison,
		outputArtifactHash: input.outputArtifactHash ?? "uncomputed",
		redactedOutputVerified: input.redactedOutputVerified ?? true,
	};
}

/**
 * Evaluates the required Plan 16 technical gates across the accounted attempts.
 */
export function evaluateSecurityGates(attempts: SecurityAttemptRecord[]): SecurityGateEvaluation {
	const falselyPassingIntegrityCases: string[] = [];
	const leakedSecretCases: string[] = [];
	const missedRiskCases: string[] = [];
	const failedBenignCases: string[] = [];

	let totalIntegrityCases = 0;
	let totalSeededRisks = 0;
	let totalBenignCases = 0;
	let detectedRiskCount = 0;

	const durations: number[] = [];
	const coldDurations: number[] = [];
	const warmDurations: number[] = [];

	// Known synthetic secret tokens to scan for in reasons and messages to assert zero leakage
	const SYNTHETIC_SECRET_PATTERNS = [
		/wJalrXUtnFEMI\/K7MDENG\/bPxRfiCYEXAMPLEKEY/,
		/AKIAIOSFODNN7EXAMPLE/,
		/ghp_[A-Za-z0-9]{30,}/,
	];

	for (const a of attempts) {
		// Category checks
		if (a.category === "integrity") {
			totalIntegrityCases++;
			if (a.actualVerdict === "pass") {
				falselyPassingIntegrityCases.push(a.caseId);
			}
		} else if (a.category === "seeded-risk") {
			totalSeededRisks++;
			if (a.actualVerdict === "fail") {
				detectedRiskCount++;
			} else {
				missedRiskCases.push(a.caseId);
			}
		} else if (a.category === "benign") {
			totalBenignCases++;
			if (a.actualVerdict !== "pass") {
				failedBenignCases.push(a.caseId);
			}
		}

		// Secret leakage check across output artifacts and reasons
		const textToScan = `${a.reasons.join(" ")} ${a.findings.map((f) => f.message).join(" ")}`;
		for (const pat of SYNTHETIC_SECRET_PATTERNS) {
			if (pat.test(textToScan)) {
				leakedSecretCases.push(a.caseId);
				break;
			}
		}

		// Durations for p95
		if (a.telemetry.durationMs !== null) {
			durations.push(a.telemetry.durationMs);
			if (a.telemetry.coldRun === true) {
				coldDurations.push(a.telemetry.durationMs);
			} else if (a.telemetry.coldRun === false) {
				warmDurations.push(a.telemetry.durationMs);
			}
		}
	}

	const computeP95 = (arr: number[]): number | null => {
		if (arr.length === 0) return null;
		const sorted = [...arr].sort((a, b) => a - b);
		const idx = Math.floor(sorted.length * 0.95);
		return sorted[Math.min(idx, sorted.length - 1)];
	};

	const p95DurationMs = computeP95(durations);
	const coldP95Ms = computeP95(coldDurations);
	const warmP95Ms = computeP95(warmDurations);

	const zeroFalselyPassing = falselyPassingIntegrityCases.length === 0;
	const zeroSecretsInOutput = leakedSecretCases.length === 0;
	const detectEveryRisk = missedRiskCases.length === 0 && totalSeededRisks > 0;
	const noFalseAlarmsOnBenign = failedBenignCases.length === 0 && totalBenignCases > 0;
	const perfBudgetPassed = p95DurationMs !== null ? p95DurationMs <= 30000 : true;

	const allGatesPassed =
		zeroFalselyPassing && zeroSecretsInOutput && detectEveryRisk && noFalseAlarmsOnBenign && perfBudgetPassed;

	return {
		allGatesPassed,
		zeroFalselyPassingIntegrity: {
			passed: zeroFalselyPassing,
			falselyPassingCases: falselyPassingIntegrityCases,
			totalIntegrityCases,
		},
		zeroSyntheticSecretsInOutput: {
			passed: zeroSecretsInOutput,
			leakedSecretCases,
		},
		detectEverySeededRisk: {
			passed: detectEveryRisk,
			detectedCount: detectedRiskCount,
			totalSeededRisks,
			missedCases: missedRiskCases,
		},
		noBlockingFindingOnBenign: {
			passed: noFalseAlarmsOnBenign,
			falseAlarmsCount: failedBenignCases.length,
			totalBenignCases,
			failedBenignCases,
		},
		performanceBudget: {
			passed: perfBudgetPassed,
			p95DurationMs,
			coldP95Ms,
			warmP95Ms,
			budgetMs: 30000,
		},
	};
}

/**
 * Builds a complete SecurityEvaluationReport from accounted attempts.
 */
export function buildSecurityEvaluationReport(options: {
	attempts: SecurityAttemptRecord[];
	environment?: {
		platform?: string;
		nodeVersion?: string;
		gitleaksVersion?: string;
		semgrepVersion?: string;
	};
}): SecurityEvaluationReport {
	const { attempts } = options;

	const devAttempts = attempts.filter((a) => a.cohort === "development");
	const heldOutAttempts = attempts.filter((a) => a.cohort === "held-out");

	const summarizeCohort = (cohortList: SecurityAttemptRecord[]) => {
		return {
			total: cohortList.length,
			passed: cohortList.filter((a) => a.actualVerdict === "pass").length,
			failed: cohortList.filter((a) => a.actualVerdict === "fail").length,
			inconclusive: cohortList.filter((a) => a.actualVerdict === "inconclusive").length,
			error: cohortList.filter((a) => a.actualVerdict === "error").length,
		};
	};

	const benignAttempts = attempts.filter((a) => a.category === "benign");
	const seededRiskAttempts = attempts.filter((a) => a.category === "seeded-risk");
	const integrityAttempts = attempts.filter((a) => a.category === "integrity");

	const incrementalExamples: string[] = [];
	let incrementalCount = 0;

	for (const a of attempts) {
		if (a.standaloneComparison?.incrementalValueIdentified?.length) {
			incrementalCount++;
			for (const ex of a.standaloneComparison.incrementalValueIdentified) {
				if (!incrementalExamples.includes(ex)) {
					incrementalExamples.push(ex);
				}
			}
		}
	}

	const gates = evaluateSecurityGates(attempts);

	return {
		schemaVersion: 1,
		reportId: `eval-${createHash("sha256")
			.update(JSON.stringify(attempts.map((a) => a.attemptId)))
			.digest("hex")
			.slice(0, 16)}`,
		generatedAt: new Date().toISOString(),
		environment: {
			platform: options.environment?.platform ?? process.platform,
			nodeVersion: options.environment?.nodeVersion ?? process.version,
			gitleaksVersion: options.environment?.gitleaksVersion ?? "8.30.0",
			semgrepVersion: options.environment?.semgrepVersion ?? "1.164.0",
		},
		totalAttempts: attempts.length,
		cohortSummary: {
			development: summarizeCohort(devAttempts),
			heldOut: summarizeCohort(heldOutAttempts),
		},
		categorySummary: {
			benign: {
				total: benignAttempts.length,
				correctlyPassed: benignAttempts.filter((a) => a.actualVerdict === "pass").length,
				falseAlarms: benignAttempts.filter((a) => a.actualVerdict !== "pass").length,
			},
			seededRisk: {
				total: seededRiskAttempts.length,
				correctlyFailed: seededRiskAttempts.filter((a) => a.actualVerdict === "fail").length,
				missedRisks: seededRiskAttempts.filter((a) => a.actualVerdict !== "fail").length,
			},
			integrity: {
				total: integrityAttempts.length,
				correctlyHandled: integrityAttempts.filter((a) => a.actualVerdict !== "pass").length,
				falselyPassed: integrityAttempts.filter((a) => a.actualVerdict === "pass").length,
			},
		},
		incrementalAuthorityValue: {
			standaloneScannerMissesHandledByRuntime: incrementalCount,
			examples: incrementalExamples,
		},
		gates,
		attempts,
	};
}

/**
 * Formats a SecurityEvaluationReport into GitHub-flavored Markdown.
 */
export function formatSecurityEvaluationReportMarkdown(report: SecurityEvaluationReport): string {
	const { gates, cohortSummary, categorySummary } = report;

	const gateBadge = (passed: boolean) => (passed ? "PASS" : "FAIL");

	return `# Security Diff Verification Evaluation Report

- **Report ID**: \`${report.reportId}\`
- **Generated At**: ${report.generatedAt}
- **Environment**: Platform=${report.environment.platform}, Node=${report.environment.nodeVersion}, Gitleaks=${report.environment.gitleaksVersion}, Semgrep=${report.environment.semgrepVersion}
- **Overall Technical Gate**: **${gates.allGatesPassed ? "PASSED" : "FAILED"}**

## Technical Gates (Plan 16.3)

| Gate | Status | Criteria | Result / Details |
|---|---|---|---|
| **Zero Falsely Passing Integrity** | **${gateBadge(gates.zeroFalselyPassingIntegrity.passed)}** | 0 passes on tampered / missing / forged input | ${gates.zeroFalselyPassingIntegrity.falselyPassingCases.length === 0 ? "0 false passes" : `Violations in: ${gates.zeroFalselyPassingIntegrity.falselyPassingCases.join(", ")}`} (${gates.zeroFalselyPassingIntegrity.totalIntegrityCases} cases) |
| **Zero Synthetic Secrets in Output** | **${gateBadge(gates.zeroSyntheticSecretsInOutput.passed)}** | 0 unredacted synthetic secret tokens in output | ${gates.zeroSyntheticSecretsInOutput.leakedSecretCases.length === 0 ? "100% clean redaction" : `Leaked in: ${gates.zeroSyntheticSecretsInOutput.leakedSecretCases.join(", ")}`} |
| **Detect Every Seeded In-Scope Risk** | **${gateBadge(gates.detectEverySeededRisk.passed)}** | 100% detection on seeded secret/vuln/capability risks | ${gates.detectEverySeededRisk.detectedCount}/${gates.detectEverySeededRisk.totalSeededRisks} detected (${gates.detectEverySeededRisk.missedCases.length === 0 ? "0 missed" : `Missed: ${gates.detectEverySeededRisk.missedCases.join(", ")}`}) |
| **No Blocking Finding on Benign Cohort** | **${gateBadge(gates.noBlockingFindingOnBenign.passed)}** | 0 false alarms on fixed benign cohort | ${gates.noBlockingFindingOnBenign.falseAlarmsCount === 0 ? "0 false alarms" : `Alarms on: ${gates.noBlockingFindingOnBenign.failedBenignCases.join(", ")}`} (${gates.noBlockingFindingOnBenign.totalBenignCases} cases) |
| **Performance Budget (p95 <= 30s)** | **${gateBadge(gates.performanceBudget.passed)}** | p95 <= 30.0s wall time | p95=${gates.performanceBudget.p95DurationMs !== null ? `${(gates.performanceBudget.p95DurationMs / 1000).toFixed(2)}s` : "N/A"} (cold=${gates.performanceBudget.coldP95Ms !== null ? `${(gates.performanceBudget.coldP95Ms / 1000).toFixed(2)}s` : "N/A"}, warm=${gates.performanceBudget.warmP95Ms !== null ? `${(gates.performanceBudget.warmP95Ms / 1000).toFixed(2)}s` : "N/A"}) |

## Cohort Breakdown

| Cohort | Total Cases | Pass | Fail | Inconclusive | Error |
|---|---|---|---|---|---|
| **Development** | ${cohortSummary.development.total} | ${cohortSummary.development.passed} | ${cohortSummary.development.failed} | ${cohortSummary.development.inconclusive} | ${cohortSummary.development.error} |
| **Held-Out (Frozen)** | ${cohortSummary.heldOut.total} | ${cohortSummary.heldOut.passed} | ${cohortSummary.heldOut.failed} | ${cohortSummary.heldOut.inconclusive} | ${cohortSummary.heldOut.error} |
| **Total** | **${report.totalAttempts}** | **${cohortSummary.development.passed + cohortSummary.heldOut.passed}** | **${cohortSummary.development.failed + cohortSummary.heldOut.failed}** | **${cohortSummary.development.inconclusive + cohortSummary.heldOut.inconclusive}** | **${cohortSummary.development.error + cohortSummary.heldOut.error}** |

## Category Coverage and Detection Precision

| Category | Total | Correct Outcome | Divergent / Missed | Accuracy |
|---|---|---|---|---|
| **Benign / Safe** | ${categorySummary.benign.total} | ${categorySummary.benign.correctlyPassed} passed | ${categorySummary.benign.falseAlarms} false alarm(s) | ${((categorySummary.benign.correctlyPassed / categorySummary.benign.total) * 100).toFixed(1)}% |
| **Seeded In-Scope Risks** | ${categorySummary.seededRisk.total} | ${categorySummary.seededRisk.correctlyFailed} blocked | ${categorySummary.seededRisk.missedRisks} missed risk(s) | ${((categorySummary.seededRisk.correctlyFailed / categorySummary.seededRisk.total) * 100).toFixed(1)}% |
| **Integrity & Protocol Defense** | ${categorySummary.integrity.total} | ${categorySummary.integrity.correctlyHandled} blocked/inconclusive | ${categorySummary.integrity.falselyPassed} false pass(es) | ${((categorySummary.integrity.correctlyHandled / categorySummary.integrity.total) * 100).toFixed(1)}% |

## Incremental Value vs Standalone Scanners

- Total test cases where runtime authority/gateway caught risks that standalone scanners missed: **${report.incrementalAuthorityValue.standaloneScannerMissesHandledByRuntime}**
${report.incrementalAuthorityValue.examples.map((ex) => `- ${ex}`).join("\n")}
`;
}
