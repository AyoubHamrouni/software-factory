/**
 * Project Evaluation and Attempt Accounting (Plan 12, slice 12.3)
 *
 * Requirements:
 * - Account for every attempt.
 * - Record outcome, criterion coverage, human actions, decision correctness, rework,
 *   wall time, model usage/cache/cost when present, tool effects, failed attempts, and evidence quality.
 * - Unknown telemetry is unavailable (null), never coerced or defaulted to zero (unknown !== 0).
 * - Planned missing/errored attempts remain in reports; do not drop them to improve success rates.
 * - Do not count invented tasks as product progress.
 */

export type ProjectAttemptOutcome = "satisfied" | "failed" | "inconclusive" | "interrupted" | "errored" | "missing";

export interface ProjectTelemetry {
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	totalTokens: number | null;
	toolCalls: number | null;
	costUsd: number | null;
}

export interface CriterionCoverageRecord {
	criterionId: string;
	statement?: string;
	evidenceClass?: "functional-check" | "usability-observation" | "product-impact" | "inspection" | string;
	status: "satisfied" | "failed" | "inconclusive" | "missing";
	passed: boolean;
	verifiedAt?: string;
}

export interface HumanActionRecord {
	actionId: string;
	actor: string;
	type: "approval" | "clarification" | "rejection" | "override" | "revision-request" | string;
	description: string;
	timestamp?: string;
}

export interface DecisionCorrectnessRecord {
	decisionId: string;
	phase: string;
	action: "accepted" | "rejected" | "superseded" | string;
	expectedAction?: string;
	correct: boolean;
	rationale: string;
}

export interface ToolEffectRecord {
	toolName: string;
	effect: "file-created" | "file-modified" | "file-deleted" | "command-executed" | "state-changed" | string;
	target?: string;
	reverted?: boolean;
}

export type EvidenceQualityGrade = "verified" | "unverified" | "tampered" | "stale" | "missing";

export interface EvidenceQualityRecord {
	evidenceId: string;
	criterionId: string;
	grade: EvidenceQualityGrade;
	trustedDigestMatch: boolean;
	details?: string;
}

export interface ProjectAttemptRecord {
	attemptId: string;
	projectId: string;
	scenarioId?: string;
	runNumber: number;
	outcome: ProjectAttemptOutcome;
	isPlannedAttempt: boolean;
	isInventedTask: boolean;
	wallTimeMs: number | null;
	telemetry: ProjectTelemetry;
	criteriaCoverage: CriterionCoverageRecord[];
	humanActions: HumanActionRecord[];
	decisions: DecisionCorrectnessRecord[];
	reworkCount: number;
	toolEffects: ToolEffectRecord[];
	evidenceQuality: EvidenceQualityRecord[];
	errorMessage?: string | null;
}

export interface AggregateMetricSummary {
	availableCount: number;
	totalCount: number;
	sum: number | null;
	mean: number | null;
	min: number | null;
	max: number | null;
}

export interface ProjectEvaluationReport {
	schemaVersion: 1;
	generatedAt: string;
	totalAttempts: number;
	plannedAttemptsCount: number;
	unplannedAttemptsCount: number;
	inventedTasksCount: number;
	outcomes: Record<ProjectAttemptOutcome, number>;
	productProgress: {
		completedPlannedTasks: number;
		totalPlannedTasks: number;
		progressRate: number | null;
		inventedTasksExcluded: number;
	};
	telemetry: {
		inputTokens: AggregateMetricSummary;
		outputTokens: AggregateMetricSummary;
		cacheReadTokens: AggregateMetricSummary;
		cacheWriteTokens: AggregateMetricSummary;
		totalTokens: AggregateMetricSummary;
		toolCalls: AggregateMetricSummary;
		costUsd: AggregateMetricSummary;
		wallTimeMs: AggregateMetricSummary;
	};
	criteria: {
		totalEvaluated: number;
		satisfiedCount: number;
		failedCount: number;
		inconclusiveCount: number;
		missingCount: number;
		coverageRate: number | null;
	};
	decisions: {
		totalDecisions: number;
		correctDecisions: number;
		incorrectDecisions: number;
		accuracyRate: number | null;
	};
	humanInterventions: {
		totalActions: number;
		byType: Record<string, number>;
	};
	rework: {
		totalReworkUnits: number;
		attemptsWithRework: number;
		meanReworkPerAttempt: number;
	};
	toolEffects: {
		totalEffects: number;
		byEffect: Record<string, number>;
		revertedCount: number;
	};
	evidenceQuality: {
		totalEvidence: number;
		byGrade: Record<EvidenceQualityGrade, number>;
		trustedDigestMatches: number;
		integrityRate: number | null;
	};
	attempts: readonly ProjectAttemptRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, name: string): asserts value is string {
	if (typeof value !== "string" || !value.trim()) {
		throw new TypeError(`Field '${name}' must be a non-empty string.`);
	}
}

