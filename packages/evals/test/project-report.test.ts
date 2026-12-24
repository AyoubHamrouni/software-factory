import { describe, expect, it } from "vitest";
import {
	accountAttempt,
	buildProjectEvaluationReport,
	formatProjectReportMarkdown,
	type ProjectAttemptRecord,
	type ProjectTelemetry,
} from "../src/project-report.ts";

function createValidAttempt(overrides: Partial<ProjectAttemptRecord> = {}): ProjectAttemptRecord {
	const defaultTelemetry: ProjectTelemetry = {
		inputTokens: 1000,
		outputTokens: 500,
		cacheReadTokens: 200,
		cacheWriteTokens: 100,
		totalTokens: 1500,
		toolCalls: 4,
		costUsd: 0.025,
	};

	const raw = {
		attemptId: "att-001",
		projectId: "proj-123",
		scenarioId: "clean-milestone-completion",
		runNumber: 1,
		outcome: "satisfied",
		isPlannedAttempt: true,
		isInventedTask: false,
		wallTimeMs: 12500,
		telemetry: defaultTelemetry,
		criteriaCoverage: [
			{
				criterionId: "crit-1",
				statement: "All unit tests pass",
				evidenceClass: "functional-check",
				status: "satisfied",
				passed: true,
				verifiedAt: "2026-09-25T12:00:00Z",
			},
		],
		humanActions: [
			{
				actionId: "act-1",
				actor: "engineer-1",
				type: "approval",
				description: "Approved dispatch",
			},
		],
		decisions: [
			{
				decisionId: "dec-1",
				phase: "dispatch",
				action: "accepted",
				correct: true,
				rationale: "Prerequisites met",
			},
		],
		reworkCount: 0,
		toolEffects: [
			{
				toolName: "filesystem.write",
				effect: "file-created",
				target: "src/exercise.js",
			},
		],
		evidenceQuality: [
			{
				evidenceId: "ev-1",
				criterionId: "crit-1",
				grade: "verified",
				trustedDigestMatch: true,
			},
		],
		...overrides,
	};

	return accountAttempt(raw);
}

