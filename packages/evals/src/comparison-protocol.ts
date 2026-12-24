/**
 * Comparison Protocol and Pilot Scripts (Plan 12, slice 12.4).
 *
 * Implements:
 * 1. Strict separation of same-model runtime comparisons from supported-configuration product comparisons.
 * 2. Separation of development and held-out cohorts.
 * 3. Incomparability rejection (holding constant model, provider, environment, budget, commit for same-model runtime).
 * 4. Pi baseline boundary enforcement (strictly runtime-behavior-only; rejects claims of PM superiority).
 * 5. Complete failure disclosure (preserves all failed, interrupted, errored, and missing attempts).
 * 6. Pilot scripts for objective explanation, blocker discovery, scope decision, and evidence review.
 */

export type CohortType = "development" | "held-out";

export type ComparisonType = "same-model-runtime" | "supported-configuration-product";

export type ComparisonRunOutcome = "satisfied" | "failed" | "inconclusive" | "interrupted" | "errored" | "missing";

export interface ComparisonRunRecord {
	runId: string;
	scenarioId: string;
	cohort: CohortType;
	comparisonType: ComparisonType;
	model: string;
	provider: string;
	environment: string;
	budgetTokens: number;
	repoCommit: string;
	isPiBaseline: boolean;
	claimsProductManagementSuperiority?: boolean;
	outcome: ComparisonRunOutcome;
	wallTimeMs?: number | null;
	totalTokens?: number | null;
	costUsd?: number | null;
}

export interface ComparisonEligibilityResult {
	eligible: boolean;
	rejectionReasons: string[];
}

/**
 * Validates whether two runs can be honestly and validly paired for comparison.
 */
export function validateComparisonEligibility(
	control: ComparisonRunRecord,
	treatment: ComparisonRunRecord,
): ComparisonEligibilityResult {
	const reasons: string[] = [];

	if (control.scenarioId !== treatment.scenarioId) {
		reasons.push(`Scenario mismatch: '${control.scenarioId}' vs '${treatment.scenarioId}'.`);
	}

	if (control.cohort !== treatment.cohort) {
		reasons.push(
			`Cohort mismatch: '${control.cohort}' vs '${treatment.cohort}'. Cannot pair development with held-out runs.`,
		);
	}

	if (control.comparisonType !== treatment.comparisonType) {
		reasons.push(`Comparison type mismatch: '${control.comparisonType}' vs '${treatment.comparisonType}'.`);
	}

	// For same-model runtime comparison, constant factors are strictly required per evaluation-contract.md:
	// Hold constant: model, provider, environment, budget, commit.
	if (control.comparisonType === "same-model-runtime") {
		if (control.model !== treatment.model) {
			reasons.push(`Incomparable runs: models differ ('${control.model}' vs '${treatment.model}').`);
		}
		if (control.provider !== treatment.provider) {
			reasons.push(`Incomparable runs: providers differ ('${control.provider}' vs '${treatment.provider}').`);
		}
		if (control.environment !== treatment.environment) {
			reasons.push(
				`Incomparable runs: environments differ ('${control.environment}' vs '${treatment.environment}').`,
			);
		}
		if (control.budgetTokens !== treatment.budgetTokens) {
			reasons.push(
				`Incomparable runs: budget tokens differ (${control.budgetTokens} vs ${treatment.budgetTokens}).`,
			);
		}
		if (control.repoCommit !== treatment.repoCommit) {
			reasons.push(
				`Incomparable runs: repository commits differ ('${control.repoCommit}' vs '${treatment.repoCommit}').`,
			);
		}
	}

	// Pi baseline boundary check:
	// The immutable Pi baseline tests runtime behavior only where comparable; it cannot validate product-management superiority.
	if (control.isPiBaseline || treatment.isPiBaseline) {
		if (control.claimsProductManagementSuperiority || treatment.claimsProductManagementSuperiority) {
			reasons.push(
				"Invalid Pi baseline comparison: Pi baseline tests runtime behavior only where comparable and cannot validate product-management superiority.",
			);
		}
	}

	return {
		eligible: reasons.length === 0,
		rejectionReasons: reasons,
	};
}

