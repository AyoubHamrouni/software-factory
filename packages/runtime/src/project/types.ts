export type ProjectLifecycle = "draft" | "active" | "paused" | "archived";
export type ProposalStatus = "proposed" | "accepted" | "rejected";
export type MilestoneLifecycle =
	| "draft"
	| "ready"
	| "running"
	| "blocked"
	| "needs-approval"
	| "review-ready"
	| "accepted"
	| "cancelled";

import type { SecurityFindingSeverity, SecurityProfile } from "../verification/security/types.ts";

export type CriterionEvidenceClass =
	| "functional-check"
	| "usability-observation"
	| "product-impact"
	| "inspection"
	| "security-verification";
export type CriterionPhase = "pre-execution" | "in-flight" | "completion" | "post-delivery";
export type DecisionAction = "accepted" | "rejected" | "superseded";

export interface ProjectSecurityRequirement {
	schemaVersion: 1;
	profile: SecurityProfile;
	policyDigest: string;
	toolchainDigest?: string;
	requiredChecks: string[];
	requiredSurfaces?: string[];
	blockingSeverities?: SecurityFindingSeverity[];
}

export interface Project {
	id: string;
	ownerReference: string;
	objective: string;
	lifecycle: ProjectLifecycle;
	aggregateRevision: number;
	acceptedPlanRevision: number;
	repositoryIdentity: string;
	policyReference?: string;
	createdAt: string;
	updatedAt: string;
}

export interface BriefRevision {
	version: number;
	objective: string;
	audienceProblem?: string;
	desiredOutcome?: string;
	constraints: string[];
	nonGoals: string[];
	unresolvedAssumptions: string[];
	proposer: string;
	createdAt: string;
}

export interface Criterion {
	id: string;
	version: number;
	statement: string;
	evidenceClass: CriterionEvidenceClass;
	requiredAt: CriterionPhase;
	specification?: Record<string, unknown>;
	securityRequirement?: ProjectSecurityRequirement;
}

export interface Milestone {
	id: string;
	title: string;
	acceptedScopeRevision: number;
	criteria: Criterion[];
	dependencies: string[];
	budgetAllocation?: {
		currency?: string;
		amount?: number;
		tokens?: number;
		wallTimeMs?: number;
	};
	lifecycle: MilestoneLifecycle;
}

export interface PlanProposalDelta {
	brief?: Partial<BriefRevision>;
	milestones?: Milestone[];
	criteria?: Criterion[];
	removedMilestoneIds?: string[];
	removedCriterionIds?: string[];
	/** Source IDs cited by this proposal; revoked citations invalidate acceptance eligibility. */
	sourceReferences?: string[];
}

export interface PlanProposal {
	id: string;
	basedOnRevision: number;
	basedOnAcceptedPlanRevision?: number;
	proposedDelta: PlanProposalDelta;
	rationale: string;
	proposer: string;
	payloadDigest: string;
	status: ProposalStatus;
	createdAt: string;
	estimates?: Record<string, unknown>;
}

export interface ProposeRevisionInput {
	id?: string;
	proposalId?: string;
	basedOnRevision?: number;
	basedOnAcceptedPlanRevision?: number;
	proposedDelta: PlanProposalDelta;
	rationale: string;
	estimates?: Record<string, unknown>;
}

export interface Decision {
	id: string;
	action: DecisionAction;
	actor: string;
	reason: string;
	scopeDigest: string;
	targetRevision: number;
	timestamp: string;
	supersedesDecisionId?: string;
}

/**
 * Plan 09 (slice 09.2) durable approval.
 *
 * Committed as a project event BEFORE any effect it authorizes. The approval
 * scope binds the operation payload digest, the candidate/plan revision, the
 * authenticated actor identity, an expiry, and the policy reference.
 *
 * The actor is the authenticated owner identity supplied by local adapters;
 * workers cannot mint it, and a display-name string alone is never authority.
 * The operations allowlist is explicit: scope acceptance never implies
 * push, merge, deploy, or increased spending.
 */
export interface ProjectApproval {
	id: string;
	operationDigest: string;
	planRevision?: number;
	candidateRevision?: number;
	actor: string;
	operations: string[];
	approved: boolean;
	reason?: string;
	policyReference?: string;
	expiresAt?: string;
	recordedAt: string;
}

export interface SourceReference {
	id: string;
	uri: string;
	digest: string;
	provenance: string;
	accessScope: string;
	collectedAt: string;
	revoked: boolean;
	contentArtifactHash?: string;
	revocationReason?: string;
}

export interface TaskLink {
	projectId: string;
	milestoneId?: string;
	taskRevision: number;
	taskId: string;
	declaredDependencies: string[];
	criteriaIds: string[];
	disposition: "active" | "completed" | "dropped" | "superseded";
}

