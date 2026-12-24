/**
 * Live read adapter for the Plan 10 workbench slices (10.2 overview shell,
 * 10.3 Overview + Plan detail, 10.4 Work + Evidence detail).
 *
 * READ-ONLY: every function below loads projections from a live
 * ProjectService and returns them unchanged. No command, mutation, or
 * provider call exists on this path; restarting the UI re-opens the same
 * database and observes identical state.
 *
 * SEAM CHOICE (documented per the 10.2 brief): the adapter consumes
 * ProjectService directly — the same class the CLI SDK
 * (`apps/cli/src/core/project-sdk.ts`) wraps for its own read functions
 * (`getProjectOverview`, `getProjectPlan`, `getProjectWork`,
 * `getProjectEvidence`). Reusing the SDK module would create an app-to-app
 * workspace edge (workbench -> CLI) and drag the CLI's full dependency
 * closure (TUI, photon, chalk, ...) into the workbench build for thin
 * open-call-close wrappers. Depending on `@engineering-runtime/runtime`
 * instead keeps the single inward arrow workbench -> runtime, mirrors the
 * SDK's read semantics exactly (open by database path, close after read),
 * and leaves `packages/runtime` with no knowledge of workbench or CLI
 * (asserted in `test/architecture-guard.test.ts`).
 *
 * 10.3 DETAIL: beyond the four projections, the adapter also surfaces the
 * accepted brief, the full decision history, source references (including
 * revocations), full proposals (rationale, delta, estimates), the budget
 * ledger view (09.2 semantics: unknown costs stay null/unknown, never
 * zero), and one impact preview per proposal (`previewRevision`: reviewable
 * deltas, revoked-source eligibility, deterministic vs uncertain impact).
 * Fixtures stay labeled and are never mixed into this path.
 *
 * NO INVENTED DATA: missing projects and empty stores surface as
 * `undefined` / empty collections. Callers must render explicit
 * unknown/empty states (see `live-views.tsx`); fixtures stay labeled and
 * are never mixed into this path.
 */

import type {
	ArtifactStore,
	BriefRevision,
	Decision,
	MilestoneAssessment,
	Observation,
	ObservationProjection,
	PlanProposal,
	ProjectBudgetView,
	ProjectEvent,
	ProjectEvidenceView,
	ProjectOverviewView,
	ProjectPlanView,
	ProjectRunView,
	ProjectSnapshot,
	ProjectWorkView,
	RevisionImpactPreview,
	RunOutcome,
	SourceReference,
	VerificationRun,
} from "@engineering-runtime/runtime";

/**
 * Structural source of live project reads. ProjectService satisfies this
 * interface; tests inject live instances opened against temp databases.
 */
export interface LiveProjectSource {
	getProject(projectId: string): Promise<ProjectSnapshot | undefined>;
	getProjectEvents(projectId: string): Promise<ProjectEvent[]>;
	getProjectOverview(projectId: string): Promise<ProjectOverviewView | undefined>;
	getProjectPlan(projectId: string): Promise<ProjectPlanView | undefined>;
	getProjectWork(projectId: string): Promise<ProjectWorkView | undefined>;
	getProjectEvidence(
		projectId: string,
		options?: { artifactStore?: ArtifactStore },
	): Promise<ProjectEvidenceView | undefined>;
	getBudgetView(projectId: string): Promise<ProjectBudgetView>;
	previewRevision(request: { projectId: string; proposalId: string }): Promise<RevisionImpactPreview>;
	/**
	 * Plan 10.4 work/evidence reads. All are read-only service projections:
	 * durable run rows, recorded verification rows, the 07 assessment over
	 * the current revision, and the distinct-cause 09.6 outcome.
	 */
	getVerificationRuns(projectId: string): Promise<VerificationRun[]>;
	getRun(projectId: string, runId: string): Promise<ProjectRunView>;
	getRunOutcome(projectId: string, runId: string): Promise<RunOutcome>;
	getMilestoneAssessment(request: {
		projectId: string;
		milestoneId: string;
		candidateTreeDigest: string;
		artifactStore?: ArtifactStore;
	}): Promise<MilestoneAssessment>;
	/**
	 * Plan 11.4 observation reads. Returns the derived observation
	 * projection (current records, revocation-cascaded eligibility,
	 * suggestion learnings) for a known project.
	 */
	getObservationProjection(projectId: string): Promise<ObservationProjection>;
}

