/**
 * Live workbench views for the Plan 10 slices (10.2 shell, 10.3 Overview +
 * Plan detail, 10.4 Work + Evidence detail).
 *
 * BOUNDARY: every component below renders ONLY the live state it is given.
 * An `undefined` projection renders an explicit unknown state; an empty
 * projection renders an explicit empty state. Nothing here invents project
 * content, claims success, or reuses fixture copy. Fixture views
 * (`views.tsx`) stay labeled and are never mixed into this path.
 *
 * 10.4 NOTES:
 * - Run status, criterion assessment, human review, and product observation
 *   render as separate facts with their distinct meanings preserved (see
 *   `SeparateMeaningsNote`): a completed run is not milestone acceptance,
 *   and an approved inspection never counts as automated verification.
 * - No command surface exists anywhere in this slice (no buttons, forms, or
 *   inputs): empty states name a permitted next action without auto-sending
 *   or auto-running it. Mutations belong to 10.5.
 * - Candidate patches are live `CandidatePatchRecord`s supplied by the
 *   caller (captured through the governed 09.4 path); runs without one
 *   render the explicit missing-artifact state. Product observations come
 *   from the real Plan 11.4 observation store: the observations section
 *   renders recorded observations (or the explicit "no observations
 *   recorded" empty state) from live store data, never invented entries.
 *
 * 10.3 NOTES:
 * - No task-completion share is ever rendered here, so no share can
 *   masquerade as product impact (asserted in
 *   `test/overview-plan-views.test.ts`).
 * - Unknown costs and estimates render as unknown, never zero (09.2
 *   semantics): a missing budget allocation shows unknown availability, and
 *   proposals without estimates say so explicitly.
 * - Proposal states render verbatim from live status plus a derived state
 *   class. The runtime has no live path that marks a proposal "rejected",
 *   so "retired" covers rejected proposals and stale proposed proposals:
 *   a proposed revision whose base predates the accepted plan revision can
 *   no longer be accepted without rebase (acceptance refuses it with a
 *   revision conflict).
 */

import type {
	BriefRevision,
	CandidatePatchRecord,
	Decision,
	MilestoneAssessment,
	Observation,
	PlanProposal,
	ProjectBudgetView,
	ProjectEvidenceView,
	ProjectOverviewView,
	ProjectPlanView,
	ProjectRunView,
	ProjectWorkView,
	RevisionImpactPreview,
	RunOutcome,
	SourceReference,
	VerificationRun,
} from "@engineering-runtime/runtime";
import { BoundedList, boundedLogLines } from "./accessibility.tsx";
import type { LiveObservationsState, LiveRunLogs } from "./live-adapter.ts";

function UnknownState({ viewName }: { viewName: string }): React.JSX.Element {
	return (
		<main>
			<h2>{viewName}</h2>
			<p>
				{viewName} unknown — no project data loaded. The store holds no project with this id, or the database has
				not been opened.
			</p>
		</main>
	);
}

function formatMinorUnits(value: number | null, currency: string | null): string {
	if (value === null) return "unknown";
	return currency ? `${value} ${currency} minor units` : `${value} minor units`;
}

function OverviewBudgetSection({ budget }: { budget: ProjectBudgetView | undefined }): React.JSX.Element {
	if (budget === undefined) {
		return <p>Budget unknown — budget state was not loaded with this view.</p>;
	}
	if (budget.allocationMinor === null) {
		// 09.2 semantics: no allocation means unknown availability, never a
		// zero spend claim. Numeric ledger lines without an allocation
		// baseline are withheld so a zero cannot read as known spend.
		return (
			<>
				<p>Budget allocation: unknown — no allocation recorded for this project.</p>
				<p>Available: unknown. Settled spend and reserved amounts are unknown while unallocated.</p>
				{budget.unknownUsageCount > 0 ? (
					<p>{budget.unknownUsageCount} usage record(s) have unknown cost and are excluded from spend totals.</p>
				) : null}
			</>
		);
	}
	return (
		<>
			<p>
				Budget allocation: {formatMinorUnits(budget.allocationMinor, budget.currency)} (pricing{" "}
				{budget.pricingVersion ?? "unknown"})
			</p>
			<p>Available: {formatMinorUnits(budget.availableMinor, budget.currency)}</p>
			<p>
				Reserved: {formatMinorUnits(budget.activeReservedMinor, budget.currency)} across {budget.inFlightCount}{" "}
				reservation(s) · Settled spend: {formatMinorUnits(budget.settledSpentMinor, budget.currency)}
			</p>
			{budget.unknownUsageCount > 0 ? (
				<p>
					{budget.unknownUsageCount} usage record(s) have unknown cost and are excluded from spend totals; actual
					spend may be higher than reported.
				</p>
			) : (
				<p>No unknown-cost usage records.</p>
			)}
		</>
	);
}