export interface LinkTaskRequest {
	commandId: string;
	expectedRevision: number;
	actor: string;
	projectId: string;
	milestoneId?: string;
	taskId?: string;
	taskInput?: {
		objective?: string;
		workspaceCwd: string;
		parentTaskId?: string;
	};
	declaredDependencies?: string[];
	criteriaIds?: string[];
}

export type ProjectEventType =
	| "ProjectCreated"
	| "BriefUpdated"
	| "ProposalSubmitted"
	| "ProposalAccepted"
	| "ProposalRejected"
	| "DecisionRecorded"
	| "TaskLinked"
	| "ProjectLifecycleChanged"
	| "SourceReferenceRecorded"
	| "SourceReferenceRevoked"
	| "ApprovalRecorded"
	| "BudgetAllocated"
	| "BudgetReserved"
	| "BudgetUsageRecorded"
	| "BudgetSettled"
	| "BudgetReservationReleased"
	| "RunStarted"
	| "RunPaused"
	| "RunResumed"
	| "RunCancelled"
	| "RunAttemptSettled"
	| "RunEffectApproved"
	| "RunReconciled";

export interface ProjectEvent {
	sequence: number;
	projectId: string;
	type: ProjectEventType;
	idempotencyKey: string;
	payload: Record<string, unknown>;
	occurredAt: string;
}