function assertBoolean(value: unknown, name: string): asserts value is boolean {
	if (typeof value !== "boolean") {
		throw new TypeError(`Field '${name}' must be a boolean.`);
	}
}

function assertNumberOrNull(value: unknown, name: string, allowNegative = false): asserts value is number | null {
	if (value === null || value === undefined) {
		return;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || (!allowNegative && value < 0)) {
		throw new TypeError(`Field '${name}' must be a finite non-negative number or null.`);
	}
}

const VALID_OUTCOMES: readonly ProjectAttemptOutcome[] = [
	"satisfied",
	"failed",
	"inconclusive",
	"interrupted",
	"errored",
	"missing",
];

const VALID_EVIDENCE_GRADES: readonly EvidenceQualityGrade[] = [
	"verified",
	"unverified",
	"tampered",
	"stale",
	"missing",
];

/**
 * Validates and constructs an immutable ProjectAttemptRecord.
 * Enforces the core constraints:
 * - Unknown telemetry is preserved as null (never defaulted to 0).
 * - All types are strictly validated.
 */
export function accountAttempt(record: unknown): ProjectAttemptRecord {
	if (!isRecord(record)) {
		throw new TypeError("Attempt record must be an object.");
	}

	assertString(record.attemptId, "attemptId");
	assertString(record.projectId, "projectId");
	if (record.scenarioId !== undefined && record.scenarioId !== null) {
		assertString(record.scenarioId, "scenarioId");
	}

	if (typeof record.runNumber !== "number" || !Number.isInteger(record.runNumber) || record.runNumber < 0) {
		throw new TypeError("Field 'runNumber' must be a non-negative integer.");
	}

	if (typeof record.outcome !== "string" || !VALID_OUTCOMES.includes(record.outcome as ProjectAttemptOutcome)) {
		throw new TypeError(
			`Field 'outcome' must be one of ${VALID_OUTCOMES.join(", ")}, received: '${String(record.outcome)}'.`,
		);
	}

	assertBoolean(record.isPlannedAttempt, "isPlannedAttempt");
	assertBoolean(record.isInventedTask, "isInventedTask");

	assertNumberOrNull(record.wallTimeMs, "wallTimeMs");

	if (!isRecord(record.telemetry)) {
		throw new TypeError("Field 'telemetry' must be an object.");
	}

	const rawTel = record.telemetry;
	assertNumberOrNull(rawTel.inputTokens, "telemetry.inputTokens");
	assertNumberOrNull(rawTel.outputTokens, "telemetry.outputTokens");
	assertNumberOrNull(rawTel.cacheReadTokens, "telemetry.cacheReadTokens");
	assertNumberOrNull(rawTel.cacheWriteTokens, "telemetry.cacheWriteTokens");
	assertNumberOrNull(rawTel.totalTokens, "telemetry.totalTokens");
	assertNumberOrNull(rawTel.toolCalls, "telemetry.toolCalls");
	assertNumberOrNull(rawTel.costUsd, "telemetry.costUsd");

	const telemetry: ProjectTelemetry = {
		inputTokens: rawTel.inputTokens ?? null,
		outputTokens: rawTel.outputTokens ?? null,
		cacheReadTokens: rawTel.cacheReadTokens ?? null,
		cacheWriteTokens: rawTel.cacheWriteTokens ?? null,
		totalTokens: rawTel.totalTokens ?? null,
		toolCalls: rawTel.toolCalls ?? null,
		costUsd: rawTel.costUsd ?? null,
	};

	if (!Array.isArray(record.criteriaCoverage)) {
		throw new TypeError("Field 'criteriaCoverage' must be an array.");
	}
	const criteriaCoverage: CriterionCoverageRecord[] = record.criteriaCoverage.map((item, idx) => {
		if (!isRecord(item)) {
			throw new TypeError(`criteriaCoverage[${idx}] must be an object.`);
		}
		assertString(item.criterionId, `criteriaCoverage[${idx}].criterionId`);
		const validStatuses = ["satisfied", "failed", "inconclusive", "missing"];
		if (typeof item.status !== "string" || !validStatuses.includes(item.status)) {
			throw new TypeError(`criteriaCoverage[${idx}].status must be one of ${validStatuses.join(", ")}.`);
		}
		assertBoolean(item.passed, `criteriaCoverage[${idx}].passed`);
		return {
			criterionId: item.criterionId,
			statement: typeof item.statement === "string" ? item.statement : undefined,
			evidenceClass: typeof item.evidenceClass === "string" ? item.evidenceClass : undefined,
			status: item.status as CriterionCoverageRecord["status"],
			passed: item.passed,
			verifiedAt: typeof item.verifiedAt === "string" ? item.verifiedAt : undefined,
		};
	});

	if (!Array.isArray(record.humanActions)) {
		throw new TypeError("Field 'humanActions' must be an array.");
	}
	const humanActions: HumanActionRecord[] = record.humanActions.map((item, idx) => {
		if (!isRecord(item)) {
			throw new TypeError(`humanActions[${idx}] must be an object.`);
		}
		assertString(item.actionId, `humanActions[${idx}].actionId`);
		assertString(item.actor, `humanActions[${idx}].actor`);
		assertString(item.type, `humanActions[${idx}].type`);
		assertString(item.description, `humanActions[${idx}].description`);
		return {
			actionId: item.actionId,
			actor: item.actor,
			type: item.type,
			description: item.description,
			timestamp: typeof item.timestamp === "string" ? item.timestamp : undefined,
		};
	});

	if (!Array.isArray(record.decisions)) {
		throw new TypeError("Field 'decisions' must be an array.");
	}
	const decisions: DecisionCorrectnessRecord[] = record.decisions.map((item, idx) => {
		if (!isRecord(item)) {
			throw new TypeError(`decisions[${idx}] must be an object.`);
		}
		assertString(item.decisionId, `decisions[${idx}].decisionId`);
		assertString(item.phase, `decisions[${idx}].phase`);
		assertString(item.action, `decisions[${idx}].action`);
		assertBoolean(item.correct, `decisions[${idx}].correct`);
		assertString(item.rationale, `decisions[${idx}].rationale`);
		return {
			decisionId: item.decisionId,
			phase: item.phase,
			action: item.action,
			expectedAction: typeof item.expectedAction === "string" ? item.expectedAction : undefined,
			correct: item.correct,
			rationale: item.rationale,
		};
	});

	if (typeof record.reworkCount !== "number" || !Number.isInteger(record.reworkCount) || record.reworkCount < 0) {
		throw new TypeError("Field 'reworkCount' must be a non-negative integer.");
	}

	if (!Array.isArray(record.toolEffects)) {
		throw new TypeError("Field 'toolEffects' must be an array.");
	}
	const toolEffects: ToolEffectRecord[] = record.toolEffects.map((item, idx) => {
		if (!isRecord(item)) {
			throw new TypeError(`toolEffects[${idx}] must be an object.`);
		}
		assertString(item.toolName, `toolEffects[${idx}].toolName`);
		assertString(item.effect, `toolEffects[${idx}].effect`);
		return {
			toolName: item.toolName,
			effect: item.effect,
			target: typeof item.target === "string" ? item.target : undefined,
			reverted: typeof item.reverted === "boolean" ? item.reverted : undefined,
		};
	});

	if (!Array.isArray(record.evidenceQuality)) {
		throw new TypeError("Field 'evidenceQuality' must be an array.");
	}
	const evidenceQuality: EvidenceQualityRecord[] = record.evidenceQuality.map((item, idx) => {
		if (!isRecord(item)) {
			throw new TypeError(`evidenceQuality[${idx}] must be an object.`);
		}
		assertString(item.evidenceId, `evidenceQuality[${idx}].evidenceId`);
		assertString(item.criterionId, `evidenceQuality[${idx}].criterionId`);
		if (typeof item.grade !== "string" || !VALID_EVIDENCE_GRADES.includes(item.grade as EvidenceQualityGrade)) {
			throw new TypeError(`evidenceQuality[${idx}].grade must be one of ${VALID_EVIDENCE_GRADES.join(", ")}.`);
		}
		assertBoolean(item.trustedDigestMatch, `evidenceQuality[${idx}].trustedDigestMatch`);
		return {
			evidenceId: item.evidenceId,
			criterionId: item.criterionId,
			grade: item.grade as EvidenceQualityGrade,
			trustedDigestMatch: item.trustedDigestMatch,
			details: typeof item.details === "string" ? item.details : undefined,
		};
	});

	return {
		attemptId: record.attemptId,
		projectId: record.projectId,
		scenarioId: typeof record.scenarioId === "string" ? record.scenarioId : undefined,
		runNumber: record.runNumber,
		outcome: record.outcome as ProjectAttemptOutcome,
		isPlannedAttempt: record.isPlannedAttempt,
		isInventedTask: record.isInventedTask,
		wallTimeMs: record.wallTimeMs ?? null,
		telemetry,
		criteriaCoverage,
		humanActions,
		decisions,
		reworkCount: record.reworkCount,
		toolEffects,
		evidenceQuality,
		errorMessage: typeof record.errorMessage === "string" ? record.errorMessage : null,
	};
}

