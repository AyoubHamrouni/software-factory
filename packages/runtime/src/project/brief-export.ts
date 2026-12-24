import type { Decision, ProjectSnapshot } from "./types.ts";

export interface AcceptedBriefCriterion {
	id: string;
	milestoneId: string;
	version: number;
	statement: string;
	evidenceClass: string;
	requiredAt: string;
}

export interface AcceptedBriefDecision {
	id: string;
	action: string;
	actor: string;
	reason: string;
	scopeDigest: string;
	targetRevision: number;
	timestamp: string;
}

export interface AcceptedBrief {
	projectId: string;
	objective: string;
	lifecycle: string;
	aggregateRevision: number;
	acceptedPlanRevision: number;
	repositoryIdentity: string;
	briefVersion?: number;
	desiredOutcome?: string;
	constraints: string[];
	nonGoals: string[];
	unresolvedAssumptions: string[];
	criteria: AcceptedBriefCriterion[];
	decisions: AcceptedBriefDecision[];
	activeSources: Array<{ id: string; uri: string; digest: string; accessScope: string }>;
	exportedAt: string;
}

/**
 * Exports a concise accepted brief and decision history for task execution.
 * Derived purely from durable project state; never relies on a PM transcript.
 * A new constraint accepted into the brief appears here and must be consumed
 * by subsequent task context.
 */
export function exportAcceptedBrief(project: ProjectSnapshot): AcceptedBrief {
	const criteria: AcceptedBriefCriterion[] = [];
	for (const [milestoneId, m] of Object.entries(project.milestones)) {
		if (m.lifecycle === "cancelled") continue;
		for (const c of m.criteria) {
			criteria.push({
				id: c.id,
				milestoneId,
				version: c.version,
				statement: c.statement,
				evidenceClass: c.evidenceClass,
				requiredAt: c.requiredAt,
			});
		}
	}
	criteria.sort((a, b) => a.id.localeCompare(b.id) || a.milestoneId.localeCompare(b.milestoneId));

	const decisions: AcceptedBriefDecision[] = Object.values(project.decisions)
		.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
		.map((d: Decision) => ({
			id: d.id,
			action: d.action,
			actor: d.actor,
			reason: d.reason,
			scopeDigest: d.scopeDigest,
			targetRevision: d.targetRevision,
			timestamp: d.timestamp,
		}));

	const activeSources = Object.values(project.sources)
		.filter((s) => !s.revoked)
		.map((s) => ({ id: s.id, uri: s.uri, digest: s.digest, accessScope: s.accessScope }));

	return {
		projectId: project.id,
		objective: project.objective,
		lifecycle: project.lifecycle,
		aggregateRevision: project.aggregateRevision,
		acceptedPlanRevision: project.acceptedPlanRevision,
		repositoryIdentity: project.repositoryIdentity,
		briefVersion: project.brief?.version,
		desiredOutcome: project.brief?.desiredOutcome,
		constraints: project.brief?.constraints ? [...project.brief.constraints] : [],
		nonGoals: project.brief?.nonGoals ? [...project.brief.nonGoals] : [],
		unresolvedAssumptions: project.brief?.unresolvedAssumptions ? [...project.brief.unresolvedAssumptions] : [],
		criteria,
		decisions,
		activeSources,
		exportedAt: new Date().toISOString(),
	};
}