export interface ProjectSnapshot extends Project {
	schemaVersion: 1;
	brief?: BriefRevision;
	milestones: Record<string, Milestone>;
	proposals: Record<string, PlanProposal>;
	decisions: Record<string, Decision>;
	sources: Record<string, SourceReference>;
	taskLinks: Record<string, TaskLink>;
	approvals?: Record<string, ProjectApproval>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Pure event reducer for projects. Rebuilds ProjectSnapshot from the append-only event stream.
 */
export function reduceProjectEvents(events: ProjectEvent[]): ProjectSnapshot | undefined {
	const sortedEvents = [...events].sort((a, b) => a.sequence - b.sequence);
	const created = sortedEvents.find((e) => e.type === "ProjectCreated");
	if (!created) return undefined;

	const { id, ownerReference, objective, repositoryIdentity } = created.payload;
	if (
		typeof id !== "string" ||
		typeof ownerReference !== "string" ||
		typeof objective !== "string" ||
		typeof repositoryIdentity !== "string"
	) {
		throw new Error("ProjectCreated event is incomplete");
	}

	const policyReference =
		typeof created.payload.policyReference === "string" ? created.payload.policyReference : undefined;
	const initialLifecycle =
		typeof created.payload.lifecycle === "string" ? (created.payload.lifecycle as ProjectLifecycle) : "draft";

	const initialBrief = isRecord(created.payload.brief)
		? (created.payload.brief as unknown as BriefRevision)
		: undefined;

	const snapshot: ProjectSnapshot = {
		schemaVersion: 1,
		id,
		ownerReference,
		objective: initialBrief?.objective ?? objective,
		lifecycle: initialLifecycle,
		aggregateRevision: created.sequence,
		acceptedPlanRevision: 0,
		repositoryIdentity,
		policyReference,
		createdAt: created.occurredAt,
		updatedAt: created.occurredAt,
		brief: initialBrief,
		milestones: {},
		proposals: {},
		decisions: {},
		sources: {},
		taskLinks: {},
		approvals: {},
	};

	for (const event of sortedEvents) {
		if (event.type === "BriefUpdated" && isRecord(event.payload.brief)) {
			const brief = event.payload.brief as unknown as BriefRevision;
			snapshot.brief = brief;
			if (typeof brief.objective === "string") {
				snapshot.objective = brief.objective;
			}
		} else if (event.type === "ProposalSubmitted" && isRecord(event.payload.proposal)) {
			const proposal = event.payload.proposal as unknown as PlanProposal;
			snapshot.proposals[proposal.id] = {
				...proposal,
				status: "proposed",
			};
		} else if (event.type === "ProposalAccepted" && typeof event.payload.proposalId === "string") {
			const proposal = snapshot.proposals[event.payload.proposalId];
			if (proposal) {
				proposal.status = "accepted";
				const newRevision =
					typeof event.payload.revision === "number" ? event.payload.revision : proposal.basedOnRevision + 1;
				snapshot.acceptedPlanRevision = newRevision;

				// draft -> active on first accepted scope
				if (snapshot.lifecycle === "draft") {
					snapshot.lifecycle = "active";
				}

				const delta = proposal.proposedDelta;
				if (delta) {
					if (delta.brief) {
						snapshot.brief = {
							version: delta.brief.version ?? newRevision,
							objective: delta.brief.objective ?? snapshot.objective,
							audienceProblem: delta.brief.audienceProblem ?? snapshot.brief?.audienceProblem,
							desiredOutcome: delta.brief.desiredOutcome ?? snapshot.brief?.desiredOutcome,
							constraints: delta.brief.constraints ?? snapshot.brief?.constraints ?? [],
							nonGoals: delta.brief.nonGoals ?? snapshot.brief?.nonGoals ?? [],
							unresolvedAssumptions:
								delta.brief.unresolvedAssumptions ?? snapshot.brief?.unresolvedAssumptions ?? [],
							proposer: delta.brief.proposer ?? proposal.proposer,
							createdAt: event.occurredAt,
						};
						if (snapshot.brief.objective) {
							snapshot.objective = snapshot.brief.objective;
						}
					}
					if (Array.isArray(delta.milestones)) {
						for (const m of delta.milestones) {
							const existing = snapshot.milestones[m.id];
							let targetLifecycle: MilestoneLifecycle = "ready";
							if (existing) {
								if (m.lifecycle && m.lifecycle !== "draft") {
									targetLifecycle = m.lifecycle;
								} else if (existing.lifecycle === "draft") {
									targetLifecycle = "ready";
								} else {
									targetLifecycle = existing.lifecycle;
								}
							} else {
								targetLifecycle = m.lifecycle && m.lifecycle !== "draft" ? m.lifecycle : "ready";
							}
							snapshot.milestones[m.id] = {
								...m,
								criteria: Array.isArray(m.criteria) ? m.criteria.map((c) => ({ ...c })) : [],
								dependencies: Array.isArray(m.dependencies) ? [...m.dependencies] : [],
								acceptedScopeRevision: newRevision,
								lifecycle: targetLifecycle,
							};
						}
					}
					if (Array.isArray(delta.removedMilestoneIds)) {
						for (const mId of delta.removedMilestoneIds) {
							if (snapshot.milestones[mId]) {
								snapshot.milestones[mId] = {
									...snapshot.milestones[mId],
									lifecycle: "cancelled",
								};
							}
						}
					}
					if (Array.isArray(delta.criteria)) {
						for (const c of delta.criteria) {
							for (const m of Object.values(snapshot.milestones)) {
								const idx = m.criteria.findIndex((cr) => cr.id === c.id);
								if (idx >= 0) {
									m.criteria[idx] = { ...c };
								}
							}
						}
					}
					if (Array.isArray(delta.removedCriterionIds)) {
						for (const cId of delta.removedCriterionIds) {
							for (const m of Object.values(snapshot.milestones)) {
								m.criteria = m.criteria.filter((cr) => cr.id !== cId);
							}
						}
					}
				}
			}
		} else if (event.type === "ProposalRejected" && typeof event.payload.proposalId === "string") {
			const proposal = snapshot.proposals[event.payload.proposalId];
			if (proposal) {
				proposal.status = "rejected";
			}
		} else if (event.type === "DecisionRecorded" && isRecord(event.payload.decision)) {
			const decision = event.payload.decision as unknown as Decision;
			snapshot.decisions[decision.id] = decision;
			if (decision.supersedesDecisionId && snapshot.decisions[decision.supersedesDecisionId]) {
				snapshot.decisions[decision.supersedesDecisionId] = {
					...snapshot.decisions[decision.supersedesDecisionId],
					action: "superseded",
				};
			}
		} else if (event.type === "TaskLinked" && isRecord(event.payload.taskLink)) {
			const taskLink = event.payload.taskLink as unknown as TaskLink;
			snapshot.taskLinks[taskLink.taskId] = taskLink;
		} else if (event.type === "ProjectLifecycleChanged" && typeof event.payload.lifecycle === "string") {
			snapshot.lifecycle = event.payload.lifecycle as ProjectLifecycle;
		} else if (event.type === "SourceReferenceRecorded" && isRecord(event.payload.source)) {
			const source = event.payload.source as unknown as SourceReference;
			snapshot.sources[source.id] = source;
		} else if (event.type === "SourceReferenceRevoked" && typeof event.payload.sourceId === "string") {
			const source = snapshot.sources[event.payload.sourceId];
			if (source) {
				snapshot.sources[event.payload.sourceId] = {
					...source,
					revoked: true,
					revocationReason:
						typeof event.payload.reason === "string" ? event.payload.reason : source.revocationReason,
				};
			}
		} else if (event.type === "ApprovalRecorded" && isRecord(event.payload.approval)) {
			const approval = event.payload.approval as unknown as ProjectApproval;
			if (typeof approval.id === "string" && approval.id) {
				snapshot.approvals ??= {};
				snapshot.approvals[approval.id] = approval;
			}
		}

		snapshot.aggregateRevision = event.sequence;
		snapshot.updatedAt = event.occurredAt;
	}

	return snapshot;
}