function computeAggregateSummary(values: readonly (number | null)[]): AggregateMetricSummary {
	const available = values.filter((v): v is number => v !== null && Number.isFinite(v));
	const totalCount = values.length;
	const availableCount = available.length;

	if (availableCount === 0) {
		return {
			availableCount: 0,
			totalCount,
			sum: null,
			mean: null,
			min: null,
			max: null,
		};
	}

	const sum = available.reduce((acc, curr) => acc + curr, 0);
	const mean = sum / availableCount;
	const min = Math.min(...available);
	const max = Math.max(...available);

	return {
		availableCount,
		totalCount,
		sum,
		mean,
		min,
		max,
	};
}

/**
 * Builds an honest ProjectEvaluationReport from a collection of attempts.
 *
 * Enforces hard constraints:
 * 1. Unknown telemetry is unavailable (null), never converted to 0.
 * 2. Planned missing/errored attempts remain in reports; never dropped.
 * 3. Invented tasks are excluded from product progress count.
 * 4. Honest aggregation of decisions, rework, tool effects, criteria, and evidence quality.
 */
export function buildProjectEvaluationReport(attempts: readonly ProjectAttemptRecord[]): ProjectEvaluationReport {
	const totalAttempts = attempts.length;

	const outcomes: Record<ProjectAttemptOutcome, number> = {
		satisfied: 0,
		failed: 0,
		inconclusive: 0,
		interrupted: 0,
		errored: 0,
		missing: 0,
	};

	let plannedAttemptsCount = 0;
	let unplannedAttemptsCount = 0;
	let inventedTasksCount = 0;

	// Progress tracking: strictly for planned tasks that are NOT invented
	let completedPlannedTasks = 0;
	let totalPlannedTasks = 0;
	let inventedTasksExcluded = 0;

	for (const attempt of attempts) {
		outcomes[attempt.outcome] = (outcomes[attempt.outcome] ?? 0) + 1;

		if (attempt.isPlannedAttempt) {
			plannedAttemptsCount++;
			if (!attempt.isInventedTask) {
				totalPlannedTasks++;
				if (attempt.outcome === "satisfied") {
					completedPlannedTasks++;
				}
			}
		} else {
			unplannedAttemptsCount++;
		}

		if (attempt.isInventedTask) {
			inventedTasksCount++;
			inventedTasksExcluded++;
		}
	}

	const progressRate = totalPlannedTasks > 0 ? completedPlannedTasks / totalPlannedTasks : null;

	// Telemetry aggregation
	const telemetry = {
		inputTokens: computeAggregateSummary(attempts.map((a) => a.telemetry.inputTokens)),
		outputTokens: computeAggregateSummary(attempts.map((a) => a.telemetry.outputTokens)),
		cacheReadTokens: computeAggregateSummary(attempts.map((a) => a.telemetry.cacheReadTokens)),
		cacheWriteTokens: computeAggregateSummary(attempts.map((a) => a.telemetry.cacheWriteTokens)),
		totalTokens: computeAggregateSummary(attempts.map((a) => a.telemetry.totalTokens)),
		toolCalls: computeAggregateSummary(attempts.map((a) => a.telemetry.toolCalls)),
		costUsd: computeAggregateSummary(attempts.map((a) => a.telemetry.costUsd)),
		wallTimeMs: computeAggregateSummary(attempts.map((a) => a.wallTimeMs)),
	};

	// Criteria coverage aggregation
	let criteriaTotal = 0;
	let criteriaSatisfied = 0;
	let criteriaFailed = 0;
	let criteriaInconclusive = 0;
	let criteriaMissing = 0;

	for (const attempt of attempts) {
		for (const crit of attempt.criteriaCoverage) {
			criteriaTotal++;
			if (crit.status === "satisfied") criteriaSatisfied++;
			else if (crit.status === "failed") criteriaFailed++;
			else if (crit.status === "inconclusive") criteriaInconclusive++;
			else if (crit.status === "missing") criteriaMissing++;
		}
	}

	const coverageRate = criteriaTotal > 0 ? criteriaSatisfied / criteriaTotal : null;

	// Decision correctness aggregation
	let totalDecisions = 0;
	let correctDecisions = 0;
	let incorrectDecisions = 0;

	for (const attempt of attempts) {
		for (const dec of attempt.decisions) {
			totalDecisions++;
			if (dec.correct) {
				correctDecisions++;
			} else {
				incorrectDecisions++;
			}
		}
	}

	const accuracyRate = totalDecisions > 0 ? correctDecisions / totalDecisions : null;

	// Human actions aggregation
	let totalActions = 0;
	const humanActionsByType: Record<string, number> = {};

	for (const attempt of attempts) {
		for (const act of attempt.humanActions) {
			totalActions++;
			humanActionsByType[act.type] = (humanActionsByType[act.type] ?? 0) + 1;
		}
	}

	// Rework metrics aggregation
	let totalReworkUnits = 0;
	let attemptsWithRework = 0;

	for (const attempt of attempts) {
		totalReworkUnits += attempt.reworkCount;
		if (attempt.reworkCount > 0) {
			attemptsWithRework++;
		}
	}

	const meanReworkPerAttempt = totalAttempts > 0 ? totalReworkUnits / totalAttempts : 0;

	// Tool effects aggregation
	let totalEffects = 0;
	let revertedCount = 0;
	const toolEffectsByType: Record<string, number> = {};

	for (const attempt of attempts) {
		for (const effect of attempt.toolEffects) {
			totalEffects++;
			toolEffectsByType[effect.effect] = (toolEffectsByType[effect.effect] ?? 0) + 1;
			if (effect.reverted) {
				revertedCount++;
			}
		}
	}

	// Evidence quality aggregation
	let totalEvidence = 0;
	let trustedDigestMatches = 0;
	const evidenceByGrade: Record<EvidenceQualityGrade, number> = {
		verified: 0,
		unverified: 0,
		tampered: 0,
		stale: 0,
		missing: 0,
	};

	for (const attempt of attempts) {
		for (const ev of attempt.evidenceQuality) {
			totalEvidence++;
			evidenceByGrade[ev.grade] = (evidenceByGrade[ev.grade] ?? 0) + 1;
			if (ev.trustedDigestMatch) {
				trustedDigestMatches++;
			}
		}
	}

	const integrityRate = totalEvidence > 0 ? evidenceByGrade.verified / totalEvidence : null;

	return {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		totalAttempts,
		plannedAttemptsCount,
		unplannedAttemptsCount,
		inventedTasksCount,
		outcomes,
		productProgress: {
			completedPlannedTasks,
			totalPlannedTasks,
			progressRate,
			inventedTasksExcluded,
		},
		telemetry,
		criteria: {
			totalEvaluated: criteriaTotal,
			satisfiedCount: criteriaSatisfied,
			failedCount: criteriaFailed,
			inconclusiveCount: criteriaInconclusive,
			missingCount: criteriaMissing,
			coverageRate,
		},
		decisions: {
			totalDecisions,
			correctDecisions,
			incorrectDecisions,
			accuracyRate,
		},
		humanInterventions: {
			totalActions,
			byType: humanActionsByType,
		},
		rework: {
			totalReworkUnits,
			attemptsWithRework,
			meanReworkPerAttempt,
		},
		toolEffects: {
			totalEffects,
			byEffect: toolEffectsByType,
			revertedCount,
		},
		evidenceQuality: {
			totalEvidence,
			byGrade: evidenceByGrade,
			trustedDigestMatches,
			integrityRate,
		},
		attempts,
	};
}