/** Bounded excerpt of one bound log artifact, read-only from live storage. */
export interface LiveLogExcerpt {
	sha256: string;
	totalLines: number;
	hasMore: boolean;
	lines: string[];
}

/** Bound log excerpts per recorded verification run id. */
export interface LiveRunLogs {
	stdout?: LiveLogExcerpt;
	stderr?: LiveLogExcerpt;
}

/**
 * Plan 11.4 product observations, read from the real observation store
 * (`packages/runtime/src/project/observations.ts`) via the same service
 * path as every other live view. A found project always carries its
 * derived projection (possibly empty — explicit empty state, never
 * invented entries); a missing project carries the absence marker because
 * nothing is known, not because rendering is unwired.
 */
export type LiveObservationsState =
	| { available: true; observations: Observation[]; eligible: Observation[]; suggestions: string[] }
	| { available: false };

const LOG_EXCERPT_LINES = 20;

export interface LiveWorkbenchViews {
	projectId: string;
	found: boolean;
	revision: number | undefined;
	eventCount: number;
	overview: ProjectOverviewView | undefined;
	plan: ProjectPlanView | undefined;
	work: ProjectWorkView | undefined;
	evidence: ProjectEvidenceView | undefined;
	/**
	 * Plan 10.3 detail, all read-only live state. Missing projects surface
	 * `undefined` brief/budget and empty collections — never invented data.
	 */
	brief: BriefRevision | undefined;
	decisions: Decision[];
	sources: SourceReference[];
	proposals: PlanProposal[];
	budget: ProjectBudgetView | undefined;
	previews: Record<string, RevisionImpactPreview>;
	/**
	 * Plan 10.4 work/evidence detail, all read-only live state. Runs are
	 * discovered from live RunStarted events and read back through getRun;
	 * assessments bind each milestone's latest verification digest to the
	 * current accepted revision; outcomes are the distinct-cause 09.6
	 * classification. Observations come from the real 11.4 observation
	 * store (empty projection until an observation is recorded).
	 */
	acceptedPlanRevision: number | undefined;
	runs: ProjectRunView[];
	verificationRuns: VerificationRun[];
	assessments: Record<string, MilestoneAssessment>;
	outcomes: Record<string, RunOutcome>;
	logExcerpts: Record<string, LiveRunLogs>;
	observations: LiveObservationsState;
}

/**
 * Load the four workbench views from live projections. Read-only: performs
 * no commands and changes no state. Sequential reads against a single
 * connection keep the load safe on one SQLite handle.
 */
