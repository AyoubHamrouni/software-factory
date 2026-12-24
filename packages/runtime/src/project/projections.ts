import type { ArtifactStore } from "../artifact-store.ts";
import type { VerificationRun } from "../verification/types.ts";
import type { Decision, ProjectLifecycle, ProjectSecurityRequirement, ProjectSnapshot, TaskLink } from "./types.ts";

export interface ProjectOverviewView {
	projectId: string;
	objective: string;
	lifecycle: ProjectLifecycle;
	aggregateRevision: number;
	acceptedPlanRevision: number;
	repositoryIdentity: string;
	activeMilestones: Array<{
		id: string;
		title: string;
		lifecycle: string;
		criterionCount: number;
	}>;
	blockersSummary: Array<{
		milestoneId: string;
		title: string;
		reason?: string;
	}>;
	latestDecisions: Decision[];
	updatedAt: string;
}

export interface ProjectPlanView {
	projectId: string;
	aggregateRevision: number;
	acceptedPlanRevision: number;
	brief?: ProjectSnapshot["brief"];
	milestones: Array<{
		id: string;
		title: string;
		lifecycle: string;
		acceptedScopeRevision: number;
		dependencies: string[];
		criteria: Array<{
			id: string;
			version: number;
			statement: string;
			evidenceClass: string;
			requiredAt: string;
		}>;
	}>;
	proposalsHistory: Array<{
		id: string;
		status: string;
		basedOnRevision: number;
		basedOnAcceptedPlanRevision?: number;
		rationale: string;
		proposer: string;
		createdAt: string;
	}>;
}

export interface ProjectWorkView {
	projectId: string;
	aggregateRevision: number;
	taskLinks: Array<{
		taskId: string;
		milestoneId?: string;
		taskRevision: number;
		disposition: string;
		declaredDependencies: string[];
		criteriaIds: string[];
	}>;
}

export interface ProjectEvidenceView {
	projectId: string;
	aggregateRevision: number;
	criteriaEvidence: Array<{
		milestoneId: string;
		criterionId: string;
		statement: string;
		evidenceClass: string;
		requiredAt: string;
		status: "satisfied" | "failed" | "inconclusive" | "stale" | "missing" | "unavailable";
		evidenceRunId?: string;
		stdoutArtifactHash?: string | null;
		stderrArtifactHash?: string | null;
		reason?: string;
		securityRequirement?: ProjectSecurityRequirement;
	}>;
}

/**
 * Pure projection computing the Overview view from ProjectSnapshot.
 */
export function projectOverviewProjection(project: ProjectSnapshot): ProjectOverviewView {
	const activeMilestones: ProjectOverviewView["activeMilestones"] = [];
	const blockersSummary: ProjectOverviewView["blockersSummary"] = [];

	for (const m of Object.values(project.milestones)) {
		if (
			m.lifecycle === "ready" ||
			m.lifecycle === "running" ||
			m.lifecycle === "blocked" ||
			m.lifecycle === "needs-approval"
		) {
			activeMilestones.push({
				id: m.id,
				title: m.title,
				lifecycle: m.lifecycle,
				criterionCount: m.criteria.length,
			});
		}
		if (m.lifecycle === "blocked") {
			blockersSummary.push({
				milestoneId: m.id,
				title: m.title,
			});
		}
	}

	const latestDecisions = Object.values(project.decisions)
		.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
		.slice(0, 10);

	return {
		projectId: project.id,
		objective: project.objective,
		lifecycle: project.lifecycle,
		aggregateRevision: project.aggregateRevision,
		acceptedPlanRevision: project.acceptedPlanRevision,
		repositoryIdentity: project.repositoryIdentity,
		activeMilestones,
		blockersSummary,
		latestDecisions,
		updatedAt: project.updatedAt,
	};
}

/**
 * Pure projection computing the Plan view from ProjectSnapshot.
 */
export function projectPlanProjection(project: ProjectSnapshot): ProjectPlanView {
	const milestones = Object.values(project.milestones).map((m) => ({
		id: m.id,
		title: m.title,
		lifecycle: m.lifecycle,
		acceptedScopeRevision: m.acceptedScopeRevision,
		dependencies: [...m.dependencies],
		criteria: m.criteria.map((c) => ({
			id: c.id,
			version: c.version,
			statement: c.statement,
			evidenceClass: c.evidenceClass,
			requiredAt: c.requiredAt,
		})),
	}));

	const proposalsHistory = Object.values(project.proposals)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.map((p) => ({
			id: p.id,
			status: p.status,
			basedOnRevision: p.basedOnRevision,
			basedOnAcceptedPlanRevision: p.basedOnAcceptedPlanRevision,
			rationale: p.rationale,
			proposer: p.proposer,
			createdAt: p.createdAt,
		}));

	return {
		projectId: project.id,
		aggregateRevision: project.aggregateRevision,
		acceptedPlanRevision: project.acceptedPlanRevision,
		brief: project.brief ? { ...project.brief } : undefined,
		milestones,
		proposalsHistory,
	};
}