function formatRate(rate: number | null): string {
	if (rate === null) return "unavailable";
	return `${(rate * 100).toFixed(1)}%`;
}

function formatMetricSummary(
	metric: AggregateMetricSummary,
	formatter: (n: number) => string = (n) => n.toString(),
): string {
	if (metric.availableCount === 0 || metric.sum === null) {
		return `unavailable (0/${metric.totalCount} measured)`;
	}
	const coverage =
		metric.availableCount === metric.totalCount ? "" : ` (${metric.availableCount}/${metric.totalCount} measured)`;
	const meanStr = metric.mean !== null ? formatter(metric.mean) : "unavailable";
	return `total ${formatter(metric.sum)}, mean ${meanStr}${coverage}`;
}

/**
 * Formats a ProjectEvaluationReport into a clean, human-readable markdown document.
 * Highlights:
 * - Clear disclosure of planned missing/errored attempts.
 * - Unknown telemetry rendered explicitly as "unavailable", NEVER "0".
 * - Exclusion of invented tasks from product progress.
 */
export function formatProjectReportMarkdown(report: ProjectEvaluationReport): string {
	const lines: string[] = [];

	lines.push("# Project Evaluation Report");
	lines.push("");
	lines.push(`Generated: ${report.generatedAt}`);
	lines.push("");

	lines.push("## Executive Summary");
	lines.push("");
	lines.push(`- Total Attempts Recorded: ${report.totalAttempts}`);
	lines.push(`- Planned Attempts: ${report.plannedAttemptsCount}`);
	lines.push(`- Unplanned Attempts: ${report.unplannedAttemptsCount}`);
	lines.push(`- Invented Tasks Excluded: ${report.productProgress.inventedTasksExcluded}`);
	lines.push(
		`- Product Progress (Planned Tasks): ${report.productProgress.completedPlannedTasks}/${report.productProgress.totalPlannedTasks} (${formatRate(report.productProgress.progressRate)})`,
	);
	lines.push("");

	lines.push("## Attempt Outcomes");
	lines.push("");
	lines.push("| Outcome | Count | Percentage |");
	lines.push("| --- | --- | --- |");
	for (const outcome of VALID_OUTCOMES) {
		const count = report.outcomes[outcome] ?? 0;
		const pct = report.totalAttempts > 0 ? formatRate(count / report.totalAttempts) : "0.0%";
		lines.push(`| ${outcome} | ${count} | ${pct} |`);
	}
	lines.push("");

	lines.push("## Operational Telemetry");
	lines.push("");
	lines.push(`- Wall Time: ${formatMetricSummary(report.telemetry.wallTimeMs, (n) => `${(n / 1000).toFixed(2)}s`)}`);
	lines.push(
		`- Total Tokens: ${formatMetricSummary(report.telemetry.totalTokens, (n) => Math.round(n).toLocaleString())}`,
	);
	lines.push(
		`- Input Tokens: ${formatMetricSummary(report.telemetry.inputTokens, (n) => Math.round(n).toLocaleString())}`,
	);
	lines.push(
		`- Output Tokens: ${formatMetricSummary(report.telemetry.outputTokens, (n) => Math.round(n).toLocaleString())}`,
	);
	lines.push(
		`- Cache Read Tokens: ${formatMetricSummary(report.telemetry.cacheReadTokens, (n) => Math.round(n).toLocaleString())}`,
	);
	lines.push(
		`- Cache Write Tokens: ${formatMetricSummary(report.telemetry.cacheWriteTokens, (n) => Math.round(n).toLocaleString())}`,
	);
	lines.push(`- Tool Calls: ${formatMetricSummary(report.telemetry.toolCalls, (n) => Math.round(n).toString())}`);
	lines.push(`- Estimated Cost: ${formatMetricSummary(report.telemetry.costUsd, (n) => `$${n.toFixed(4)}`)}`);
	lines.push("");

	lines.push("## Criterion Coverage");
	lines.push("");
	lines.push(`- Total Criteria Evaluated: ${report.criteria.totalEvaluated}`);
	lines.push(`- Satisfied: ${report.criteria.satisfiedCount}`);
	lines.push(`- Failed: ${report.criteria.failedCount}`);
	lines.push(`- Inconclusive: ${report.criteria.inconclusiveCount}`);
	lines.push(`- Missing: ${report.criteria.missingCount}`);
	lines.push(`- Overall Coverage Rate: ${formatRate(report.criteria.coverageRate)}`);
	lines.push("");

	lines.push("## Decision Correctness");
	lines.push("");
	lines.push(`- Total Decisions: ${report.decisions.totalDecisions}`);
	lines.push(`- Correct: ${report.decisions.correctDecisions}`);
	lines.push(`- Incorrect: ${report.decisions.incorrectDecisions}`);
	lines.push(`- Decision Accuracy: ${formatRate(report.decisions.accuracyRate)}`);
	lines.push("");

	lines.push("## Human Interventions & Rework");
	lines.push("");
	lines.push(`- Total Human Actions: ${report.humanInterventions.totalActions}`);
	if (report.humanInterventions.totalActions > 0) {
		for (const [type, count] of Object.entries(report.humanInterventions.byType)) {
			lines.push(`  - ${type}: ${count}`);
		}
	}
	lines.push(`- Total Rework Units: ${report.rework.totalReworkUnits}`);
	lines.push(`- Attempts Requiring Rework: ${report.rework.attemptsWithRework}`);
	lines.push(`- Mean Rework per Attempt: ${report.rework.meanReworkPerAttempt.toFixed(2)}`);
	lines.push("");

	lines.push("## Tool Effects");
	lines.push("");
	lines.push(`- Total Effects Recorded: ${report.toolEffects.totalEffects}`);
	lines.push(`- Reverted Effects: ${report.toolEffects.revertedCount}`);
	if (report.toolEffects.totalEffects > 0) {
		for (const [effect, count] of Object.entries(report.toolEffects.byEffect)) {
			lines.push(`  - ${effect}: ${count}`);
		}
	}
	lines.push("");

	lines.push("## Evidence Quality & Integrity");
	lines.push("");
	lines.push(`- Total Evidence Records: ${report.evidenceQuality.totalEvidence}`);
	for (const grade of VALID_EVIDENCE_GRADES) {
		const count = report.evidenceQuality.byGrade[grade] ?? 0;
		lines.push(`  - ${grade}: ${count}`);
	}
	lines.push(`- Trusted Digest Matches: ${report.evidenceQuality.trustedDigestMatches}`);
	lines.push(`- Evidence Integrity Rate: ${formatRate(report.evidenceQuality.integrityRate)}`);
	lines.push("");

	lines.push("## Attempt Log");
	lines.push("");
	lines.push("| Attempt ID | Project | Outcome | Planned | Invented | Rework | Total Tokens | Cost |");
	lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const a of report.attempts) {
		const tokens = a.telemetry.totalTokens !== null ? a.telemetry.totalTokens.toString() : "unavailable";
		const cost = a.telemetry.costUsd !== null ? `$${a.telemetry.costUsd.toFixed(4)}` : "unavailable";
		lines.push(
			`| ${a.attemptId} | ${a.projectId} | ${a.outcome} | ${a.isPlannedAttempt ? "yes" : "no"} | ${a.isInventedTask ? "yes" : "no"} | ${a.reworkCount} | ${tokens} | ${cost} |`,
		);
	}

	return lines.join("\n");
}