export function LiveOverviewView({
	view,
	brief,
	decisions,
	budget,
}: {
	view: ProjectOverviewView | undefined;
	brief?: BriefRevision;
	decisions?: Decision[];
	budget?: ProjectBudgetView;
}): React.JSX.Element {
	if (!view) return <UnknownState viewName="Overview" />;
	const decisionHistory = decisions ?? view.latestDecisions;
	return (
		<main>
			<h2>Overview — {view.objective}</h2>
			<p>
				Lifecycle: {view.lifecycle} · Revision: {view.aggregateRevision} · Accepted plan revision:{" "}
				{view.acceptedPlanRevision}
			</p>
			<section aria-label="Next useful result">
				<h3>Next useful result</h3>
				{brief === undefined ? (
					<p>Next useful result unknown — no accepted brief was loaded with this view.</p>
				) : brief.desiredOutcome ? (
					<p>{brief.desiredOutcome}</p>
				) : (
					<p>Next useful result unknown — the accepted brief records no desired outcome.</p>
				)}
			</section>
			<section aria-label="Accepted scope">
				<h3>Accepted scope</h3>
				{brief === undefined ? (
					<p>Accepted scope unknown — no accepted brief was loaded with this view.</p>
				) : (
					<>
						{brief.constraints.length === 0 && brief.nonGoals.length === 0 ? (
							<p>No scope boundaries recorded in the accepted brief.</p>
						) : (
							<ul>
								{brief.constraints.map((constraint) => (
									<li key={`constraint:${constraint}`}>Constraint: {constraint}</li>
								))}
								{brief.nonGoals.map((nonGoal) => (
									<li key={`non-goal:${nonGoal}`}>Non-goal: {nonGoal}</li>
								))}
							</ul>
						)}
						{brief.unresolvedAssumptions.length === 0 ? (
							<p>No unresolved assumptions recorded.</p>
						) : (
							<ul>
								{brief.unresolvedAssumptions.map((assumption) => (
									<li key={`assumption:${assumption}`}>Unresolved assumption: {assumption}</li>
								))}
							</ul>
						)}
					</>
				)}
				{view.activeMilestones.length === 0 ? (
					<p>No active milestones recorded.</p>
				) : (
					<BoundedList
						items={view.activeMilestones}
						itemKey={(milestone) => milestone.id}
						listLabel="Active milestones"
						renderItem={(milestone) => (
							<>
								<strong>{milestone.title}</strong> ({milestone.lifecycle}; {milestone.criterionCount} criteria)
							</>
						)}
					/>
				)}
			</section>
			<section aria-label="Important decisions">
				<h3>Important decisions</h3>
				{decisions === undefined && view.latestDecisions.length === 0 ? (
					<p>Decisions unknown — decision history was not loaded with this view.</p>
				) : decisionHistory.length === 0 ? (
					<p>No decisions recorded.</p>
				) : (
					<BoundedList
						items={decisionHistory}
						itemKey={(decision) => decision.id}
						listLabel="Decisions"
						renderItem={(decision) => (
							<>
								<strong>{decision.action}</strong> by {decision.actor} — {decision.reason} (target revision{" "}
								{decision.targetRevision}; {decision.timestamp})
							</>
						)}
					/>
				)}
			</section>
			<section aria-label="Cost estimates">
				<h3>Cost estimates</h3>
				<OverviewBudgetSection budget={budget} />
			</section>
			<section aria-label="Blockers">
				<h3>Blockers</h3>
				{view.blockersSummary.length === 0 ? (
					<p>No blockers recorded.</p>
				) : (
					<BoundedList
						items={view.blockersSummary}
						itemKey={(blocker) => blocker.milestoneId}
						listLabel="Blockers"
						renderItem={(blocker) => (
							<>
								Blocked: {blocker.title}
								{blocker.reason ? ` — ${blocker.reason}` : " — reason not recorded"}
							</>
						)}
					/>
				)}
			</section>
		</main>
	);
}

function formatEstimateValue(value: unknown): string {
	if (value === null || value === undefined) return "unknown";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return JSON.stringify(value);
}

/**
 * Derived proposal state class from live status plus staleness. A proposed
 * revision whose base predates the accepted plan revision is retired: it
 * can no longer be accepted without rebase, because acceptance enforces
 * compare-and-swap (CAS) on the current revision and refuses stale bases
 * with a revision conflict.
 */
function proposalStateClass(proposal: PlanProposal, acceptedPlanRevision: number): { label: string; stale: boolean } {
	if (proposal.status === "accepted") return { label: "accepted — in scope", stale: false };
	if (proposal.status === "rejected") return { label: "rejected — retired", stale: false };
	const stale = acceptedPlanRevision > proposal.basedOnRevision;
	return stale ? { label: "proposed — stale (retired)", stale } : { label: "proposed — awaiting review", stale };
}

