/**
 * Plan 09 (slice 09.6) actionable run outcomes.
 *
 * Closes Plan 09 with a distinct-cause outcome taxonomy: denied authority,
 * expired approval, budget pause, missing credential, failed check, and
 * uncertain effect are never lumped into a generic failure. Each cause maps
 * to its permitted recovery actions; reducing work or cancelling preserves
 * spent usage, evidence, and decision history; and scope is never weakened
 * automatically to make a result pass (changing criteria requires a new
 * reviewed revision via 08 propose/accept).
 *
 * Placement: this module owns the run-outcome shapes and the pure
 * classifier, next to `runs.ts` (which owns the run kernel and stays free
 * of storage imports). The classifier takes every signal as data — run
 * view, current revision, current criteria, 07 assessment, approval
 * evaluation, budget refusal, credential presence — so it is unit-testable
 * without SQLite. `ProjectService.getRunOutcome` derives those signals
 * from durable state; the CLI renders the resulting cause + actions.
 *
 * Precedence (documented, deterministic): denied-authority >
 * expired-approval > budget-pause > missing-credential > failed-check >
 * uncertain-effect. Authority, approval, budget, and credential gate any
 * further work; check results describe completed work; uncertainty is the
 * fail-closed fallback when evidence cannot decide. Terminal runs
 * (completed/cancelled) never report a cause: their outcome stands and
 * their history is preserved.
 */

import type { MilestoneAssessment, VerificationRun } from "../verification/types.ts";
import type { ProjectApprovalEvaluation } from "./approvals.ts";
import type { BudgetRefusalCode } from "./budget.ts";
import type { ProjectRunState, ProjectRunView } from "./runs.ts";
import type { Criterion } from "./types.ts";

/**
 * Distinct actionable causes for a blocked or inconclusive run. Never a
 * generic failure: each cause names the gate that refused and the recovery
 * actions permitted to clear it.
 */
export type ProjectOutcomeCause =
	| "denied-authority"
	| "expired-approval"
	| "budget-pause"
	| "missing-credential"
	| "failed-check"
	| "uncertain-effect";

/**
 * Bounded vocabulary of permitted recovery actions. A cause maps to the
 * actions its gate accepts; anything else (in particular silently dropping
 * criteria) is not a recovery.
 */
export type RecoveryAction =
	| "record-approval"
	| "re-approve"
	| "allocate-budget"
	| "reconcile-budget"
	| "resolve-grant"
	| "retry-attempt"
	| "propose-revision"
	| "re-verify"
	| "human-review"
	| "reconcile-run";

/** Permitted recovery actions per distinct cause. */
export const OUTCOME_RECOVERY_ACTIONS: Record<ProjectOutcomeCause, RecoveryAction[]> = {
	"denied-authority": ["record-approval"],
	"expired-approval": ["re-approve"],
	"budget-pause": ["allocate-budget", "reconcile-budget"],
	"missing-credential": ["resolve-grant"],
	"failed-check": ["retry-attempt", "propose-revision"],
	"uncertain-effect": ["re-verify", "human-review", "reconcile-run", "propose-revision"],
};

/** Classified outcome for one durable run. */
export interface RunOutcome {
	projectId: string;
	runId: string;
	milestoneId: string;
	state: ProjectRunState;
	/** Accepted plan revision the run is pinned to. */
	acceptedRevision: number;
	/** Current project accepted plan revision the outcome is assessed against. */
	currentRevision: number;
	/** Blocking cause, or null when no cause blocks the run. */
	cause: ProjectOutcomeCause | null;
	/** Human-readable cause detail naming the refusing gate and next step. */
	detail: string;
	/** Permitted recovery actions for the cause (empty when cause is null). */
	permittedActions: RecoveryAction[];
}

/** Observed budget refusal presented to the classifier. */
export interface OutcomeBudgetSignal {
	code: BudgetRefusalCode;
	availableMinor?: number;
	requestedUpperBoundMinor?: number | null;
}