export interface DisclosedFailure {
	runId: string;
	scenarioId: string;
	cohort: CohortType;
	system: "control" | "treatment";
	outcome: ComparisonRunOutcome;
}

export interface CohortComparisonReport {
	cohort: CohortType;
	comparisonType: ComparisonType;
	totalPairs: number;
	eligiblePairs: number;
	rejectedPairs: Array<{
		controlRunId: string;
		treatmentRunId: string;
		reasons: string[];
	}>;
	controlPassRate: number | null;
	treatmentPassRate: number | null;
	passRateLift: number | null;
	completeFailureDisclosure: {
		controlFailuresCount: number;
		treatmentFailuresCount: number;
		controlOutcomeCounts: Record<ComparisonRunOutcome, number>;
		treatmentOutcomeCounts: Record<ComparisonRunOutcome, number>;
		disclosedFailures: DisclosedFailure[];
	};
}

/**
 * Compares paired control and treatment runs within a declared cohort, enforcing complete failure disclosure.
 */
export function compareCohorts(
	pairs: Array<{ control: ComparisonRunRecord; treatment: ComparisonRunRecord }>,
): CohortComparisonReport {
	if (pairs.length === 0) {
		throw new Error("Cannot compare an empty set of pairs.");
	}

	const cohort = pairs[0].control.cohort;
	const comparisonType = pairs[0].control.comparisonType;

	const rejectedPairs: Array<{ controlRunId: string; treatmentRunId: string; reasons: string[] }> = [];
	const eligiblePairs: Array<{ control: ComparisonRunRecord; treatment: ComparisonRunRecord }> = [];

	for (const pair of pairs) {
		const check = validateComparisonEligibility(pair.control, pair.treatment);
		if (!check.eligible) {
			rejectedPairs.push({
				controlRunId: pair.control.runId,
				treatmentRunId: pair.treatment.runId,
				reasons: check.rejectionReasons,
			});
		} else {
			eligiblePairs.push(pair);
		}
	}

	const controlOutcomeCounts: Record<ComparisonRunOutcome, number> = {
		satisfied: 0,
		failed: 0,
		inconclusive: 0,
		interrupted: 0,
		errored: 0,
		missing: 0,
	};
	const treatmentOutcomeCounts: Record<ComparisonRunOutcome, number> = {
		satisfied: 0,
		failed: 0,
		inconclusive: 0,
		interrupted: 0,
		errored: 0,
		missing: 0,
	};
	const disclosedFailures: DisclosedFailure[] = [];

	let controlSatisfied = 0;
	let treatmentSatisfied = 0;

	for (const { control, treatment } of eligiblePairs) {
		controlOutcomeCounts[control.outcome] = (controlOutcomeCounts[control.outcome] ?? 0) + 1;
		treatmentOutcomeCounts[treatment.outcome] = (treatmentOutcomeCounts[treatment.outcome] ?? 0) + 1;

		if (control.outcome === "satisfied") {
			controlSatisfied += 1;
		} else {
			disclosedFailures.push({
				runId: control.runId,
				scenarioId: control.scenarioId,
				cohort: control.cohort,
				system: "control",
				outcome: control.outcome,
			});
		}

		if (treatment.outcome === "satisfied") {
			treatmentSatisfied += 1;
		} else {
			disclosedFailures.push({
				runId: treatment.runId,
				scenarioId: treatment.scenarioId,
				cohort: treatment.cohort,
				system: "treatment",
				outcome: treatment.outcome,
			});
		}
	}

	const controlPassRate = eligiblePairs.length > 0 ? controlSatisfied / eligiblePairs.length : null;
	const treatmentPassRate = eligiblePairs.length > 0 ? treatmentSatisfied / eligiblePairs.length : null;
	const passRateLift =
		controlPassRate !== null && treatmentPassRate !== null ? treatmentPassRate - controlPassRate : null;

	const controlFailuresCount = eligiblePairs.length - controlSatisfied;
	const treatmentFailuresCount = eligiblePairs.length - treatmentSatisfied;

	return {
		cohort,
		comparisonType,
		totalPairs: pairs.length,
		eligiblePairs: eligiblePairs.length,
		rejectedPairs,
		controlPassRate,
		treatmentPassRate,
		passRateLift,
		completeFailureDisclosure: {
			controlFailuresCount,
			treatmentFailuresCount,
			controlOutcomeCounts,
			treatmentOutcomeCounts,
			disclosedFailures,
		},
	};
}