function ProposalSourcesSection({
	proposal,
	sources,
	preview,
}: {
	proposal: PlanProposal;
	sources: SourceReference[] | undefined;
	preview: RevisionImpactPreview | undefined;
}): React.JSX.Element {
	const citedIds = proposal.proposedDelta.sourceReferences ?? [];
	return (
		<section aria-label={`Sources for ${proposal.id}`}>
			<h4>Sources</h4>
			{sources === undefined ? (
				<p>Sources unknown — source references were not loaded with this view.</p>
			) : citedIds.length === 0 ? (
				<p>No sources cited by this proposal.</p>
			) : (
				<ul>
					{citedIds.map((sourceId) => {
						const source = sources.find((entry) => entry.id === sourceId);
						if (!source) {
							return (
								<li key={sourceId}>
									{sourceId}: unknown — cited by the proposal but absent from project sources.
								</li>
							);
						}
						return (
							<li key={sourceId}>
								{source.id} ({source.accessScope}): {source.uri}
								{source.revoked
									? ` — revoked: ${source.revocationReason ?? "no reason recorded"}`
									: " — active"}
							</li>
						);
					})}
				</ul>
			)}
			{preview !== undefined && !preview.proposalEligible ? (
				<p>
					Proposal ineligible for acceptance: it cites revoked{" "}
					{preview.revokedSourceIds.length === 1 ? "source" : "sources"}{" "}
					{preview.revokedSourceIds.join(", ") || "unknown"}. Restore the source or revise the proposal before
					acceptance.
				</p>
			) : null}
		</section>
	);
}