/**
 * Pure projection computing the Work view from ProjectSnapshot and TaskLinks.
 */
export function projectWorkProjection(project: ProjectSnapshot, taskLinks?: TaskLink[]): ProjectWorkView {
	const links = taskLinks ?? Object.values(project.taskLinks);
	return {
		projectId: project.id,
		aggregateRevision: project.aggregateRevision,
		taskLinks: links.map((l) => ({
			taskId: l.taskId,
			milestoneId: l.milestoneId,
			taskRevision: l.taskRevision,
			disposition: l.disposition,
			declaredDependencies: [...l.declaredDependencies],
			criteriaIds: [...l.criteriaIds],
		})),
	};
}

/**
 * Pure projection computing the Evidence references view from ProjectSnapshot.
 * In Plan 06, unknown verification evidence displays as "unavailable".
 */
export function projectEvidenceProjection(
	project: ProjectSnapshot,
	runs?: VerificationRun[],
	artifactStore?: ArtifactStore,
): ProjectEvidenceView {
	const criteriaEvidence: ProjectEvidenceView["criteriaEvidence"] = [];

	for (const m of Object.values(project.milestones)) {
		for (const c of m.criteria) {
			const matchingRuns = (runs ?? []).filter(
				(r) =>
					r.request.projectId === project.id && r.request.milestoneId === m.id && r.request.criterionId === c.id,
			);

			if (matchingRuns.length === 0) {
				criteriaEvidence.push({
					milestoneId: m.id,
					criterionId: c.id,
					statement: c.statement,
					evidenceClass: c.evidenceClass,
					requiredAt: c.requiredAt,
					status: "unavailable",
					securityRequirement: c.securityRequirement,
				});
				continue;
			}

			// Sort by chronological time / attempt
			matchingRuns.sort((a, b) => {
				const timeA = new Date(a.startedAt).getTime();
				const timeB = new Date(b.startedAt).getTime();
				if (timeA !== timeB) return timeA - timeB;
				return a.request.attempt - b.request.attempt;
			});
			const latestRun = matchingRuns[matchingRuns.length - 1];

			let status: ProjectEvidenceView["criteriaEvidence"][number]["status"] = "unavailable";
			let reason: string | undefined;

			if (latestRun.request.acceptedPlanRevision !== project.acceptedPlanRevision) {
				status = "stale";
				reason = `Run bound to plan revision ${latestRun.request.acceptedPlanRevision}, current is ${project.acceptedPlanRevision}`;
			} else if (latestRun.request.criterionVersion !== c.version) {
				status = "stale";
				reason = `Run bound to criterion version ${latestRun.request.criterionVersion}, current is ${c.version}`;
			} else if (
				artifactStore &&
				((latestRun.stdoutArtifactHash && !artifactStore.has(latestRun.stdoutArtifactHash)) ||
					(latestRun.stderrArtifactHash && !artifactStore.has(latestRun.stderrArtifactHash)))
			) {
				status = "unavailable";
				reason = "Referenced artifact was deleted or revoked from store";
			} else if (
				c.evidenceClass !== "inspection" &&
				(latestRun.producerIdentity === "human-reviewer" || latestRun.producerIdentity === "inspection")
			) {
				status = "inconclusive";
				reason = `Inspection evidence cannot satisfy automated criterion '${c.id}'`;
			} else if (latestRun.status === "passed") {
				status = "satisfied";
			} else if (latestRun.status === "failed") {
				status = "failed";
			} else {
				status = "inconclusive";
			}

			criteriaEvidence.push({
				milestoneId: m.id,
				criterionId: c.id,
				statement: c.statement,
				evidenceClass: c.evidenceClass,
				requiredAt: c.requiredAt,
				status,
				evidenceRunId: latestRun.runId,
				stdoutArtifactHash: latestRun.stdoutArtifactHash,
				stderrArtifactHash: latestRun.stderrArtifactHash,
				reason,
				securityRequirement: c.securityRequirement,
			});
		}
	}

	return {
		projectId: project.id,
		aggregateRevision: project.aggregateRevision,
		criteriaEvidence,
	};
}