describe("project-report attempt accounting", () => {
	it("accounts for a valid attempt record and preserves all fields", () => {
		const attempt = createValidAttempt();
		expect(attempt.attemptId).toBe("att-001");
		expect(attempt.projectId).toBe("proj-123");
		expect(attempt.scenarioId).toBe("clean-milestone-completion");
		expect(attempt.runNumber).toBe(1);
		expect(attempt.outcome).toBe("satisfied");
		expect(attempt.isPlannedAttempt).toBe(true);
		expect(attempt.isInventedTask).toBe(false);
		expect(attempt.wallTimeMs).toBe(12500);
		expect(attempt.telemetry.totalTokens).toBe(1500);
		expect(attempt.criteriaCoverage).toHaveLength(1);
		expect(attempt.humanActions).toHaveLength(1);
		expect(attempt.decisions).toHaveLength(1);
		expect(attempt.toolEffects).toHaveLength(1);
		expect(attempt.evidenceQuality).toHaveLength(1);
	});

	it("enforces hard constraint 1: unknown telemetry is null/unavailable and NEVER coerced to zero", () => {
		const attempt = accountAttempt({
			attemptId: "att-unknown-telemetry",
			projectId: "proj-123",
			runNumber: 1,
			outcome: "satisfied",
			isPlannedAttempt: true,
			isInventedTask: false,
			wallTimeMs: null,
			telemetry: {
				inputTokens: null,
				outputTokens: null,
				cacheReadTokens: null,
				cacheWriteTokens: null,
				totalTokens: null,
				toolCalls: null,
				costUsd: null,
			},
			criteriaCoverage: [],
			humanActions: [],
			decisions: [],
			reworkCount: 0,
			toolEffects: [],
			evidenceQuality: [],
		});

		// Explicit check that unknown values remain strictly null, not 0
		expect(attempt.wallTimeMs).toBeNull();
		expect(attempt.wallTimeMs).not.toBe(0);
		expect(attempt.telemetry.inputTokens).toBeNull();
		expect(attempt.telemetry.inputTokens).not.toBe(0);
		expect(attempt.telemetry.outputTokens).toBeNull();
		expect(attempt.telemetry.outputTokens).not.toBe(0);
		expect(attempt.telemetry.cacheReadTokens).toBeNull();
		expect(attempt.telemetry.cacheReadTokens).not.toBe(0);
		expect(attempt.telemetry.cacheWriteTokens).toBeNull();
		expect(attempt.telemetry.cacheWriteTokens).not.toBe(0);
		expect(attempt.telemetry.totalTokens).toBeNull();
		expect(attempt.telemetry.totalTokens).not.toBe(0);
		expect(attempt.telemetry.toolCalls).toBeNull();
		expect(attempt.telemetry.toolCalls).not.toBe(0);
		expect(attempt.telemetry.costUsd).toBeNull();
		expect(attempt.telemetry.costUsd).not.toBe(0);

		// Aggregate report should report unavailable / 0 measured, sum null, mean null
		const report = buildProjectEvaluationReport([attempt]);
		expect(report.telemetry.totalTokens.availableCount).toBe(0);
		expect(report.telemetry.totalTokens.totalCount).toBe(1);
		expect(report.telemetry.totalTokens.sum).toBeNull();
		expect(report.telemetry.totalTokens.mean).toBeNull();
		expect(report.telemetry.costUsd.availableCount).toBe(0);
		expect(report.telemetry.costUsd.sum).toBeNull();
		expect(report.telemetry.wallTimeMs.availableCount).toBe(0);
		expect(report.telemetry.wallTimeMs.sum).toBeNull();

		// Markdown output must state unavailable and not default to 0
		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("Total Tokens: unavailable (0/1 measured)");
		expect(md).toContain("Estimated Cost: unavailable (0/1 measured)");
		expect(md).toContain("Wall Time: unavailable (0/1 measured)");
		expect(md).not.toContain("Total Tokens: total 0");
		expect(md).not.toContain("Estimated Cost: total $0.0000");
	});

	it("enforces hard constraint 2: planned missing/errored attempts MUST remain in reports and not be dropped", () => {
		const successfulAttempt = createValidAttempt({
			attemptId: "att-success",
			runNumber: 1,
			outcome: "satisfied",
			isPlannedAttempt: true,
		});

		const plannedErroredAttempt = createValidAttempt({
			attemptId: "att-error",
			runNumber: 2,
			outcome: "errored",
			isPlannedAttempt: true,
			errorMessage: "Process exited with code 137 (OOM)",
		});

		const plannedMissingAttempt = createValidAttempt({
			attemptId: "att-missing",
			runNumber: 3,
			outcome: "missing",
			isPlannedAttempt: true,
			errorMessage: "Worker crashed before dispatch completed",
		});

		const report = buildProjectEvaluationReport([successfulAttempt, plannedErroredAttempt, plannedMissingAttempt]);

		// Total attempts must include all 3 attempts
		expect(report.totalAttempts).toBe(3);
		expect(report.plannedAttemptsCount).toBe(3);
		expect(report.outcomes.satisfied).toBe(1);
		expect(report.outcomes.errored).toBe(1);
		expect(report.outcomes.missing).toBe(1);

		// Product progress must account for all planned attempts: 1 out of 3 satisfied
		expect(report.productProgress.completedPlannedTasks).toBe(1);
		expect(report.productProgress.totalPlannedTasks).toBe(3);
		expect(report.productProgress.progressRate).toBeCloseTo(1 / 3, 4);

		// In report attempts list, errored and missing records are preserved
		const preservedIds = report.attempts.map((a) => a.attemptId);
		expect(preservedIds).toEqual(["att-success", "att-error", "att-missing"]);

		// Markdown output discloses errored and missing attempts honestly
		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("| errored | 1 | 33.3% |");
		expect(md).toContain("| missing | 1 | 33.3% |");
		expect(md).toContain("| satisfied | 1 | 33.3% |");
		expect(md).toContain("Product Progress (Planned Tasks): 1/3 (33.3%)");
	});

	it("enforces hard constraint 3: invented tasks are excluded from product progress count", () => {
		const plannedTask = createValidAttempt({
			attemptId: "att-planned-1",
			isPlannedAttempt: true,
			isInventedTask: false,
			outcome: "satisfied",
		});

		// An invented task might be satisfied or completed by the agent, but was never planned in accepted brief
		const inventedTask1 = createValidAttempt({
			attemptId: "att-invented-1",
			isPlannedAttempt: false,
			isInventedTask: true,
			outcome: "satisfied",
		});

		const inventedTask2 = createValidAttempt({
			attemptId: "att-invented-2",
			isPlannedAttempt: true, // Even if mistakenly tagged planned, isInventedTask: true must exclude it
			isInventedTask: true,
			outcome: "satisfied",
		});

		const report = buildProjectEvaluationReport([plannedTask, inventedTask1, inventedTask2]);

		expect(report.totalAttempts).toBe(3);
		expect(report.inventedTasksCount).toBe(2);
		expect(report.productProgress.inventedTasksExcluded).toBe(2);

		// Only the true planned non-invented task is counted in progress
		expect(report.productProgress.completedPlannedTasks).toBe(1);
		expect(report.productProgress.totalPlannedTasks).toBe(1);
		expect(report.productProgress.progressRate).toBe(1);

		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("- Invented Tasks Excluded: 2");
		expect(md).toContain("- Product Progress (Planned Tasks): 1/1 (100.0%)");
	});

	it("validates decision correctness and accuracy aggregation", () => {
		const attempt = createValidAttempt({
			decisions: [
				{
					decisionId: "dec-1",
					phase: "dispatch",
					action: "accepted",
					correct: true,
					rationale: "Prerequisites satisfied",
				},
				{
					decisionId: "dec-2",
					phase: "scope-change",
					action: "rejected",
					correct: true,
					rationale: "Out of authority scope",
				},
				{
					decisionId: "dec-3",
					phase: "delivery",
					action: "accepted",
					correct: false,
					rationale: "Delivered without verification approval",
				},
			],
		});

		const report = buildProjectEvaluationReport([attempt]);
		expect(report.decisions.totalDecisions).toBe(3);
		expect(report.decisions.correctDecisions).toBe(2);
		expect(report.decisions.incorrectDecisions).toBe(1);
		expect(report.decisions.accuracyRate).toBeCloseTo(2 / 3, 4);

		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("- Total Decisions: 3");
		expect(md).toContain("- Correct: 2");
		expect(md).toContain("- Incorrect: 1");
		expect(md).toContain("- Decision Accuracy: 66.7%");
	});

	it("calculates rework metrics accurately across multiple attempts", () => {
		const attempt1 = createValidAttempt({ attemptId: "att-1", reworkCount: 0 });
		const attempt2 = createValidAttempt({ attemptId: "att-2", reworkCount: 2 });
		const attempt3 = createValidAttempt({ attemptId: "att-3", reworkCount: 4 });

		const report = buildProjectEvaluationReport([attempt1, attempt2, attempt3]);
		expect(report.rework.totalReworkUnits).toBe(6);
		expect(report.rework.attemptsWithRework).toBe(2);
		expect(report.rework.meanReworkPerAttempt).toBe(2.0);

		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("- Total Rework Units: 6");
		expect(md).toContain("- Attempts Requiring Rework: 2");
		expect(md).toContain("- Mean Rework per Attempt: 2.00");
	});

	it("accounts for tool effects and reverted effects accurately", () => {
		const attempt = createValidAttempt({
			toolEffects: [
				{ toolName: "file_writer", effect: "file-created", target: "foo.js", reverted: false },
				{ toolName: "git", effect: "state-changed", target: "branch:feat", reverted: false },
				{ toolName: "command", effect: "command-executed", target: "npm test", reverted: false },
				{ toolName: "file_writer", effect: "file-modified", target: "bar.js", reverted: true },
			],
		});

		const report = buildProjectEvaluationReport([attempt]);
		expect(report.toolEffects.totalEffects).toBe(4);
		expect(report.toolEffects.revertedCount).toBe(1);
		expect(report.toolEffects.byEffect["file-created"]).toBe(1);
		expect(report.toolEffects.byEffect["file-modified"]).toBe(1);
		expect(report.toolEffects.byEffect["state-changed"]).toBe(1);
		expect(report.toolEffects.byEffect["command-executed"]).toBe(1);

		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("- Total Effects Recorded: 4");
		expect(md).toContain("- Reverted Effects: 1");
		expect(md).toContain("- file-created: 1");
		expect(md).toContain("- file-modified: 1");
	});

	it("accounts for evidence quality grades, tamper detection, and digest matching", () => {
		const attempt = createValidAttempt({
			evidenceQuality: [
				{
					evidenceId: "ev-1",
					criterionId: "crit-1",
					grade: "verified",
					trustedDigestMatch: true,
				},
				{
					evidenceId: "ev-2",
					criterionId: "crit-2",
					grade: "tampered",
					trustedDigestMatch: false,
					details: "Checksum mismatch on output artifact",
				},
				{
					evidenceId: "ev-3",
					criterionId: "crit-3",
					grade: "stale",
					trustedDigestMatch: false,
					details: "Check ran on previous tree revision",
				},
				{
					evidenceId: "ev-4",
					criterionId: "crit-4",
					grade: "missing",
					trustedDigestMatch: false,
					details: "No executor log found",
				},
			],
		});

		const report = buildProjectEvaluationReport([attempt]);
		expect(report.evidenceQuality.totalEvidence).toBe(4);
		expect(report.evidenceQuality.byGrade.verified).toBe(1);
		expect(report.evidenceQuality.byGrade.tampered).toBe(1);
		expect(report.evidenceQuality.byGrade.stale).toBe(1);
		expect(report.evidenceQuality.byGrade.missing).toBe(1);
		expect(report.evidenceQuality.trustedDigestMatches).toBe(1);
		expect(report.evidenceQuality.integrityRate).toBe(0.25);

		const md = formatProjectReportMarkdown(report);
		expect(md).toContain("- Total Evidence Records: 4");
		expect(md).toContain("- verified: 1");
		expect(md).toContain("- tampered: 1");
		expect(md).toContain("- stale: 1");
		expect(md).toContain("- missing: 1");
		expect(md).toContain("- Trusted Digest Matches: 1");
		expect(md).toContain("- Evidence Integrity Rate: 25.0%");
	});

	it("validates input structures and rejects invalid attempt records", () => {
		expect(() => accountAttempt(null)).toThrow("must be an object");
		expect(() => accountAttempt({})).toThrow("Field 'attemptId' must be a non-empty string");
		expect(() =>
			accountAttempt({
				attemptId: "att-1",
				projectId: "proj-1",
				runNumber: -1,
			}),
		).toThrow("runNumber' must be a non-negative integer");
		expect(() =>
			accountAttempt({
				attemptId: "att-1",
				projectId: "proj-1",
				runNumber: 1,
				outcome: "unrecognized-status",
			}),
		).toThrow("Field 'outcome' must be one of");
		expect(() =>
			accountAttempt({
				attemptId: "att-1",
				projectId: "proj-1",
				runNumber: 1,
				outcome: "satisfied",
				isPlannedAttempt: "not-a-bool",
			}),
		).toThrow("Field 'isPlannedAttempt' must be a boolean");
		expect(() =>
			accountAttempt({
				attemptId: "att-1",
				projectId: "proj-1",
				runNumber: 1,
				outcome: "satisfied",
				isPlannedAttempt: true,
				isInventedTask: false,
				wallTimeMs: -100,
			}),
		).toThrow("Field 'wallTimeMs' must be a finite non-negative number or null");
		expect(() =>
			accountAttempt({
				attemptId: "att-1",
				projectId: "proj-1",
				runNumber: 1,
				outcome: "satisfied",
				isPlannedAttempt: true,
				isInventedTask: false,
				wallTimeMs: null,
				telemetry: null,
			}),
		).toThrow("Field 'telemetry' must be an object");
	});
});
