/**
 * Labeled fixture data for the Plan 10.1 early interaction prototype.
 *
 * BOUNDARY: every entry below is invented fixture content for walking the
 * four workbench views (Overview, Plan, Work, Evidence). It is never real
 * project state. Shipped workbench views require actual services and can
 * never display invented success.
 */

export const FIXTURE_LABEL = "FIXTURE";

export const FIXTURE_BOUNDARY =
	"Labeled fixture data for the Plan 10.1 interaction prototype. Not real project state. " +
	"Shipped workbench views require actual services and can never display invented success.";

export type FixtureScenarioKind =
	| "active-milestone"
	| "unknown-product-impact"
	| "stale-proposal"
	| "budget-stop"
	| "failed-verification";

export interface FixtureEvidenceRef {
	label: string;
	detail: string;
}

export interface FixtureScenario {
	id: string;
	kind: FixtureScenarioKind;
	title: string;
	summary: string;
	nextDecision: string;
	evidence: FixtureEvidenceRef[];
}

export const fixtureScenarios: FixtureScenario[] = [
	{
		id: "fixture-active-milestone",
		kind: "active-milestone",
		title: "Active milestone: governed milestone execution",
		summary:
			"The milestone is active with an accepted plan revision and a serial dependency runner holding a fenced single-run lease.",
		nextDecision: "Whether to keep the current run lease or pause before the next budgeted step.",
		evidence: [
			{
				label: "accepted-plan-revision",
				detail: "Plan revision r12 accepted; scope deltas reviewed against revision r11.",
			},
			{
				label: "run-lease",
				detail: "Single-run lease held by the local worker; run log excerpt pinned to the milestone.",
			},
		],
	},
	{
		id: "fixture-unknown-product-impact",
		kind: "unknown-product-impact",
		title: "Unknown product impact",
		summary:
			"62% of milestone tasks are complete. That percentage does not measure product impact. Product impact: unknown — no product observation has been recorded.",
		nextDecision: "Whether to record a product observation before claiming any outcome.",
		evidence: [
			{
				label: "task-completion",
				detail: "Task completion 62% — a progress signal only; it does not measure product impact.",
			},
			{
				label: "missing-observation",
				detail: "No product observation recorded; impact stays unknown until one exists.",
			},
		],
	},
	{
		id: "fixture-stale-proposal",
		kind: "stale-proposal",
		title: "Stale proposal: scope change awaiting rebase",
		summary:
			"A proposed scope change was drafted against plan revision r10, but the accepted revision is now r12. The proposal is stale and needs rebase plus reviewable deltas before it can be accepted or retired.",
		nextDecision: "Whether to rebase the stale proposal onto revision r12 or retire it.",
		evidence: [
			{
				label: "proposal-base",
				detail: "Proposal drafted against revision r10; accepted revision is r12.",
			},
			{
				label: "stale-version conflict recovery",
				detail: "Recovery path: rebase the proposal, show reviewable deltas, then re-review.",
			},
		],
	},
	{
		id: "fixture-budget-stop",
		kind: "budget-stop",
		title: "Budget stop: run paused at the approval gate",
		summary:
			"The run is paused because the next step needs a durable approval the gate has not granted. Spend so far is settled-only. Nothing resumes past the gate on its own.",
		nextDecision: "Whether an approver grants the pending step or the run stays paused.",
		evidence: [
			{
				label: "budget-ledger",
				detail: "Settled-only spend ledger; the pending step has no grant.",
			},
			{
				label: "gate-decision",
				detail: "Approval gate pending: grant, deny, or leave paused.",
			},
		],
	},
	{
		id: "fixture-failed-verification",
		kind: "failed-verification",
		title: "Failed verification: checks did not pass",
		summary:
			"The candidate's verification command exited non-zero. Logs and content binding are preserved, the failure is shown as a failure, and no success is claimed.",
		nextDecision: "Whether to fix the candidate and re-run verification or retire the candidate.",
		evidence: [
			{
				label: "verification command",
				detail: "Verification command `checks --offline` exited non-zero on the candidate diff.",
			},
			{
				label: "verification logs",
				detail: "Bound log excerpt: 3 failing assertions, content binding pinned to the candidate sha.",
			},
		],
	},
];