/** Signals the pure classifier decides over. All data, no storage. */
export interface ClassifyRunOutcomeInput {
	run: ProjectRunView;
	currentRevision: number;
	/** Exact current criteria of the milestone (the pass bar; never caller-reduced). */
	criteria: Criterion[];
	/** 07 assessment over the current revision/criteria, or null when no evidence is bound. */
	assessment: MilestoneAssessment | null;
	/** Evaluation of the blocking pending effect, or null when no effect blocks. */
	approval: ProjectApprovalEvaluation | null;
	/** Observed budget refusal, or null when spend is not refused. */
	budgetRefusal: OutcomeBudgetSignal | null;
	/** True when a dispatched attempt carries no recorded live grant. */
	missingCredential: boolean;
}

/**
 * Maps a budget refusal code to its cause, actions, and detail. Shared by
 * the classifier and by callers that catch InsufficientBudgetError at the
 * spend site, so the same refusal always surfaces the same cause.
 */
export function outcomeCauseForBudgetRefusal(code: BudgetRefusalCode): {
	cause: ProjectOutcomeCause;
	permittedActions: RecoveryAction[];
	detail: string;
} {
	const detail =
		code === "no-allocation"
			? "Budget refused (no-allocation): the project has no budget allocation, so further spend is refused. Allocate budget before reserving work."
			: code === "unknown-upper-bound"
				? "Budget refused (unknown-upper-bound): no defensible upper bound was provided, so the reservation is refused. Unknown cost is unknown, never zero."
				: "Budget refused (exceeds-available): the requested upper bound exceeds the available allocation. Allocate budget or reconcile interrupted reservations before retrying.";
	return { cause: "budget-pause", permittedActions: [...OUTCOME_RECOVERY_ACTIONS["budget-pause"]], detail };
}

/**
 * Pins verification rows to one accepted plan revision. Late rows recorded
 * against a superseded revision are dropped here so they can never satisfy
 * current criteria; the 07 assessment binding re-checks revision, criterion
 * version, and candidate digest on top (defense in depth).
 */
export function pinVerificationRunsToRevision(
	runs: VerificationRun[],
	acceptedPlanRevision: number,
): VerificationRun[] {
	return runs.filter((row) => row.request.acceptedPlanRevision === acceptedPlanRevision);
}

function assessmentBindsScope(
	assessment: MilestoneAssessment,
	currentRevision: number,
	criteria: Criterion[],
): boolean {
	if (assessment.acceptedPlanRevision !== currentRevision) return false;
	const assessed = new Set(Object.keys(assessment.criteria));
	if (assessed.size !== criteria.length) return false;
	for (const criterion of criteria) {
		if (!assessed.has(criterion.id)) return false;
	}
	return true;
}

/**
 * Classifies one run into its distinct actionable outcome. Total function:
 * every path returns an outcome; a pass is reported only when the run is
 * terminally complete/cancelled (history preserved) or when a bound 07
 * assessment over the exact current revision and criteria is satisfied.
 * Anything else names its distinct cause — scope is never weakened to pass.
 */