function ProposalEstimatesSection({ proposal }: { proposal: PlanProposal }): React.JSX.Element {
	const estimates = proposal.estimates as Record<string, unknown> | undefined;
	return (
		<section aria-label={`Estimates for ${proposal.id}`}>
			<h4>Estimates</h4>
			{estimates === undefined ? (
				<p>Estimates unknown — no estimates recorded on this proposal.</p>
			) : Object.keys(estimates).length === 0 ? (
				<p>No estimates recorded on this proposal.</p>
			) : (
				<ul>
					{Object.entries(estimates).map(([key, value]) => (
						<li key={key}>
							{key}: {formatEstimateValue(value)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function ProposalDeltasSection({ preview }: { preview: RevisionImpactPreview | undefined }): React.JSX.Element {
	if (preview === undefined) {
		return <p>Impact preview unknown — no computed preview was loaded for this proposal.</p>;
	}
	return (
		<>
			<section aria-label={`Reviewable deltas for ${preview.proposalId}`}>
				<h4>Reviewable deltas</h4>
				<ul>
					{preview.workDiff.added.map((milestone) => (
						<li key={`added:${milestone.id}`}>
							Added milestone {milestone.id}: {milestone.title}
						</li>
					))}
					{preview.workDiff.modified.map((milestone) => (
						<li key={`modified:${milestone.id}`}>
							Modified milestone {milestone.id}: {milestone.changes.join("; ")}
						</li>
					))}
					{preview.workDiff.dropped.map((milestone) => (
						<li key={`dropped:${milestone.id}`}>
							Dropped milestone {milestone.id}: {milestone.title} ({milestone.disposition})
						</li>
					))}
					{preview.criteriaDiff.added.map((criterion) => (
						<li key={`criterion-added:${criterion.id}`}>
							Added criterion {criterion.id}: {criterion.statement}
						</li>
					))}
					{preview.criteriaDiff.modified.map((criterion) => (
						<li key={`criterion-modified:${criterion.id}`}>
							Modified criterion {criterion.id}: v{criterion.oldVersion} to v{criterion.newVersion}
							{criterion.statementChanged
								? ` — from ${criterion.oldStatement ?? "unknown"} to ${criterion.newStatement ?? "unknown"}`
								: ""}
						</li>
					))}
					{preview.criteriaDiff.removed.map((criterion) => (
						<li key={`criterion-removed:${criterion.id}`}>
							Removed criterion {criterion.id}: {criterion.statement}
						</li>
					))}
					{preview.evidenceInvalidations.map((invalidation) => (
						<li key={`invalidation:${invalidation.criterionId}`}>
							Evidence invalidated for {invalidation.criterionId}: {invalidation.reason} (
							{invalidation.affectedPriorRuns} prior run(s))
						</li>
					))}
					{preview.taskImpacts.map((impact) => (
						<li key={`task:${impact.taskId}`}>
							Task {impact.taskId}: {impact.disposition} — {impact.reason}
						</li>
					))}
					{preview.coverageWarnings.map((warning) => (
						<li key={`coverage:${warning}`}>Coverage warning: {warning}</li>
					))}
				</ul>
				<p>
					Budget delta: tokens {preview.budgetDiff.currentTokens ?? "unknown"} to{" "}
					{preview.budgetDiff.proposedTokens ?? "unknown"}; cost {preview.budgetDiff.currentCost ?? "unknown"} to{" "}
					{preview.budgetDiff.proposedCost ?? "unknown"}.
				</p>
			</section>
			<section aria-label={`Impact for ${preview.proposalId}`}>
				<h4>Deterministic impact</h4>
				{preview.deterministicImpact.length === 0 ? (
					<p>No deterministic impact recorded.</p>
				) : (
					<ul>
						{preview.deterministicImpact.map((impact) => (
							<li key={`deterministic:${impact}`}>{impact}</li>
						))}
					</ul>
				)}
				<h4>Uncertain impact</h4>
				{preview.uncertainImpact.length === 0 ? (
					<p>No uncertain impact recorded — nothing in this proposal claims an uncertain outcome.</p>
				) : (
					<ul>
						{preview.uncertainImpact.map((impact) => (
							<li key={`uncertain:${impact}`}>{impact}</li>
						))}
					</ul>
				)}
			</section>
		</>
	);
}

function ProposalEntry({
	proposal,
	acceptedPlanRevision,
	aggregateRevision,
	preview,
	sources,
}: {
	proposal: PlanProposal;
	acceptedPlanRevision: number;
	aggregateRevision: number;
	preview: RevisionImpactPreview | undefined;
	sources: SourceReference[] | undefined;
}): React.JSX.Element {
	const state = proposalStateClass(proposal, acceptedPlanRevision);
	return (
		<section aria-label={`Proposal ${proposal.id}`}>
			<h3>
				Proposal {proposal.id}: {proposal.status} ({state.label})
			</h3>
			<p>
				Based on revision {proposal.basedOnRevision}
				{proposal.basedOnAcceptedPlanRevision !== undefined
					? ` (accepted plan revision ${proposal.basedOnAcceptedPlanRevision})`
					: ""}
				; proposed by {proposal.proposer} at {proposal.createdAt}.
			</p>
			<p>Rationale: {proposal.rationale}</p>
			{state.stale ? (
				<p>
					Stale proposal — based on revision {proposal.basedOnRevision}, but the accepted plan revision is now{" "}
					{acceptedPlanRevision} (aggregate revision {aggregateRevision}). Acceptance enforces compare-and-swap
					(CAS) on the current revision and refuses stale bases with a revision conflict. Recovery: rebase the
					proposal onto revision {aggregateRevision}, re-preview to recompute the reviewable deltas, then re-review
					before acceptance.
				</p>
			) : null}
			<ProposalSourcesSection proposal={proposal} sources={sources} preview={preview} />
			<ProposalEstimatesSection proposal={proposal} />
			<ProposalDeltasSection preview={preview} />
		</section>
	);
}

export function LivePlanView({
	view,
	proposals,
	previews,
	sources,
}: {
	view: ProjectPlanView | undefined;
	proposals?: PlanProposal[];
	previews?: Record<string, RevisionImpactPreview>;
	sources?: SourceReference[];
}): React.JSX.Element {
	if (!view) return <UnknownState viewName="Plan" />;
	const proposalList =
		proposals ??
		view.proposalsHistory.map((entry) => ({
			id: entry.id,
			basedOnRevision: entry.basedOnRevision,
			basedOnAcceptedPlanRevision: entry.basedOnAcceptedPlanRevision,
			proposedDelta: {},
			rationale: entry.rationale,
			proposer: entry.proposer,
			payloadDigest: "",
			status: entry.status as PlanProposal["status"],
			createdAt: entry.createdAt,
		}));
	return (
		<main>
			<h2>Plan</h2>
			<p>
				Revision: {view.aggregateRevision} · Accepted plan revision: {view.acceptedPlanRevision}
			</p>
			<p>
				Scope states stay distinct: proposed is not accepted, accepted is not retired. A stale proposed revision is
				retired — it cannot be accepted without rebase.
			</p>
			{view.milestones.length === 0 ? (
				<p>No milestones recorded.</p>
			) : (
				<BoundedList
					items={view.milestones}
					itemKey={(milestone) => milestone.id}
					listLabel="Milestones"
					renderItem={(milestone) => (
						<>
							<strong>{milestone.title}</strong> ({milestone.lifecycle}; scope revision{" "}
							{milestone.acceptedScopeRevision}; {milestone.criteria.length}{" "}
							{milestone.criteria.length === 1 ? "criterion" : "criteria"})
							{milestone.dependencies.length > 0 ? <> — depends on {milestone.dependencies.join(", ")}</> : null}
							{milestone.criteria.length > 0 ? (
								<ul>
									{milestone.criteria.map((criterion) => (
										<li key={criterion.id}>
											{criterion.id} (v{criterion.version}, {criterion.evidenceClass}): {criterion.statement}
										</li>
									))}
								</ul>
							) : null}
						</>
					)}
				/>
			)}
			{proposalList.length === 0 ? (
				<p>No proposals recorded.</p>
			) : (
				<BoundedList
					items={proposalList}
					itemKey={(proposal) => proposal.id}
					listLabel="Proposals"
					renderItem={(proposal) => (
						<ProposalEntry
							proposal={proposal}
							acceptedPlanRevision={view.acceptedPlanRevision}
							aggregateRevision={view.aggregateRevision}
							preview={previews?.[proposal.id]}
							sources={sources}
						/>
					)}
				/>
			)}
		</main>
	);
}

/**
 * Plan 10.4 shared meaning banner. Run status, criterion assessment, human
 * review, and product observation are separate facts: a completed run is
 * not milestone acceptance, an approved inspection is not automated
 * verification, and neither is a measured product observation.
 */
function SeparateMeaningsNote(): React.JSX.Element {
	return (
		<p>
			Run status, criterion assessment, human review, and product observation are separate facts. A completed run is
			not milestone acceptance — acceptance is a separate gate. An approved inspection is not automated verification.
			None of these is a measured product observation.
		</p>
	);
}

/**
 * Standing boundary for the 10.4 read-only slice: the mutations of 10.5 are
 * named as not supported here, with no command surface anywhere in this
 * slice (no buttons, forms, or inputs). Nothing auto-sends or auto-runs.
 */
function UnsupportedOperationsNote(): React.JSX.Element {
	return (
		<section aria-label="Unsupported operations">
			<h3>Operations not supported in this view</h3>
			<p>
				Run, pause, resume, cancel, approve, deny, and checkout apply are not supported in this read-only view: it
				performs no commands and runs nothing by itself. A permitted next step is to issue the governed command
				through the CLI or SDK, which enforces the same command envelope, validation, and compare-and-swap as the
				service.
			</p>
		</section>
	);
}

function RunOutcomeSection({ outcome }: { outcome: RunOutcome | undefined }): React.JSX.Element {
	if (!outcome) {
		return <p>Outcome unknown — no outcome was loaded for this run.</p>;
	}
	if (outcome.cause === null) {
		return <p>Outcome: no blocking cause. {outcome.detail}</p>;
	}
	return (
		<>
			<p>
				Outcome cause: {outcome.cause}. {outcome.detail}
			</p>
			<p>
				Permitted recovery (described only, never run from here):{" "}
				{outcome.permittedActions.length > 0 ? outcome.permittedActions.join(", ") : "none recorded"}.
			</p>
		</>
	);
}

function CandidatePatchSection({ patch }: { patch: CandidatePatchRecord | undefined }): React.JSX.Element {
	if (!patch) {
		return (
			<p>
				No captured candidate patch recorded for this run. A permitted next step is to capture one through the
				governed candidate path before integration; nothing is captured automatically here.
			</p>
		);
	}
	return (
		<>
			<p>
				Candidate patch {patch.patchDigest.slice(0, 12)} (full digest {patch.patchDigest}) from base revision{" "}
				{patch.baseRevision}; candidate digest {patch.candidateDigest}
				{patch.baseWasDirty ? " (base was dirty at capture; dirtiness was explicitly recorded)" : ""}.
			</p>
			<ul>
				{patch.files.map((file) => (
					<li key={file.path}>
						{file.status}: {file.path}
						{file.oldPath ? ` (was ${file.oldPath})` : ""}
						{file.binary ? " (binary)" : ""}
					</li>
				))}
			</ul>
		</>
	);
}

function RunEntry({
	run,
	outcome,
	patch,
	acceptedPlanRevision,
}: {
	run: ProjectRunView;
	outcome: RunOutcome | undefined;
	patch: CandidatePatchRecord | undefined;
	acceptedPlanRevision: number | undefined;
}): React.JSX.Element {
	const interrupted = run.state === "needs-reconciliation";
	return (
		<section aria-label={`Run ${run.id}`}>
			<h4>
				Run {run.id} — milestone {run.milestoneId} — {run.state}
			</h4>
			<p>
				Pinned to accepted revision {run.acceptedRevision}
				{acceptedPlanRevision !== undefined ? `; project accepted revision ${acceptedPlanRevision}` : ""}. Lease
				owner {run.leaseOwner} · fencing token {run.fencingToken}.
			</p>
			<p>Candidate base: {run.candidateBase ?? "none recorded"}.</p>
			{interrupted ? (
				<p>
					Interrupted run — held for reconciliation and dispatching nothing further. Permitted recovery: reconcile
					the held run and replay work on the new revision; spent usage, evidence, and decision history are
					preserved. This view reconciles nothing.
				</p>
			) : null}
			{run.attempts.length === 0 ? (
				<p>No attempts dispatched for this run.</p>
			) : (
				<ul>
					{run.attempts.map((attempt) => (
						<li key={attempt.id}>
							Attempt {attempt.attemptNumber} for task {attempt.taskId}: {attempt.state}
							{attempt.outcome ? ` (settled ${attempt.outcome})` : ""}
							{attempt.reason ? ` — ${attempt.reason}` : ""}. Workspace {attempt.workspacePath}
							{";"} grant{" "}
							{attempt.grant === null || attempt.grant === undefined
								? "missing — no recorded live grant, so there is no authority to execute under"
								: "recorded"}
							.
						</li>
					))}
				</ul>
			)}
			{run.pendingEffects.length === 0 ? (
				<p>No pending effects.</p>
			) : (
				<ul>
					{run.pendingEffects.map((effect) => (
						<li key={`${effect.operation}:${effect.operationDigest}`}>
							Pending effect {effect.operation} — {effect.status}. Authorization is a separate governed step;
							this view authorizes nothing.
						</li>
					))}
				</ul>
			)}
			{run.suspendedTasks.length === 0 ? (
				<p>No suspended tasks.</p>
			) : (
				<ul>
					{run.suspendedTasks.map((entry) => (
						<li key={entry.taskId}>
							Suspended task {entry.taskId} — {entry.reason}
						</li>
					))}
				</ul>
			)}
			<RunOutcomeSection outcome={outcome} />
			<CandidatePatchSection patch={patch} />
		</section>
	);
}

export function LiveWorkView({
	view,
	runs,
	outcomes,
	candidatePatches,
	acceptedPlanRevision,
}: {
	view: ProjectWorkView | undefined;
	runs?: ProjectRunView[];
	outcomes?: Record<string, RunOutcome>;
	candidatePatches?: Record<string, CandidatePatchRecord>;
	acceptedPlanRevision?: number;
}): React.JSX.Element {
	if (!view) return <UnknownState viewName="Work" />;
	const runList = runs ?? [];
	const outcomeMap = outcomes ?? {};
	const patchMap = candidatePatches ?? {};
	return (
		<main>
			<h2>Work</h2>
			<p>Revision: {view.aggregateRevision}</p>
			<SeparateMeaningsNote />
			{view.taskLinks.length === 0 ? (
				<p>
					No linked tasks recorded. A permitted next step is to link a task to a milestone through the governed
					path; this view links nothing itself.
				</p>
			) : (
				<BoundedList
					items={view.taskLinks}
					itemKey={(link) => link.taskId}
					listLabel="Linked tasks"
					renderItem={(link) => (
						<>
							Task {link.taskId}
							{link.milestoneId ? ` (milestone ${link.milestoneId})` : ""} — {link.disposition}
						</>
					)}
				/>
			)}
			<section aria-label="Runs">
				<h3>Runs</h3>
				{runs === undefined ? (
					<p>Runs unknown — run state was not loaded with this view.</p>
				) : runList.length === 0 ? (
					<p>
						No runs recorded. A permitted next step is to start a milestone run through the governed run path once
						linked tasks are dispatchable; this view starts nothing on its own.
					</p>
				) : (
					<BoundedList
						items={runList}
						itemKey={(run) => run.id}
						listLabel="Runs"
						renderItem={(run) => (
							<RunEntry
								run={run}
								outcome={outcomeMap[run.id]}
								patch={patchMap[run.id]}
								acceptedPlanRevision={acceptedPlanRevision}
							/>
						)}
					/>
				)}
			</section>
			<UnsupportedOperationsNote />
		</main>
	);
}

function VerificationBindingSection({ run }: { run: VerificationRun }): React.JSX.Element {
	const drifted = run.candidateDigestBefore !== run.candidateDigestAfter;
	return (
		<section aria-label={`Verification binding ${run.runId}`}>
			<h4>
				Verification {run.runId}: {run.status}
			</h4>
			<p>
				Command `{run.request.command} {run.request.args.join(" ")}` in {run.request.workingDirectory} (timeout{" "}
				{run.request.timeoutMs}ms; verifier {run.request.verifierDigest}; authority {run.request.authority}).
			</p>
			<p>
				Producer {run.producerIdentity}; exit {run.exitCode === null ? "none" : run.exitCode}
				{run.signal ? ` (signal ${run.signal})` : ""}; criterion {run.request.criterionId} v
				{run.request.criterionVersion} at plan revision {run.request.acceptedPlanRevision}, attempt{" "}
				{run.request.attempt}.
			</p>
			<p>
				Content binding: candidate {run.request.candidateTreeDigest}; before {run.candidateDigestBefore}; after{" "}
				{run.candidateDigestAfter}
				{drifted ? " — the workspace drifted during verification" : ""}.
			</p>
			<p>
				Log binding: stdout {run.stdoutArtifactHash ?? "none"}; stderr {run.stderrArtifactHash ?? "none"}.
			</p>
		</section>
	);
}

function LogExcerptSection({ run, logs }: { run: VerificationRun; logs: LiveRunLogs | undefined }): React.JSX.Element {
	const hashes: Array<{ side: string; hash: string | null }> = [
		{ side: "stdout", hash: run.stdoutArtifactHash },
		{ side: "stderr", hash: run.stderrArtifactHash },
	];
	const bound = hashes.filter((entry) => entry.hash !== null);
	if (bound.length === 0) {
		return <p>No log artifacts bound to this verification run.</p>;
	}
	return (
		<>
			{bound.map((entry) => {
				const excerpt = logs?.[entry.side as "stdout" | "stderr"];
				if (excerpt) {
					const { rendered, hidden } = boundedLogLines(excerpt);
					const total = Math.max(excerpt.totalLines, excerpt.lines.length);
					return (
						<section key={entry.hash} aria-label={`${entry.side} log excerpt`}>
							<h5>
								{entry.side} log excerpt ({total} line(s)
								{hidden > 0 ? `, showing first ${rendered.length}` : ""})
							</h5>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable log output must be keyboard-operable; tabindex 0 with an accessible name lets keyboard users scroll long lines */}
							<section tabIndex={0} aria-label={`${entry.side} log, scrollable`}>
								<pre>{rendered.join("\n")}</pre>
							</section>
							{hidden > 0 ? (
								<p>
									{`Showing first ${rendered.length} of ${total} ${entry.side} log lines — the full log stays in the artifact store; nothing further is rendered.`}
								</p>
							) : null}
						</section>
					);
				}
				return (
					<p key={entry.hash}>
						{entry.side} log unavailable — referenced artifact {entry.hash} is missing from the artifact store
						(deleted or revoked); evidence unavailable. A permitted next step is to re-verify the exact candidate
						so fresh logs are bound; this view runs no checks itself.
					</p>
				);
			})}
		</>
	);
}

function HumanReviewSection({ runs }: { runs: VerificationRun[] }): React.JSX.Element {
	const reviews = runs.filter((run) => run.producerIdentity === "human-reviewer");
	if (reviews.length === 0) {
		return <p>No human reviews recorded.</p>;
	}
	return (
		<>
			<p>
				Human review is inspection only: an approved inspection never counts as automated verification. Automated
				criteria stay unsatisfied by inspection evidence.
			</p>
			<ul>
				{reviews.map((run) => (
					<li key={run.runId}>
						Reviewer {run.request.args[0] ?? "unknown reviewer"}: {run.request.args[1] ?? "unknown decision"}
						{run.request.args.length > 2 ? ` — ${run.request.args.slice(2).join(" ")}` : ""} (criterion{" "}
						{run.request.criterionId} v{run.request.criterionVersion}, candidate {run.request.candidateTreeDigest}
						; run {run.status}).
					</li>
				))}
			</ul>
		</>
	);
}

function ObservationEntry({ observation }: { observation: Observation }): React.JSX.Element {
	const provenance =
		observation.provenance === "testimony"
			? "attributed testimony (imported feedback)"
			: "manual entry (not independently measured telemetry)";
	const text = `${observation.method} ${observation.subject}`.toLowerCase();
	const isUsability =
		observation.provenance === "testimony" ||
		text.includes("usability") ||
		text.includes("ux") ||
		text.includes("interview") ||
		text.includes("user") ||
		text.includes("session");
	const category = isUsability ? "usability observation" : "functional check";
	const objectiveTarget = observation.criterionId
		? `criterion ${observation.criterionId}`
		: observation.outcomeHypothesis
			? `hypothesis ${observation.outcomeHypothesis}`
			: observation.milestoneId
				? `milestone ${observation.milestoneId}`
				: "general project objective";

	return (
		<div>
			<p>
				{`[${category.toUpperCase()}] ${observation.subject}`}
				{observation.cohort ? ` — cohort ${observation.cohort}` : ""} ({provenance}; {observation.status}).
			</p>
			<p>{`Relevant objective: ${objectiveTarget}`}</p>
			<p>
				Collected {observation.collectedAt} by {observation.collector} (window {observation.window}); method:{" "}
				{observation.method}
			</p>
			<p>
				Source {observation.source}
				{observation.criterionId ? `; criterion ${observation.criterionId}` : ""}
				{observation.outcomeHypothesis ? `; hypothesis ${observation.outcomeHypothesis}` : ""}
				{observation.artifactRef ? `; artifact ${observation.artifactRef}` : ""} (scope {observation.accessScope}).
			</p>
			<ul>
				{observation.limitations.map((limitation) => (
					<li key={limitation}>Limitation: {limitation}</li>
				))}
			</ul>
			<p>Result: {observation.result}</p>
			{observation.supersedes ? <p>Corrects {observation.supersedes} (prior history preserved).</p> : null}
			{observation.supersededBy ? <p>Superseded by {observation.supersededBy}.</p> : null}
		</div>
	);
}

function ObservationsSection({ observations }: { observations: LiveObservationsState | undefined }): React.JSX.Element {
	if (observations === undefined || !observations.available) {
		return (
			<p>
				Observations unknown — observation state was not loaded with this view. A permitted next step is to review
				the verification evidence above; inspection only, nothing runs.
			</p>
		);
	}
	if (observations.observations.length === 0) {
		return (
			<p>
				No observations recorded — product impact is unknown until an observation is recorded. A permitted next step
				is to record one with `project observe` or the observe form; nothing here invents participants or measured
				results.
			</p>
		);
	}
	return (
		<>
			<BoundedList
				items={observations.observations}
				itemKey={(observation) => observation.id}
				listLabel="Product observations"
				renderItem={(observation) => <ObservationEntry observation={observation} />}
			/>
			{observations.suggestions.length > 0 ? (
				<>
					<p>Suggestions (learnings only — nothing here alters policy, scope, or decisions):</p>
					<ul>
						{observations.suggestions.map((suggestion) => (
							<li key={suggestion}>{suggestion}</li>
						))}
					</ul>
				</>
			) : null}
		</>
	);
}

function CriterionEvidenceSection({
	entry,
	bound,
	assessment,
	logMap,
}: {
	entry: ProjectEvidenceView["criteriaEvidence"][number];
	bound: VerificationRun[];
	assessment: MilestoneAssessment | undefined;
	logMap: Record<string, LiveRunLogs>;
}): React.JSX.Element {
	return (
		<section aria-label={`Evidence for ${entry.criterionId}`}>
			<h3>
				{entry.criterionId} ({entry.evidenceClass}, {entry.requiredAt}): {entry.status}
			</h3>
			<p>
				Milestone {entry.milestoneId} — {entry.statement}
			</p>
			{entry.reason ? <p>{entry.reason}</p> : null}
			{entry.evidenceRunId ? <p>Bound run {entry.evidenceRunId}.</p> : null}
			{assessment ? (
				<p>
					Milestone assessment {assessment.overallStatus} at plan revision {assessment.acceptedPlanRevision}
					{assessment.criteria[entry.criterionId]
						? `: ${entry.criterionId} ${assessment.criteria[entry.criterionId]?.status} — ${assessment.criteria[entry.criterionId]?.reason}`
						: ""}
					.
				</p>
			) : (
				<p>Milestone assessment unknown — no assessment was loaded for this milestone.</p>
			)}
			{bound.length === 0 ? (
				<p>
					No verification runs recorded for this criterion. A permitted next step is to verify the exact candidate
					through the governed verification path; this view runs no checks itself.
				</p>
			) : (
				<BoundedList
					items={bound}
					itemKey={(run) => run.runId}
					listLabel={`Verification runs for ${entry.criterionId}`}
					renderItem={(run) => (
						<div>
							<VerificationBindingSection run={run} />
							<LogExcerptSection run={run} logs={logMap[run.runId]} />
						</div>
					)}
				/>
			)}
		</section>
	);
}

export function LiveEvidenceView({
	view,
	verificationRuns,
	assessments,
	logExcerpts,
	observations,
}: {
	view: ProjectEvidenceView | undefined;
	verificationRuns?: VerificationRun[];
	assessments?: Record<string, MilestoneAssessment>;
	logExcerpts?: Record<string, LiveRunLogs>;
	observations?: LiveObservationsState;
}): React.JSX.Element {
	if (!view) return <UnknownState viewName="Evidence" />;
	const verificationList = verificationRuns ?? [];
	const assessmentMap = assessments ?? {};
	const logMap = logExcerpts ?? {};
	const runsByCriterion = new Map<string, VerificationRun[]>();
	for (const run of verificationList) {
		const key = `${run.request.milestoneId}:${run.request.criterionId}`;
		const list = runsByCriterion.get(key) ?? [];
		list.push(run);
		runsByCriterion.set(key, list);
	}
	return (
		<main>
			<h2>Evidence</h2>
			<p>Revision: {view.aggregateRevision}</p>
			<SeparateMeaningsNote />
			{view.criteriaEvidence.length === 0 ? (
				<p>
					No evidence criteria recorded. A permitted next step is to accept a plan revision carrying milestones and
					criteria; this view runs no checks itself.
				</p>
			) : (
				<BoundedList
					items={view.criteriaEvidence}
					itemKey={(entry) => `${entry.milestoneId}:${entry.criterionId}`}
					listLabel="Evidence criteria"
					renderItem={(entry) => (
						<CriterionEvidenceSection
							entry={entry}
							bound={runsByCriterion.get(`${entry.milestoneId}:${entry.criterionId}`) ?? []}
							assessment={assessmentMap[entry.milestoneId]}
							logMap={logMap}
						/>
					)}
				/>
			)}
			<section aria-label="Human review">
				<h3>Human review</h3>
				{verificationRuns === undefined ? (
					<p>Human review unknown — verification runs were not loaded with this view.</p>
				) : (
					<HumanReviewSection runs={verificationList} />
				)}
			</section>
			<section aria-label="Product observations">
				<h3>Product observations</h3>
				<ObservationsSection observations={observations} />
			</section>
			<UnsupportedOperationsNote />
		</main>
	);
}