export async function loadWorkbenchViews(
	source: LiveProjectSource,
	projectId: string,
	options: { artifactStore?: ArtifactStore } = {},
): Promise<LiveWorkbenchViews> {
	const snapshot = await source.getProject(projectId);
	if (snapshot === undefined) {
		// Unknown project: surface explicit unknown state. Reads stop here
		// because sibling service reads (notably getProjectEvents) throw
		// ProjectNotFoundError for missing ids instead of returning empty.
		return {
			projectId,
			found: false,
			revision: undefined,
			eventCount: 0,
			overview: undefined,
			plan: undefined,
			work: undefined,
			evidence: undefined,
			brief: undefined,
			decisions: [],
			sources: [],
			proposals: [],
			budget: undefined,
			previews: {},
			acceptedPlanRevision: undefined,
			runs: [],
			verificationRuns: [],
			assessments: {},
			outcomes: {},
			logExcerpts: {},
			observations: { available: false },
		};
	}
	const events = await source.getProjectEvents(projectId);
	const overview = await source.getProjectOverview(projectId);
	const plan = await source.getProjectPlan(projectId);
	const work = await source.getProjectWork(projectId);
	const evidence = await source.getProjectEvidence(
		projectId,
		options.artifactStore ? { artifactStore: options.artifactStore } : {},
	);
	// 10.3 detail reads: brief, decisions, sources, and full proposals come
	// from the snapshot already loaded above; the budget ledger view and one
	// impact preview per proposal come from their own read-only service
	// methods. Reads stay sequential against a single SQLite handle.
	const decisions = Object.values(snapshot.decisions).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
	const sources = Object.values(snapshot.sources).sort((a, b) => a.id.localeCompare(b.id));
	const proposals = Object.values(snapshot.proposals).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	const budget = await source.getBudgetView(projectId);
	const previews: Record<string, RevisionImpactPreview> = {};
	for (const proposal of proposals) {
		previews[proposal.id] = await source.previewRevision({
			projectId,
			proposalId: proposal.id,
		});
	}
	// 10.4 work/evidence reads: discover durable runs from live RunStarted
	// events (the store has no list-runs projection; event payloads carry
	// the run ids), then read each run, the recorded verification rows, one
	// 07 assessment per milestone with verification rows (bound to the
	// latest recorded candidate digest), and the distinct-cause outcome per
	// run. Reads stay sequential against a single SQLite handle.
	const runIds: string[] = [];
	for (const event of events) {
		if (event.type !== "RunStarted") continue;
		const runId = (event.payload as Record<string, unknown>).runId;
		if (typeof runId === "string" && runId && !runIds.includes(runId)) {
			runIds.push(runId);
		}
	}
	const runs: ProjectRunView[] = [];
	for (const runId of runIds) {
		runs.push(await source.getRun(projectId, runId));
	}
	const verificationRuns = await source.getVerificationRuns(projectId);
	const assessments: Record<string, MilestoneAssessment> = {};
	const byMilestone = new Map<string, VerificationRun[]>();
	for (const run of verificationRuns) {
		const list = byMilestone.get(run.request.milestoneId) ?? [];
		list.push(run);
		byMilestone.set(run.request.milestoneId, list);
	}
	for (const [milestoneId, rows] of byMilestone) {
		const latest = [...rows].sort((a, b) => {
			const timeA = new Date(a.startedAt).getTime();
			const timeB = new Date(b.startedAt).getTime();
			if (timeA !== timeB) return timeA - timeB;
			return a.request.attempt - b.request.attempt;
		})[rows.length - 1];
		if (!latest) continue;
		assessments[milestoneId] = await source.getMilestoneAssessment({
			projectId,
			milestoneId,
			candidateTreeDigest: latest.request.candidateTreeDigest,
			...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
		});
	}
	const outcomes: Record<string, RunOutcome> = {};
	for (const run of runs) {
		outcomes[run.id] = await source.getRunOutcome(projectId, run.id);
	}
	// 11.4 observations: real store data (or an explicit empty projection),
	// read through the same service path as every other live view.
	const observationProjection = await source.getObservationProjection(projectId);
	const observations: LiveObservationsState = {
		available: true,
		observations: observationProjection.active,
		eligible: observationProjection.eligible,
		suggestions: observationProjection.suggestions,
	};
	const logExcerpts: Record<string, LiveRunLogs> = {};
	if (options.artifactStore) {
		for (const run of verificationRuns) {
			const logs: LiveRunLogs = {};
			for (const side of ["stdout", "stderr"] as const) {
				const hash = side === "stdout" ? run.stdoutArtifactHash : run.stderrArtifactHash;
				if (!hash || !options.artifactStore.has(hash)) continue;
				const inspected = await options.artifactStore.inspect(hash, { limit: LOG_EXCERPT_LINES });
				logs[side] = {
					sha256: inspected.sha256,
					totalLines: inspected.totalLines,
					hasMore: inspected.hasMore,
					lines: inspected.lines,
				};
			}
			if (logs.stdout || logs.stderr) {
				logExcerpts[run.runId] = logs;
			}
		}
	}
	return {
		projectId,
		found: true,
		revision: snapshot.aggregateRevision,
		eventCount: events.length,
		overview,
		plan,
		work,
		evidence,
		brief: snapshot.brief,
		decisions,
		sources,
		proposals,
		budget,
		previews,
		acceptedPlanRevision: snapshot.acceptedPlanRevision,
		runs,
		verificationRuns,
		assessments,
		outcomes,
		logExcerpts,
		observations,
	};
}