export function classifyRunOutcome(input: ClassifyRunOutcomeInput): RunOutcome {
	const { run } = input;
	const base = {
		projectId: run.projectId,
		runId: run.id,
		milestoneId: run.milestoneId,
		state: run.state,
		acceptedRevision: run.acceptedRevision,
		currentRevision: input.currentRevision,
	};

	if (run.state === "completed") {
		return {
			...base,
			cause: null,
			permittedActions: [],
			detail:
				"Run completed. Spent usage, evidence, and decision history are preserved. " +
				"Completion never implies milestone acceptance; acceptance is a separate gate.",
		};
	}
	if (run.state === "cancelled") {
		return {
			...base,
			cause: null,
			permittedActions: [],
			detail:
				"Run cancelled. Completed work stays historical and spent usage, evidence, " +
				"and decision history are preserved; cancellation destroys nothing.",
		};
	}

	if (run.acceptedRevision !== input.currentRevision) {
		return {
			...base,
			cause: "uncertain-effect",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["uncertain-effect"]],
			detail:
				`Run '${run.id}' is pinned to accepted revision ${run.acceptedRevision} but the project is at ` +
				`revision ${input.currentRevision}: needs-reconciliation. Late results on the stale pin cannot ` +
				"satisfy current criteria. Reconcile the held run and replay work on the new revision; " +
				"spent usage, evidence, and decision history are preserved.",
		};
	}

	if (input.approval !== null && !input.approval.approved) {
		const evaluation = input.approval;
		if (evaluation.outcome === "needs-approval" && /expired/i.test(evaluation.reason)) {
			return {
				...base,
				cause: "expired-approval",
				permittedActions: [...OUTCOME_RECOVERY_ACTIONS["expired-approval"]],
				detail: `${evaluation.reason} Record a fresh bound approval with a new expiry, then authorize the pending effect.`,
			};
		}
		return {
			...base,
			cause: "denied-authority",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["denied-authority"]],
			detail: `${evaluation.reason} The effect stays pending (fail-closed). Record a bound durable approval for the authenticated owner, then authorize the pending effect.`,
		};
	}

	if (input.budgetRefusal !== null) {
		const mapped = outcomeCauseForBudgetRefusal(input.budgetRefusal.code);
		const numbers: string[] = [];
		if (input.budgetRefusal.availableMinor !== undefined) {
			numbers.push(`available ${input.budgetRefusal.availableMinor} minor units`);
		}
		if (
			input.budgetRefusal.requestedUpperBoundMinor !== undefined &&
			input.budgetRefusal.requestedUpperBoundMinor !== null
		) {
			numbers.push(`requested upper bound ${input.budgetRefusal.requestedUpperBoundMinor} minor units`);
		}
		return {
			...base,
			cause: mapped.cause,
			permittedActions: mapped.permittedActions,
			detail: numbers.length > 0 ? `${mapped.detail} (${numbers.join("; ")}).` : mapped.detail,
		};
	}

	if (input.missingCredential) {
		return {
			...base,
			cause: "missing-credential",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["missing-credential"]],
			detail:
				`Run '${run.id}' dispatched an attempt with no recorded live capability grant: ` +
				"there is no authority to execute under. Resolve and record the live grant, then re-dispatch; " +
				"grant snapshots are never authority.",
		};
	}

	if (input.assessment === null) {
		return {
			...base,
			cause: "uncertain-effect",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["uncertain-effect"]],
			detail:
				"No verification evidence is bound to the current accepted revision and criteria: " +
				"the effect is uncertain, never a pass. Re-verify the exact candidate through the 07 gate.",
		};
	}

	if (!assessmentBindsScope(input.assessment, input.currentRevision, input.criteria)) {
		return {
			...base,
			cause: "uncertain-effect",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["uncertain-effect"]],
			detail:
				"The presented assessment does not bind the current accepted scope " +
				`(revision ${input.currentRevision}, ${input.criteria.length} current criteria): ` +
				"a reduced or stale assessment is refused and can never satisfy current criteria. " +
				"Changing criteria requires a new reviewed revision via propose/accept; then re-verify.",
		};
	}

	if (input.assessment.overallStatus === "failed") {
		return {
			...base,
			cause: "failed-check",
			permittedActions: [...OUTCOME_RECOVERY_ACTIONS["failed-check"]],
			detail:
				`07 verification of the bound candidate is '${input.assessment.overallStatus}': ` +
				"a trusted check failed. Fix the candidate and retry within the bounded attempts, or change " +
				"scope only through a reviewed revision via propose/accept; scope is never weakened automatically.",
		};
	}

	if (input.assessment.overallStatus === "satisfied") {
		return {
			...base,
			cause: null,
			permittedActions: [],
			detail:
				"All current criteria are satisfied on the bound candidate at the current accepted revision. " +
				"Milestone acceptance remains a separate gate.",
		};
	}

	return {
		...base,
		cause: "uncertain-effect",
		permittedActions: [...OUTCOME_RECOVERY_ACTIONS["uncertain-effect"]],
		detail:
			`07 verification of the bound candidate is '${input.assessment.overallStatus}': ` +
			"the effect is uncertain, never a pass. Re-verify the exact candidate, record a human review for " +
			"inspection criteria, or change scope through a reviewed revision.",
	};
}