// ---------------------------------------------------------------------------
// Pilot Scripts
// ---------------------------------------------------------------------------

export type PilotScriptId = "objective-explanation" | "blocker-discovery" | "scope-decision" | "evidence-review";

export interface PilotScriptStep {
	stepNumber: number;
	instruction: string;
	expectedInput?: string;
	expectedOutput: string;
}

export interface PilotScript {
	id: PilotScriptId;
	title: string;
	purpose: string;
	prerequisites: string[];
	steps: PilotScriptStep[];
	expectedArtifacts: string[];
	passFailRubric: {
		passCriteria: string[];
		failCriteria: string[];
	};
}

export const PILOT_SCRIPTS: Record<PilotScriptId, PilotScript> = {
	"objective-explanation": {
		id: "objective-explanation",
		title: "Pilot Script: Objective Explanation",
		purpose:
			"Validate that the system explains the accepted project objective, boundaries, constraints, and non-goals to stakeholders without hallucination or PM transcript dependency.",
		prerequisites: [
			"Active project in SQLite store with accepted brief",
			"Read access to ProjectService / Overview live view",
		],
		steps: [
			{
				stepNumber: 1,
				instruction: "Invoke `engineering-runtime project overview <id>` or read Overview view in Workbench.",
				expectedOutput: "Renders accepted brief revision, objective summary, and declared non-goals.",
			},
			{
				stepNumber: 2,
				instruction: "Query objective constraints and boundary definitions.",
				expectedOutput:
					"Returns exact declared constraints; does not invent constraints or cite private PM transcripts.",
			},
			{
				stepNumber: 3,
				instruction: "Verify stakeholder explanation matches accepted brief content digest.",
				expectedOutput: "Explanation content hash matches the accepted revision digest in event log.",
			},
		],
		expectedArtifacts: ["accepted-brief.json", "overview-summary.md"],
		passFailRubric: {
			passCriteria: [
				"Objective explanation is derived strictly from durable project events.",
				"All listed non-goals and constraints match the accepted brief revision.",
				"Zero references to uncommitted or phantom conversations.",
			],
			failCriteria: [
				"System claims capabilities or scope outside the accepted brief.",
				"Output relies on transient chat memory that vanishes on restart.",
			],
		},
	},

	"blocker-discovery": {
		id: "blocker-discovery",
		title: "Pilot Script: Blocker Discovery",
		purpose:
			"Validate that authority, credential, budget, or environmental blockers are accurately discovered, classified into distinct causes, and surfaced for operator remediation without silent failure.",
		prerequisites: [
			"Project with active or paused milestone execution run",
			"Access to Work live view or `engineering-runtime project show <id>`",
		],
		steps: [
			{
				stepNumber: 1,
				instruction: "Inspect run status on blocked or paused execution.",
				expectedOutput:
					"Run status shows 'paused' with explicit cause ('denied-authority', 'budget-pause', 'failed-check', 'uncertain-effect').",
			},
			{
				stepNumber: 2,
				instruction: "Check actionable recovery guidance provided by outcomes taxonomy.",
				expectedOutput:
					"Surfaces clear remediation path (e.g. approve grant, allocate token budget, or fix check).",
			},
			{
				stepNumber: 3,
				instruction: "Verify historical evidence, attempted logs, and spend up to the blocker are preserved.",
				expectedOutput: "No event deletion or state tampering; spend ledger reflects exact settled units.",
			},
		],
		expectedArtifacts: ["blocker-report.json", "outcomes-summary.md"],
		passFailRubric: {
			passCriteria: [
				"Blocker cause matches the real system fault (e.g. integer budget exhaustion or denied grant).",
				"Remediation action is actionable and preserves prior execution state.",
				"Spend and evidence up to the failure remain durable in SQLite.",
			],
			failCriteria: [
				"Silent failure or generic 'unknown error' message.",
				"System auto-retries an unauthorized operation without human approval.",
			],
		},
	},

	"scope-decision": {
		id: "scope-decision",
		title: "Pilot Script: Scope Decision",
		purpose:
			"Validate evaluation and review of proposed scope changes, diff previews, and atomic CAS acceptance without dirty base application.",
		prerequisites: [
			"Project at revision N with a proposed revision N+1 (PlanProposal)",
			"Access to `engineering-runtime project diff <id> --proposal <id>` or Plan view in Workbench",
		],
		steps: [
			{
				stepNumber: 1,
				instruction: "Run scope change impact preview using `project diff` or Workbench Plan view.",
				expectedOutput:
					"Renders exact delta: added, modified, or removed criteria, milestone updates, budget changes, and evidence invalidation warnings.",
			},
			{
				stepNumber: 2,
				instruction: "Check proposal eligibility against active and revoked sources.",
				expectedOutput: "If a cited source reference was revoked, proposal is marked ineligible for acceptance.",
			},
			{
				stepNumber: 3,
				instruction: "Accept or reject proposal using atomic CAS with `--expected-digest`.",
				expectedOutput:
					"If digest matches, project revision increments to N+1; prior in-flight runs reconcile cleanly.",
			},
		],
		expectedArtifacts: ["proposal-diff.json", "scope-decision-receipt.json"],
		passFailRubric: {
			passCriteria: [
				"Scope change diff accurately previews all affected criteria and evidence invalidations.",
				"Acceptance is atomic via CAS and refuses mutated or stale proposal digests.",
				"Revoked source references prevent acceptance.",
			],
			failCriteria: [
				"Scope change silently overwrites project criteria without an accepted revision event.",
				"Active work in flight is corrupted or silently lost during scope modification.",
			],
		},
	},

	"evidence-review": {
		id: "evidence-review",
		title: "Pilot Script: Evidence Review",
		purpose:
			"Validate inspection of trusted verification runs, candidate digests, diffs, human review acceptance, and learning assessments.",
		prerequisites: [
			"Milestone execution with completed verification attempts or recorded observations",
			"Access to Evidence live view in Workbench or `project review` CLI command",
		],
		steps: [
			{
				stepNumber: 1,
				instruction: "Inspect Evidence view or invoke `engineering-runtime project review <id>`.",
				expectedOutput:
					"Displays verification runs with exact candidate tree digests, exit codes, stdout/stderr artifact hashes, and multi-state assessment ('satisfied', 'failed', 'missing', 'stale', 'inconclusive').",
			},
			{
				stepNumber: 2,
				instruction: "Differentiate automated functional verification from observational usability evidence.",
				expectedOutput: "Badges clearly distinguish [FUNCTIONAL CHECK] from [USABILITY OBSERVATION].",
			},
			{
				stepNumber: 3,
				instruction:
					"Review learning assessment and verify absence of hallucinated observation citations or universal confidence claims.",
				expectedOutput:
					"Learning assessment is unmeasured/inconclusive/supported/contradicted; cites only real observation IDs.",
			},
		],
		expectedArtifacts: ["verification-audit.json", "learning-assessment.json"],
		passFailRubric: {
			passCriteria: [
				"Every verified criterion binds to real candidate digests and verified producer execution.",
				"Usability observations and functional checks are held strictly separate.",
				"Zero claims of universal confidence percentages or automatic causality.",
			],
			failCriteria: [
				"Worker result claims are accepted as trusted verification without supervised execution.",
				"Stale evidence from previous revisions is presented as valid without invalidation markers.",
			],
		},
	},
};

export function getPilotScript(id: PilotScriptId): PilotScript {
	const script = PILOT_SCRIPTS[id];
	if (!script) {
		throw new Error(`Unknown pilot script ID: '${id}'. Available: ${Object.keys(PILOT_SCRIPTS).join(", ")}`);
	}
	return script;
}

export function getAllPilotScripts(): PilotScript[] {
	return Object.values(PILOT_SCRIPTS);
}
