/**
 * Scripted walkthrough for the Plan 10.1 fixture prototype: finding the
 * next decision on the Overview, then tracing evidence across Plan, Work,
 * and Evidence. Steps are fixture data, not usability conclusions.
 */

export type WalkthroughView = "overview" | "plan" | "work" | "evidence";

export interface WalkthroughStep {
	order: number;
	view: WalkthroughView;
	action: string;
	finding: string;
}

export const nextDecisionFinding =
	"The next decision is whether an approver grants the pending budgeted step or the run stays paused.";

export const walkthroughSteps: WalkthroughStep[] = [
	{
		order: 1,
		view: "overview",
		action: "Open the Overview and read the active milestone plus unknown product impact.",
		finding:
			"Tasks are 62% complete but product impact is unknown; the next decision needs a product observation first.",
	},
	{
		order: 2,
		view: "plan",
		action: "Open the Plan and compare the stale proposal against the accepted revision.",
		finding:
			"The proposal targets revision r10 while r12 is accepted; the stale-version conflict recovery path is rebase then re-review.",
	},
	{
		order: 3,
		view: "work",
		action: "Open Work and inspect the paused run at the budget stop.",
		finding: nextDecisionFinding,
	},
	{
		order: 4,
		view: "evidence",
		action: "Open Evidence and trace the failed verification back to its command, logs, and content binding.",
		finding:
			"Tracing evidence shows the failure with no optimistic success: verification command, bound logs, and candidate sha all agree the candidate failed.",
	},
];
