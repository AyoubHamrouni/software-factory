import { createHash, randomUUID } from "node:crypto";
import type { ArtifactStore } from "../artifact-store.ts";
import type { SqliteConnection } from "../storage/sqlite.ts";
import {
	assessMilestone,
	isTrustedAutomatedProducer,
	type MilestoneAssessment,
	type VerificationExecutor,
	type VerificationRun,
	VerificationRunner,
} from "../verification/index.ts";
import {
	evaluateProjectApproval,
	type ProjectApprovalEvaluation,
	type ProjectApprovalEvaluationRequest,
} from "./approvals.ts";
import { type AcceptedBrief, exportAcceptedBrief } from "./brief-export.ts";
import type {
	BudgetAllocation,
	BudgetRefusalCode,
	BudgetReservation,
	BudgetSettlement,
	BudgetUsageRecord,
	ProjectBudgetView,
	RecordUsageInput,
} from "./budget.ts";
import {
	type DeliveryOutboxEntry,
	type DeliveryPackage,
	DeliveryService,
	type GitHubPrTransport,
	type LocalDeliveryResult,
} from "./delivery.ts";
import { previewRevision as computePreviewRevision, type RevisionImpactPreview } from "./impact.ts";
import {
	type AssessLearningInput,
	assessLearning as evaluateLearningAssessment,
	exportPrivacySafeLearningSummary,
	type LearningAssessment,
	type PrivacySafeLearningExport,
	proposeFollowUpFromLearning,
} from "./learning.ts";
import {
	buildObservationProjection,
	correctObservation as correctStoredObservation,
	getObservation as getStoredObservation,
	invalidateObservationProjection,
	listObservations as listStoredObservations,
	type Observation,
	type ObservationInput,
	type ObservationProjection,
	type RecordObservationResult,
	rebuildObservationProjections as rebuildStoredObservationProjections,
	recordObservation as recordStoredObservation,
} from "./observations.ts";
import {
	classifyRunOutcome,
	type OutcomeBudgetSignal,
	pinVerificationRunsToRevision,
	type RunOutcome,
} from "./outcomes.ts";
import {
	type ProjectEvidenceView,
	type ProjectOverviewView,
	type ProjectPlanView,
	type ProjectWorkView,
	projectEvidenceProjection,
	projectOverviewProjection,
	projectPlanProjection,
	projectWorkProjection,
} from "./projections.ts";
import { canonicalJsonStringify, computeProposalPayloadDigest } from "./proposal-digest.ts";
import type { WorkerRunView } from "./recovery.ts";
import type { ProjectRunView } from "./runs.ts";
import {
	CommandConflictError,
	IdempotencyConflictError,
	ProjectAlreadyExistsError,
	ProjectNotFoundError,
	ProjectStateError,
	ProjectStore,
	RevisionConflictError,
	ValidationError,
} from "./store.ts";
import type {
	BriefRevision,
	Criterion,
	CriterionEvidenceClass,
	CriterionPhase,
	Decision,
	DecisionAction,
	LinkTaskRequest,
	Milestone,
	PlanProposal,
	PlanProposalDelta,
	ProjectApproval,
	ProjectEvent,
	ProjectLifecycle,
	ProjectSecurityRequirement,
	ProjectSnapshot,
	ProposeRevisionInput,
	SourceReference,
	TaskLink,
} from "./types.ts";

export {
	CommandConflictError,
	type Decision,
	type DecisionAction,
	IdempotencyConflictError,
	type LinkTaskRequest,
	ProjectAlreadyExistsError,
	type ProjectEvidenceView,
	ProjectNotFoundError,
	type ProjectOverviewView,
	type ProjectPlanView,
	ProjectStateError,
	type ProjectWorkView,
	projectEvidenceProjection,
	projectOverviewProjection,
	projectPlanProjection,
	projectWorkProjection,
	RevisionConflictError,
	type SourceReference,
	type TaskLink,
	ValidationError,
};

export interface CreateProjectInput {
	id: string;
	ownerReference?: string;
	objective: string;
	repositoryIdentity?: string;
	policyReference?: string;
	brief?: BriefRevision;
	lifecycle?: ProjectLifecycle;
}

export interface ProjectCommandResult<TResult = unknown> {
	projectId: string;
	revision: number;
	eventIds: number[];
	result: TResult;
}

export interface ProjectSummary {
	id: string;
	objective?: string;
	lifecycle: ProjectLifecycle;
	aggregateRevision: number;
	createdAt: string;
	updatedAt: string;
}

const VALID_LIFECYCLES: ProjectLifecycle[] = ["draft", "active", "paused", "archived"];
const VALID_EVIDENCE_CLASSES: CriterionEvidenceClass[] = [
	"functional-check",
	"usability-observation",
	"product-impact",
	"inspection",
	"security-verification",
];
const VALID_CRITERION_PHASES: CriterionPhase[] = ["pre-execution", "in-flight", "completion", "post-delivery"];

export { type AcceptedBrief, canonicalJsonStringify, computeProposalPayloadDigest, exportAcceptedBrief };

export function validateProposalStructure(delta: PlanProposalDelta, current: ProjectSnapshot): void {
	if (delta.brief !== undefined) {
		if (typeof delta.brief !== "object" || delta.brief === null) {
			throw new ValidationError("proposedDelta.brief must be an object if provided");
		}
	}

	const proposedMilestoneIds = new Set<string>();

	if (delta.milestones !== undefined) {
		if (!Array.isArray(delta.milestones)) {
			throw new ValidationError("proposedDelta.milestones must be an array if provided");
		}

		for (const m of delta.milestones) {
			if (!m || typeof m !== "object") {
				throw new ValidationError("Milestone must be an object");
			}
			if (!m.id || typeof m.id !== "string" || !m.id.trim()) {
				throw new ValidationError("Milestone id is required and must be a non-empty string");
			}
			const mId = m.id.trim();
			if (proposedMilestoneIds.has(mId)) {
				throw new ValidationError(`Duplicate milestone ID '${mId}' in proposal`);
			}
			proposedMilestoneIds.add(mId);

			if (!m.title || typeof m.title !== "string" || !m.title.trim()) {
				throw new ValidationError(`Milestone '${mId}' title is required and must be a non-empty string`);
			}

			if (m.dependencies !== undefined && !Array.isArray(m.dependencies)) {
				throw new ValidationError(`Milestone '${mId}' dependencies must be an array if provided`);
			}

			if (m.criteria !== undefined) {
				if (!Array.isArray(m.criteria)) {
					throw new ValidationError(`Milestone '${mId}' criteria must be an array if provided`);
				}
				const milestoneCritIds = new Set<string>();
				for (const crit of m.criteria) {
					if (!crit || typeof crit !== "object") {
						throw new ValidationError(`Milestone '${mId}' criterion must be an object`);
					}
					if (!crit.id || typeof crit.id !== "string" || !crit.id.trim()) {
						throw new ValidationError(
							`Milestone '${mId}' criterion id is required and must be a non-empty string`,
						);
					}
					const cId = crit.id.trim();
					if (milestoneCritIds.has(cId)) {
						throw new ValidationError(`Duplicate criterion ID '${cId}' in milestone '${mId}'`);
					}
					milestoneCritIds.add(cId);

					if (!crit.statement || typeof crit.statement !== "string" || !crit.statement.trim()) {
						throw new ValidationError(`Criterion '${cId}' statement is required and must be a non-empty string`);
					}
					if (!VALID_EVIDENCE_CLASSES.includes(crit.evidenceClass)) {
						throw new ValidationError(
							`Criterion '${cId}' invalid evidenceClass '${crit.evidenceClass}'. Expected one of: ${VALID_EVIDENCE_CLASSES.join(", ")}`,
						);
					}
					if (!VALID_CRITERION_PHASES.includes(crit.requiredAt)) {
						throw new ValidationError(
							`Criterion '${cId}' invalid requiredAt '${crit.requiredAt}'. Expected one of: ${VALID_CRITERION_PHASES.join(", ")}`,
						);
					}

					if (crit.evidenceClass === "security-verification") {
						const secReq =
							crit.securityRequirement ??
							(crit.specification?.securityRequirement as ProjectSecurityRequirement | undefined);
						if (!secReq || typeof secReq !== "object") {
							throw new ValidationError(
								`Criterion '${cId}' with evidenceClass 'security-verification' requires a securityRequirement object`,
							);
						}
						if (secReq.schemaVersion !== 1) {
							throw new ValidationError(
								`Criterion '${cId}' securityRequirement schemaVersion must be 1, got '${secReq.schemaVersion}'`,
							);
						}
						const validProfiles = ["preview-secrets", "diff-only", "observed-execution"];
						if (!validProfiles.includes(secReq.profile)) {
							throw new ValidationError(
								`Criterion '${cId}' securityRequirement invalid profile '${secReq.profile}'. Expected one of: ${validProfiles.join(", ")}`,
							);
						}
						if (!secReq.policyDigest || typeof secReq.policyDigest !== "string" || !secReq.policyDigest.trim()) {
							throw new ValidationError(
								`Criterion '${cId}' securityRequirement policyDigest is required and must be a non-empty string`,
							);
						}
						if (!Array.isArray(secReq.requiredChecks) || secReq.requiredChecks.length === 0) {
							throw new ValidationError(
								`Criterion '${cId}' securityRequirement requiredChecks must be a non-empty array of check names`,
							);
						}
					}
				}
			}
		}
	}

	// Check against unauthorized security requirement downgrades
	for (const [mId, existingM] of Object.entries(current.milestones)) {
		const existingSecCrits = existingM.criteria.filter((c) => c.evidenceClass === "security-verification");
		if (existingSecCrits.length > 0) {
			const proposedM = delta.milestones?.find((m) => m.id.trim() === mId);
			if (proposedM) {
				for (const secCrit of existingSecCrits) {
					const inProposed = proposedM.criteria.find((c) => c.id === secCrit.id);
					if (!inProposed) {
						throw new ValidationError(
							`Cannot drop accepted security criterion '${secCrit.id}' from milestone '${mId}': downgrades are forbidden`,
						);
					}
					const existingReq =
						secCrit.securityRequirement ??
						(secCrit.specification?.securityRequirement as ProjectSecurityRequirement | undefined);
					const proposedReq =
						inProposed.securityRequirement ??
						(inProposed.specification?.securityRequirement as ProjectSecurityRequirement | undefined);
					if (existingReq && proposedReq) {
						if (existingReq.profile === "observed-execution" && proposedReq.profile !== "observed-execution") {
							throw new ValidationError(
								`Cannot downgrade security profile for criterion '${secCrit.id}' from '${existingReq.profile}' to '${proposedReq.profile}'`,
							);
						}
						for (const reqCheck of existingReq.requiredChecks) {
							if (!proposedReq.requiredChecks.includes(reqCheck)) {
								throw new ValidationError(
									`Cannot remove required security check '${reqCheck}' from accepted criterion '${secCrit.id}'`,
								);
							}
						}
					}
				}
			}
			if (delta.removedCriterionIds?.some((id) => existingSecCrits.some((c) => c.id === id))) {
				throw new ValidationError("Cannot remove accepted security criteria: security downgrades are forbidden");
			}
		}
	}

	// Determine active milestones in project scope
	const activeMilestones = new Map<string, Milestone>();
	for (const [id, m] of Object.entries(current.milestones)) {
		if (delta.removedMilestoneIds?.includes(id)) continue;
		if (m.lifecycle === "cancelled") continue;
		activeMilestones.set(id, m);
	}
	for (const m of delta.milestones ?? []) {
		const mId = m.id.trim();
		if (delta.removedMilestoneIds?.includes(mId)) continue;
		activeMilestones.set(mId, m);
	}

	// Check project scope criterion uniqueness across all active milestones
	const criterionToMilestone = new Map<string, string>();
	for (const [mId, m] of activeMilestones.entries()) {
		let criteria = m.criteria ?? [];
		if (delta.removedCriterionIds) {
			criteria = criteria.filter((c) => !delta.removedCriterionIds?.includes(c.id));
		}
		for (const crit of criteria) {
			const cId = crit.id.trim();
			const existingMilestoneId = criterionToMilestone.get(cId);
			if (existingMilestoneId && existingMilestoneId !== mId) {
				throw new ValidationError(
					`Duplicate criterion ID '${cId}' across milestones (found in milestone '${existingMilestoneId}' and '${mId}')`,
				);
			}
			criterionToMilestone.set(cId, mId);
		}
	}

	// Check delta.criteria if present
	if (delta.criteria !== undefined) {
		if (!Array.isArray(delta.criteria)) {
			throw new ValidationError("proposedDelta.criteria must be an array if provided");
		}
		const deltaCritIds = new Set<string>();
		for (const crit of delta.criteria) {
			if (!crit || typeof crit !== "object") {
				throw new ValidationError("Criterion must be an object");
			}
			if (!crit.id || typeof crit.id !== "string" || !crit.id.trim()) {
				throw new ValidationError("Criterion id is required and must be a non-empty string");
			}
			const cId = crit.id.trim();
			if (deltaCritIds.has(cId)) {
				throw new ValidationError(`Duplicate criterion ID '${cId}' in proposedDelta.criteria`);
			}
			deltaCritIds.add(cId);
			if (!criterionToMilestone.has(cId)) {
				throw new ValidationError(
					`Criterion '${cId}' in proposedDelta.criteria does not belong to any active milestone`,
				);
			}
		}
	}

	// Milestone dependency validity
	const activeMilestoneIds = new Set(activeMilestones.keys());
	for (const [mId, m] of activeMilestones.entries()) {
		const deps = m.dependencies ?? [];
		for (const dep of deps) {
			const depId = dep.trim();
			if (depId === mId) {
				throw new ValidationError(`Milestone '${mId}' cannot depend on itself (dependency cycle)`);
			}
			if (!activeMilestoneIds.has(depId)) {
				throw new ValidationError(
					`Milestone '${mId}' has invalid dependency '${depId}': milestone does not exist or was removed`,
				);
			}
		}
	}

	// Milestone acyclicity check (cycle detection using 3-state DFS)
	const UNVISITED = 0;
	const VISITING = 1;
	const VISITED = 2;
	const states = new Map<string, number>();
	for (const id of activeMilestoneIds) {
		states.set(id, UNVISITED);
	}

	function dfs(node: string, path: string[]): void {
		states.set(node, VISITING);
		path.push(node);
		const nodeDeps = activeMilestones.get(node)?.dependencies ?? [];
		for (const dep of nodeDeps) {
			const depId = dep.trim();
			const depState = states.get(depId);
			if (depState === VISITING) {
				const cycleStartIndex = path.indexOf(depId);
				const cyclePath = [...path.slice(cycleStartIndex), depId].join(" -> ");
				throw new ValidationError(`Milestone dependency cycle detected: ${cyclePath}`);
			}
			if (depState === UNVISITED) {
				dfs(depId, path);
			}
		}
		path.pop();
		states.set(node, VISITED);
	}

	for (const id of activeMilestoneIds) {
		if (states.get(id) === UNVISITED) {
			dfs(id, []);
		}
	}
}

/**
 * Domain service exposing project lifecycle operations, commitment tracking, and event history.
 * Sits directly atop ProjectStore in the shared runtime SQLite database.
 */
export class ProjectService {
	readonly store: ProjectStore;

	constructor(store: ProjectStore) {
		this.store = store;
	}

	static async open(databasePath: string): Promise<ProjectService> {
		const store = await ProjectStore.open(databasePath);
		return new ProjectService(store);
	}

	static fromConnection(connection: SqliteConnection): ProjectService {
		const store = ProjectStore.fromConnection(connection);
		return new ProjectService(store);
	}

	close(): void {
		this.store.close();
	}

	/**
	 * Creates a new project.
	 * Requires an explicit absent-revision precondition (expectedRevision must be null).
	 */
	async createProject(request: {
		commandId: string;
		expectedRevision: null;
		actor: string;
		input: CreateProjectInput;
	}): Promise<ProjectCommandResult<ProjectSnapshot>> {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (request.expectedRevision !== null) {
			throw new ValidationError("expectedRevision must be null for project creation");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.input || typeof request.input !== "object") {
			throw new ValidationError("input is required and must be an object");
		}
		if (!request.input.id || typeof request.input.id !== "string" || !request.input.id.trim()) {
			throw new ValidationError("input.id is required and must be a non-empty string");
		}
		if (!request.input.objective || typeof request.input.objective !== "string" || !request.input.objective.trim()) {
			throw new ValidationError("input.objective is required and must be a non-empty string");
		}
		if (request.input.ownerReference !== undefined) {
			if (typeof request.input.ownerReference !== "string" || !request.input.ownerReference.trim()) {
				throw new ValidationError("input.ownerReference must be a non-empty string if provided");
			}
		}
		if (request.input.repositoryIdentity !== undefined) {
			if (typeof request.input.repositoryIdentity !== "string" || !request.input.repositoryIdentity.trim()) {
				throw new ValidationError("input.repositoryIdentity must be a non-empty string if provided");
			}
		}
		if (request.input.lifecycle !== undefined) {
			if (!VALID_LIFECYCLES.includes(request.input.lifecycle)) {
				throw new ValidationError(
					`Invalid project lifecycle '${request.input.lifecycle}'. Expected one of: ${VALID_LIFECYCLES.join(", ")}`,
				);
			}
		}
		if (request.input.brief !== undefined) {
			if (typeof request.input.brief !== "object" || request.input.brief === null) {
				throw new ValidationError("input.brief must be an object if provided");
			}
		}

		const ownerReference = request.input.ownerReference?.trim() || request.actor.trim();
		const repositoryIdentity = request.input.repositoryIdentity?.trim() || "local";

		const executionResult = this.store.createProject({
			commandId: request.commandId.trim(),
			expectedRevision: null,
			actor: request.actor.trim(),
			input: {
				id: request.input.id.trim(),
				ownerReference,
				objective: request.input.objective.trim(),
				repositoryIdentity,
				policyReference: request.input.policyReference,
				brief: request.input.brief,
				lifecycle: request.input.lifecycle,
			},
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Propose a revision to a project.
	 * Validates structure, references, criterion uniqueness, and milestone acyclicity.
	 */
	async proposeRevision(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		input: ProposeRevisionInput;
	}): Promise<ProjectCommandResult<PlanProposal>> {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.projectId || typeof request.projectId !== "string" || !request.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (!request.input || typeof request.input !== "object") {
			throw new ValidationError("input is required and must be an object");
		}
		if (request.input.basedOnRevision === undefined && request.input.basedOnAcceptedPlanRevision === undefined) {
			throw new ValidationError("input.basedOnRevision or input.basedOnAcceptedPlanRevision is required");
		}
		if (
			request.input.basedOnRevision !== undefined &&
			(typeof request.input.basedOnRevision !== "number" ||
				!Number.isInteger(request.input.basedOnRevision) ||
				request.input.basedOnRevision < 0)
		) {
			throw new ValidationError("input.basedOnRevision must be a non-negative integer if provided");
		}
		if (
			request.input.basedOnAcceptedPlanRevision !== undefined &&
			(typeof request.input.basedOnAcceptedPlanRevision !== "number" ||
				!Number.isInteger(request.input.basedOnAcceptedPlanRevision) ||
				request.input.basedOnAcceptedPlanRevision < 0)
		) {
			throw new ValidationError("input.basedOnAcceptedPlanRevision must be a non-negative integer if provided");
		}
		if (!request.input.rationale || typeof request.input.rationale !== "string" || !request.input.rationale.trim()) {
			throw new ValidationError("input.rationale is required and must be a non-empty string");
		}
		if (typeof request.input.proposedDelta !== "object" || request.input.proposedDelta === null) {
			throw new ValidationError("input.proposedDelta is required and must be an object");
		}

		// Check idempotency first before CAS or domain checks
		const existingCmd = this.store.getCommandResult<PlanProposal>(request.commandId.trim());
		if (existingCmd) {
			const expectedPayload = {
				projectId: request.projectId.trim(),
				expectedRevision: request.expectedRevision,
				input: request.input,
			};
			if (JSON.stringify(existingCmd.input) === JSON.stringify(expectedPayload)) {
				return {
					projectId: existingCmd.projectId,
					revision: existingCmd.revision,
					eventIds: existingCmd.eventIds,
					result: existingCmd.result,
				};
			}
			throw new CommandConflictError(
				`Command '${request.commandId.trim()}' already executed with different payload`,
			);
		}

		const current = this.store.getProject(request.projectId.trim());
		if (!current) {
			throw new ProjectNotFoundError(`Project '${request.projectId.trim()}' not found`);
		}

		if (current.aggregateRevision !== request.expectedRevision) {
			throw new RevisionConflictError(
				`Revision conflict for project '${request.projectId.trim()}': expected revision ${request.expectedRevision}, but current revision is ${current.aggregateRevision}`,
			);
		}

		if (
			request.input.basedOnAcceptedPlanRevision !== undefined &&
			request.input.basedOnAcceptedPlanRevision !== current.acceptedPlanRevision
		) {
			throw new ValidationError(
				`Proposal basedOnAcceptedPlanRevision (${request.input.basedOnAcceptedPlanRevision}) must match project accepted plan revision (${current.acceptedPlanRevision})`,
			);
		}

		if (
			request.input.basedOnRevision !== undefined &&
			request.input.basedOnRevision !== current.aggregateRevision &&
			request.input.basedOnRevision !== current.acceptedPlanRevision
		) {
			throw new ValidationError(
				`Proposal basedOnRevision (${request.input.basedOnRevision}) must match project aggregate revision (${current.aggregateRevision}) or accepted plan revision (${current.acceptedPlanRevision})`,
			);
		}

		const basedOnAcceptedPlanRevision =
			request.input.basedOnAcceptedPlanRevision !== undefined
				? request.input.basedOnAcceptedPlanRevision
				: current.acceptedPlanRevision;

		validateProposalStructure(request.input.proposedDelta, current);

		const proposalId = (request.input.id ?? request.input.proposalId)?.trim() || randomUUID();

		const proposal: PlanProposal = {
			id: proposalId,
			basedOnRevision: basedOnAcceptedPlanRevision,
			basedOnAcceptedPlanRevision,
			proposedDelta: request.input.proposedDelta,
			rationale: request.input.rationale.trim(),
			proposer: request.actor.trim(),
			payloadDigest: "",
			status: "proposed",
			createdAt: new Date().toISOString(),
			...(request.input.estimates !== undefined ? { estimates: request.input.estimates } : {}),
		};
		proposal.payloadDigest = computeProposalPayloadDigest(proposal);

		return this.store.proposeRevision({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			input: request.input,
			proposal,
		});
	}

	/**
	 * Accept a proposed revision to a project.
	 * Enforces CAS on aggregateRevision, checks proposal status and staleness.
	 */
	async acceptRevision(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		proposalId: string;
		expectedPayloadDigest?: string;
	}): Promise<ProjectCommandResult<ProjectSnapshot>> {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.projectId || typeof request.projectId !== "string" || !request.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (!request.proposalId || typeof request.proposalId !== "string" || !request.proposalId.trim()) {
			throw new ValidationError("proposalId is required and must be a non-empty string");
		}

		// Check idempotency first
		const existingCmd = this.store.getCommandResult<ProjectSnapshot>(request.commandId.trim());
		if (existingCmd) {
			const expectedPayload = {
				projectId: request.projectId.trim(),
				expectedRevision: request.expectedRevision,
				proposalId: request.proposalId.trim(),
				...(request.expectedPayloadDigest !== undefined
					? { expectedPayloadDigest: request.expectedPayloadDigest }
					: {}),
			};
			const legacyPayload = {
				projectId: request.projectId.trim(),
				expectedRevision: request.expectedRevision,
				proposalId: request.proposalId.trim(),
			};
			if (
				JSON.stringify(existingCmd.input) === JSON.stringify(expectedPayload) ||
				(request.expectedPayloadDigest !== undefined &&
					JSON.stringify(existingCmd.input) === JSON.stringify(legacyPayload))
			) {
				return {
					projectId: existingCmd.projectId,
					revision: existingCmd.revision,
					eventIds: existingCmd.eventIds,
					result: existingCmd.result,
				};
			}
			throw new CommandConflictError(
				`Command '${request.commandId.trim()}' already executed with different payload`,
			);
		}

		const current = this.store.getProject(request.projectId.trim());
		if (!current) {
			throw new ProjectNotFoundError(`Project '${request.projectId.trim()}' not found`);
		}

		if (current.aggregateRevision !== request.expectedRevision) {
			throw new RevisionConflictError(
				`Revision conflict for project '${request.projectId.trim()}': expected revision ${request.expectedRevision}, but current revision is ${current.aggregateRevision}`,
			);
		}

		const proposal = current.proposals[request.proposalId.trim()];
		if (!proposal) {
			throw new ValidationError(
				`Proposal '${request.proposalId.trim()}' not found for project '${request.projectId.trim()}'`,
			);
		}
		if (proposal.status !== "proposed") {
			throw new ValidationError(
				`Proposal '${request.proposalId.trim()}' cannot be accepted because its status is '${proposal.status}' (expected 'proposed')`,
			);
		}

		if (current.acceptedPlanRevision > proposal.basedOnRevision) {
			throw new RevisionConflictError(
				`Proposal '${request.proposalId.trim()}' is stale: based on revision ${proposal.basedOnRevision}, but current accepted plan revision is ${current.acceptedPlanRevision}. Recovery: rebase the proposal onto the current revision, re-preview the impact, then re-review before acceptance.`,
			);
		}

		// 08.5: recheck the exact proposal hash at acceptance (service-level
		// fast path; the store rechecks atomically inside the transaction).
		const recomputed = computeProposalPayloadDigest(proposal);
		if (recomputed !== proposal.payloadDigest) {
			throw new ValidationError(
				`Proposal '${request.proposalId.trim()}' payload digest mismatch: stored digest does not match recomputed hash over the exact diff being accepted`,
			);
		}
		if (request.expectedPayloadDigest !== undefined && request.expectedPayloadDigest !== proposal.payloadDigest) {
			throw new ValidationError(
				`Proposal '${request.proposalId.trim()}' payload digest mismatch: expected digest does not match the proposal hash covering the exact diff being accepted`,
			);
		}

		return this.store.acceptRevision({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			proposalId: request.proposalId.trim(),
			...(request.expectedPayloadDigest !== undefined
				? { expectedPayloadDigest: request.expectedPayloadDigest }
				: {}),
		});
	}

	/**
	 * Record a durable approval as a project event, committed before any
	 * effect it authorizes.
	 *
	 * The actor must be the authenticated owner identity supplied by local
	 * adapters; workers cannot mint it and a display-name string alone is
	 * never authority. Scope binds the operation payload digest, the
	 * candidate/plan revision, the actor, the expiry, and the policy, plus an
	 * explicit operations allowlist: scope acceptance never implies push,
	 * merge, deploy, or increased spending.
	 */
	async recordApproval(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		input: {
			id?: string;
			operationDigest: string;
			planRevision?: number;
			candidateRevision?: number;
			operations: string[];
			approved: boolean;
			reason?: string;
			policyReference?: string;
			expiresAt?: string;
		};
	}): Promise<ProjectCommandResult<ProjectApproval>> {
		if (!request.commandId?.trim()) throw new ValidationError("commandId is required");
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor?.trim()) {
			throw new ValidationError(
				"actor is required and must be the authenticated owner identity supplied by local adapters",
			);
		}
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.input || typeof request.input !== "object") {
			throw new ValidationError("input is required and must be an object");
		}
		if (!request.input.operationDigest?.trim()) {
			throw new ValidationError("input.operationDigest is required and must be a non-empty string");
		}
		if (!Array.isArray(request.input.operations) || request.input.operations.length === 0) {
			throw new ValidationError("input.operations must be a non-empty array of authorized operations");
		}
		for (const operation of request.input.operations) {
			if (typeof operation !== "string" || !operation.trim()) {
				throw new ValidationError("input.operations must contain only non-empty strings");
			}
		}
		if (request.input.planRevision === undefined && request.input.candidateRevision === undefined) {
			throw new ValidationError("input.planRevision or input.candidateRevision is required for revision binding");
		}
		for (const [field, value] of [
			["input.planRevision", request.input.planRevision],
			["input.candidateRevision", request.input.candidateRevision],
		] as const) {
			if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
				throw new ValidationError(`${field} must be a non-negative integer if provided`);
			}
		}
		if (typeof request.input.approved !== "boolean") {
			throw new ValidationError("input.approved is required and must be a boolean");
		}
		if (request.input.expiresAt !== undefined) {
			if (typeof request.input.expiresAt !== "string" || Number.isNaN(Date.parse(request.input.expiresAt))) {
				throw new ValidationError("input.expiresAt must be a valid timestamp if provided");
			}
		}

		const approval: ProjectApproval = {
			id: request.input.id?.trim() || randomUUID(),
			operationDigest: request.input.operationDigest.trim(),
			...(request.input.planRevision !== undefined ? { planRevision: request.input.planRevision } : {}),
			...(request.input.candidateRevision !== undefined
				? { candidateRevision: request.input.candidateRevision }
				: {}),
			actor: request.actor.trim(),
			operations: request.input.operations.map((operation) => operation.trim()),
			approved: request.input.approved,
			...(request.input.reason !== undefined ? { reason: request.input.reason } : {}),
			...(request.input.policyReference !== undefined ? { policyReference: request.input.policyReference } : {}),
			...(request.input.expiresAt !== undefined ? { expiresAt: request.input.expiresAt } : {}),
			recordedAt: new Date().toISOString(),
		};

		const executionResult = this.store.recordApproval({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			approval,
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * List durable approvals rehydrated from the project event log.
	 */
	async listApprovals(projectId: string): Promise<ProjectApproval[]> {
		if (!projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.getApprovals(projectId.trim());
	}

	/**
	 * Evaluate an operation against the rehydrated durable approvals.
	 *
	 * Pass the authenticated actor the evaluation is performed for: it must
	 * be the owner identity supplied by local adapters (workers cannot mint
	 * it, and a display-name string alone is never authority). When present,
	 * use of another actor's approval is rejected; enforcement callers
	 * should always pass it.
	 */
	async evaluateApproval(
		projectId: string,
		request: ProjectApprovalEvaluationRequest,
		now?: string | number | Date,
	): Promise<ProjectApprovalEvaluation> {
		if (!projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.operation?.trim()) throw new ValidationError("operation is required");
		if (!request.operationDigest?.trim()) throw new ValidationError("operationDigest is required");
		if (request.actor !== undefined && !request.actor.trim()) {
			throw new ValidationError("actor must be a non-empty authenticated owner identity if provided");
		}
		const approvals = this.store.getApprovals(projectId.trim());
		return evaluateProjectApproval(approvals, now === undefined ? request : { ...request, now });
	}

	/**
	 * Set the project budget allocation in integer minor units with a
	 * pricing-version reference.
	 */
	async allocateBudget(request: {
		actor: string;
		projectId: string;
		amountMinor: number;
		currency: string;
		pricingVersion: string;
	}): Promise<BudgetAllocation> {
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.allocateBudget({
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			amountMinor: request.amountMinor,
			currency: request.currency,
			pricingVersion: request.pricingVersion,
		});
	}

	/**
	 * Reserve budget transactionally before model/compute work. Refuses the
	 * reservation when no defensible upper bound fits the remaining
	 * allocation, accounting for requests already in flight.
	 */
	async reserveBudget(request: {
		actor: string;
		projectId: string;
		reservationId: string;
		upperBoundMinor?: number | null;
		operationDigest?: string;
	}): Promise<BudgetReservation> {
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.reservationId?.trim()) throw new ValidationError("reservationId is required");
		return this.store.reserveBudget({
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			reservationId: request.reservationId.trim(),
			upperBoundMinor: request.upperBoundMinor ?? null,
			...(request.operationDigest !== undefined ? { operationDigest: request.operationDigest } : {}),
		});
	}

	/**
	 * Record usage incrementally with a stable usage ID. Unknown cost stays
	 * unknown (never zero); failed attempts still record their cost.
	 */
	async recordUsage(request: RecordUsageInput): Promise<BudgetUsageRecord> {
		if (!request.usageId?.trim()) throw new ValidationError("usageId is required");
		if (!request.reservationId?.trim()) throw new ValidationError("reservationId is required");
		return this.store.recordUsage({
			usageId: request.usageId.trim(),
			reservationId: request.reservationId.trim(),
			...(request.amountMinor !== undefined ? { amountMinor: request.amountMinor } : {}),
			...(request.tokensInput !== undefined ? { tokensInput: request.tokensInput } : {}),
			...(request.tokensOutput !== undefined ? { tokensOutput: request.tokensOutput } : {}),
			...(request.elapsedMs !== undefined ? { elapsedMs: request.elapsedMs } : {}),
			outcome: request.outcome,
		});
	}

	/**
	 * Settle a reservation once; duplicate settlements return the original.
	 */
	async settleReservation(request: { actor: string; reservationId: string }): Promise<BudgetSettlement> {
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.reservationId?.trim()) throw new ValidationError("reservationId is required");
		return this.store.settleReservation({
			actor: request.actor.trim(),
			reservationId: request.reservationId.trim(),
		});
	}

	/**
	 * Reconcile interrupted reservations: free their bound without
	 * re-executing the work.
	 */
	async reconcileReservations(request: {
		actor: string;
		projectId: string;
		staleBefore: string;
	}): Promise<BudgetReservation[]> {
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.reconcileReservations({
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			staleBefore: request.staleBefore,
		});
	}

	/**
	 * Read the current budget view for a project.
	 */
	async getBudgetView(projectId: string): Promise<ProjectBudgetView> {
		if (!projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.getBudgetView(projectId.trim());
	}

	/**
	 * Start a durable serial run for a milestone.
	 *
	 * Attempt dispatch rows are persisted inside the same transaction as the
	 * RunStarted event, before any driver work. Only tasks with satisfied
	 * dependencies under the current accepted revision are dispatched; empty
	 * or cyclic work is refused. Budget writes (if any) happen outside this
	 * call, so callers must pass a fresh expectedRevision per command and
	 * never cache it across budget writes. Completion of the run never
	 * accepts the milestone; acceptance is a separate gate.
	 */
	async startMilestone(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		milestoneId: string;
		input?: {
			candidateBase?: string;
			reservationIds?: string[];
			pendingEffects?: Array<{ operation: string; operationDigest: string }>;
		};
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.milestoneId?.trim()) throw new ValidationError("milestoneId is required");
		const input = request.input ?? {};
		if (input.candidateBase !== undefined && !input.candidateBase.trim()) {
			throw new ValidationError("input.candidateBase must be a non-empty string if provided");
		}
		if (input.reservationIds !== undefined) {
			if (!Array.isArray(input.reservationIds)) {
				throw new ValidationError("input.reservationIds must be an array if provided");
			}
			for (const reservationId of input.reservationIds) {
				if (typeof reservationId !== "string" || !reservationId.trim()) {
					throw new ValidationError("input.reservationIds must contain only non-empty strings");
				}
			}
		}
		if (input.pendingEffects !== undefined) {
			if (!Array.isArray(input.pendingEffects)) {
				throw new ValidationError("input.pendingEffects must be an array if provided");
			}
			for (const effect of input.pendingEffects) {
				if (!effect || typeof effect.operation !== "string" || !effect.operation.trim()) {
					throw new ValidationError("pending effects must carry a non-empty operation");
				}
				if (!effect || typeof effect.operationDigest !== "string" || !effect.operationDigest.trim()) {
					throw new ValidationError("pending effects must carry a non-empty operationDigest");
				}
			}
		}
		const executionResult = this.store.startMilestoneRun({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			milestoneId: request.milestoneId.trim(),
			...(input.candidateBase !== undefined ? { candidateBase: input.candidateBase.trim() } : {}),
			...(input.reservationIds !== undefined ? { reservationIds: input.reservationIds.map((id) => id.trim()) } : {}),
			...(input.pendingEffects !== undefined
				? {
						pendingEffects: input.pendingEffects.map((effect) => ({
							operation: effect.operation.trim(),
							operationDigest: effect.operationDigest.trim(),
						})),
					}
				: {}),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Settle a dispatched attempt. The caller presents the fencing token it
	 * was dispatched under; a stale holder or a second driver settling a
	 * newer attempt is rejected without mutation.
	 */
	async settleAttempt(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		attemptId: string;
		fencingToken: number;
		outcome: "completed" | "failed" | "blocked";
		reason?: string;
		verificationRef?: string;
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		if (!request.attemptId?.trim()) throw new ValidationError("attemptId is required");
		if (!Number.isInteger(request.fencingToken) || request.fencingToken < 1) {
			throw new ValidationError("fencingToken is required and must be a positive integer");
		}
		if (!["completed", "failed", "blocked"].includes(request.outcome)) {
			throw new ValidationError("outcome must be 'completed', 'failed', or 'blocked'");
		}
		const executionResult = this.store.settleRunAttempt({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			runId: request.runId.trim(),
			attemptId: request.attemptId.trim(),
			fencingToken: request.fencingToken,
			outcome: request.outcome,
			...(request.reason !== undefined ? { reason: request.reason } : {}),
			...(request.verificationRef !== undefined ? { verificationRef: request.verificationRef } : {}),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Pause a running run. The fencing token is preserved across the pause.
	 */
	async pauseRun(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		const executionResult = this.store.pauseRun({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			runId: request.runId.trim(),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Resume a paused run under a new fencing epoch owned by the caller.
	 */
	async resumeRun(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		const executionResult = this.store.resumeRun({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			runId: request.runId.trim(),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Cancel a run. Open attempts are marked cancelled; completed work stays.
	 */
	async cancelRun(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		input?: { reason?: string };
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		const executionResult = this.store.cancelRun({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			runId: request.runId.trim(),
			...(request.input?.reason !== undefined ? { reason: request.input.reason } : {}),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Authorize a run pending effect against durable approvals. The actor is
	 * the authenticated owner identity supplied by local adapters (workers
	 * cannot mint it); cross-actor use of another actor's approval is denied.
	 * Without a matching bound approval the call fails closed.
	 */
	async approveOperation(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		operation: string;
	}): Promise<ProjectCommandResult<ProjectRunView>> {
		this.requireRunEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		if (!request.operation?.trim()) throw new ValidationError("operation is required");
		const executionResult = this.store.approveRunOperation({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			runId: request.runId.trim(),
			operation: request.operation.trim(),
		});
		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Read a durable run scoped to its owning project.
	 */
	async getRun(projectId: string, runId: string): Promise<ProjectRunView> {
		if (!projectId?.trim()) throw new ValidationError("projectId is required");
		if (!runId?.trim()) throw new ValidationError("runId is required");
		return this.store.getRunView(projectId.trim(), runId.trim());
	}

	/**
	 * Plan 09 (slice 09.6) actionable run outcome.
	 *
	 * Read-only surfacing over durable state (no mutation, no envelope):
	 * derives the blocking signals — pending-effect approval evaluation,
	 * budget exhaustion (or a caller-observed refusal), grant-less attempts,
	 * and the 07 assessment over revision-pinned verification rows — and
	 * classifies them into the distinct-cause taxonomy via
	 * {@link classifyRunOutcome}. Verification reads are pinned to the
	 * current accepted revision so late/stale rows can never satisfy current
	 * criteria; criteria always come from the current milestone snapshot, so
	 * callers cannot substitute a reduced scope to make the result pass
	 * (scope changes require a reviewed revision via propose/accept).
	 */
	async getRunOutcome(
		projectId: string,
		runId: string,
		options: { candidateTreeDigest?: string; observedBudgetRefusal?: BudgetRefusalCode } = {},
	): Promise<RunOutcome> {
		if (!projectId?.trim()) throw new ValidationError("projectId is required");
		if (!runId?.trim()) throw new ValidationError("runId is required");
		const trimmedProject = projectId.trim();
		const trimmedRun = runId.trim();
		const run = this.store.getRunView(trimmedProject, trimmedRun);
		const project = this.store.getProject(trimmedProject);
		if (!project) {
			throw new ProjectNotFoundError(`Project '${trimmedProject}' not found`);
		}
		const milestone = project.milestones[run.milestoneId];
		if (!milestone) {
			throw new ValidationError(`Milestone '${run.milestoneId}' not found in project '${trimmedProject}'`);
		}
		const currentRevision = project.acceptedPlanRevision;

		let approval: ProjectApprovalEvaluation | null = null;
		const pending = run.pendingEffects.find((effect) => effect.status !== "approved");
		if (pending) {
			const scope = {
				operation: pending.operation,
				operationDigest: pending.operationDigest,
				planRevision: run.acceptedRevision,
			};
			const unscoped = evaluateProjectApproval(Object.values(project.approvals ?? {}), scope);
			if (unscoped.approved) {
				const scoped = evaluateProjectApproval(Object.values(project.approvals ?? {}), {
					...scope,
					actor: run.leaseOwner,
				});
				approval = scoped.approved ? null : scoped;
			} else {
				approval = unscoped;
			}
		}

		let budgetRefusal: OutcomeBudgetSignal | null = null;
		if (options.observedBudgetRefusal !== undefined) {
			if (!["no-allocation", "unknown-upper-bound", "exceeds-available"].includes(options.observedBudgetRefusal)) {
				throw new ValidationError("observedBudgetRefusal must be a budget refusal code if provided");
			}
			budgetRefusal = { code: options.observedBudgetRefusal };
		} else {
			const budget = this.store.getBudgetView(trimmedProject);
			if (budget.allocationMinor !== null && budget.availableMinor !== null && budget.availableMinor <= 0) {
				budgetRefusal = {
					code: "exceeds-available",
					availableMinor: budget.availableMinor,
					requestedUpperBoundMinor: null,
				};
			}
		}

		const missingCredential = run.attempts.some((attempt) => attempt.grant === null || attempt.grant === undefined);

		const pinned = pinVerificationRunsToRevision(
			this.store.getVerificationRuns(trimmedProject, run.milestoneId),
			currentRevision,
		);
		let digest: string | null = null;
		if (options.candidateTreeDigest?.trim()) {
			digest = options.candidateTreeDigest.trim();
		} else if (pinned.length > 0) {
			digest = pinned[pinned.length - 1]?.request.candidateTreeDigest ?? null;
		}
		const assessment =
			digest === null
				? null
				: assessMilestone({
						projectId: trimmedProject,
						milestoneId: run.milestoneId,
						acceptedPlanRevision: currentRevision,
						candidateTreeDigest: digest,
						criteria: milestone.criteria,
						runs: pinned,
					});

		return classifyRunOutcome({
			run,
			currentRevision,
			criteria: milestone.criteria,
			assessment,
			approval,
			budgetRefusal,
			missingCredential,
		});
	}

	/**
	 * Plan 09 (slice 09.5) local worker runs: durable process records.
	 *
	 * The store owns the durable rows (mutation envelope + actor on every
	 * governance transition); process supervision (spawn, liveness, kill)
	 * lives in `LocalWorkerHost` (`recovery.ts`), which delegates here.
	 * `launchWorkerRun`/`replayWorkerRun` record the row only; the host
	 * spawns the child afterwards.
	 */
	async launchWorkerRun(request: {
		commandId: string;
		actor: string;
		projectId: string;
		milestoneId?: string;
		taskId?: string;
		attemptId?: string;
		runId?: string;
		logsPath: string;
		leaseTtlMs?: number;
	}): Promise<WorkerRunView> {
		this.requireWorkerEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.logsPath?.trim()) throw new ValidationError("logsPath is required");
		return this.store.launchWorkerRun({
			commandId: request.commandId.trim(),
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			...(request.milestoneId !== undefined ? { milestoneId: request.milestoneId } : {}),
			...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
			...(request.attemptId !== undefined ? { attemptId: request.attemptId } : {}),
			...(request.runId !== undefined ? { runId: request.runId } : {}),
			logsPath: request.logsPath.trim(),
			...(request.leaseTtlMs !== undefined ? { leaseTtlMs: request.leaseTtlMs } : {}),
		});
	}

	/**
	 * Replay work for a lane: expired leases reconcile first, then a live
	 * or unreconciled predecessor refuses. Returns a fresh durable run ID.
	 */
	async replayWorkerRun(request: {
		commandId: string;
		actor: string;
		projectId: string;
		milestoneId?: string;
		taskId?: string;
		attemptId?: string;
		logsPath?: string;
		logsDir?: string;
		leaseTtlMs?: number;
	}): Promise<WorkerRunView> {
		this.requireWorkerEnvelope(request);
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.replayWorkerRun({
			commandId: request.commandId.trim(),
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			...(request.milestoneId !== undefined ? { milestoneId: request.milestoneId } : {}),
			...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
			...(request.attemptId !== undefined ? { attemptId: request.attemptId } : {}),
			...(request.logsPath !== undefined ? { logsPath: request.logsPath } : {}),
			...(request.logsDir !== undefined ? { logsDir: request.logsDir } : {}),
			...(request.leaseTtlMs !== undefined ? { leaseTtlMs: request.leaseTtlMs } : {}),
		});
	}

	/** Read a durable worker run by ID (stable across process death). */
	async getWorkerRun(runId: string): Promise<WorkerRunView> {
		if (!runId?.trim()) throw new ValidationError("runId is required");
		return this.store.getWorkerRun(runId.trim());
	}

	/**
	 * Reattach by durable ID after any restart. Pass the observed PID
	 * liveness: a live worker adopts (`reattached`), a dead one moves to
	 * `needs-reconciliation` with logs retained. Never cancels.
	 */
	async reattachWorkerRun(request: { actor: string; runId: string; alive: boolean }): Promise<WorkerRunView> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		if (typeof request.alive !== "boolean") throw new ValidationError("alive is required");
		return this.store.reattachWorkerRun({
			actor: request.actor.trim(),
			runId: request.runId.trim(),
			alive: request.alive,
		});
	}

	/** Worker-originated heartbeat: renews the lease and adopts the PID. */
	async recordWorkerHeartbeat(request: { runId: string; pid?: number }): Promise<WorkerRunView> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		return this.store.recordWorkerHeartbeat({
			runId: request.runId.trim(),
			...(request.pid !== undefined ? { pid: request.pid } : {}),
		});
	}

	/**
	 * Settle a worker run. Results pinned to a stale accepted revision are
	 * refused: late results cannot complete newly changed criteria.
	 */
	async completeWorkerRun(request: {
		actor: string;
		runId: string;
		status: "completed" | "failed";
		result?: unknown;
	}): Promise<WorkerRunView> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		if (request.status !== "completed" && request.status !== "failed") {
			throw new ValidationError("status must be 'completed' or 'failed'");
		}
		return this.store.completeWorkerRun({
			actor: request.actor.trim(),
			runId: request.runId.trim(),
			status: request.status,
			...(request.result !== undefined ? { result: request.result } : {}),
		});
	}

	/** Explicit cancellation of a live or unreconciled worker run. */
	async cancelWorkerRun(request: { actor: string; runId: string; reason?: string }): Promise<WorkerRunView> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		return this.store.cancelWorkerRun({
			actor: request.actor.trim(),
			runId: request.runId.trim(),
			...(request.reason !== undefined ? { reason: request.reason } : {}),
		});
	}

	/** Reconcile an unreconciled run; its output and logs stay historical. */
	async reconcileWorkerRun(request: { actor: string; runId: string }): Promise<WorkerRunView> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.runId?.trim()) throw new ValidationError("runId is required");
		return this.store.reconcileWorkerRun({ actor: request.actor.trim(), runId: request.runId.trim() });
	}

	/** Sweep expired heartbeat leases to needs-reconciliation without re-executing. */
	async reconcileExpiredWorkerLeases(request: { actor: string; projectId: string }): Promise<WorkerRunView[]> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		return this.store.reconcileExpiredWorkerLeases({
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
		});
	}

	private requireWorkerEnvelope(request: { commandId?: string; actor?: string }): void {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError(
				"actor is required and must be the authenticated owner identity supplied by local adapters",
			);
		}
	}

	private requireRunEnvelope(request: { commandId?: string; expectedRevision?: number; actor?: string }): void {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError(
				"actor is required and must be the authenticated owner identity supplied by local adapters",
			);
		}
	}

	/**
	 * Exports a concise accepted brief and decision history for task execution.
	 * Derived from durable project state only; never relies on a PM transcript.
	 */
	async exportAcceptedBrief(projectId: string): Promise<AcceptedBrief> {
		if (!projectId || typeof projectId !== "string" || !projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		const project = await this.getProject(projectId.trim());
		if (!project) {
			throw new ProjectNotFoundError(`Project '${projectId.trim()}' not found`);
		}
		return exportAcceptedBrief(project);
	}

	/**
	 * Retrieve a project snapshot by its ID.
	 * Returns undefined if the project does not exist.
	 */
	async getProject(projectId: string): Promise<ProjectSnapshot | undefined> {
		if (!projectId || typeof projectId !== "string" || !projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		return this.store.getProject(projectId.trim());
	}

	/**
	 * List all known projects with summary fields.
	 */
	async listProjects(): Promise<
		Array<{
			id: string;
			objective?: string;
			lifecycle: ProjectLifecycle;
			aggregateRevision: number;
			createdAt: string;
			updatedAt: string;
		}>
	> {
		const snapshots = this.store.listProjects();
		return snapshots.map((s) => ({
			id: s.id,
			objective: s.objective,
			lifecycle: s.lifecycle,
			aggregateRevision: s.aggregateRevision,
			createdAt: s.createdAt,
			updatedAt: s.updatedAt,
		}));
	}

	/**
	 * Get the full append-only event stream for a project.
	 * Throws ProjectNotFoundError if the project does not exist.
	 */
	async getProjectEvents(projectId: string): Promise<ProjectEvent[]> {
		if (!projectId || typeof projectId !== "string" || !projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		const project = this.store.getProject(projectId.trim());
		if (!project) {
			throw new ProjectNotFoundError(`Project '${projectId.trim()}' not found`);
		}
		return this.store.getEvents(projectId.trim());
	}

	/**
	 * Links an engineering task to a project.
	 * If taskId is omitted, creates a native task atomically in the same transaction.
	 * Enforces single owning project per task, validates milestone if specified.
	 */
	async linkTask(request: LinkTaskRequest): Promise<ProjectCommandResult<TaskLink>> {
		if (!request || typeof request !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.projectId || typeof request.projectId !== "string" || !request.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}

		if (request.milestoneId !== undefined) {
			if (typeof request.milestoneId !== "string" || !request.milestoneId.trim()) {
				throw new ValidationError("milestoneId must be a non-empty string if provided");
			}
		}

		if (request.taskId !== undefined) {
			if (typeof request.taskId !== "string" || !request.taskId.trim()) {
				throw new ValidationError("taskId must be a non-empty string if provided");
			}
		} else {
			if (!request.taskInput || typeof request.taskInput !== "object") {
				throw new ValidationError("taskInput is required when taskId is omitted");
			}
			if (
				!request.taskInput.workspaceCwd ||
				typeof request.taskInput.workspaceCwd !== "string" ||
				!request.taskInput.workspaceCwd.trim()
			) {
				throw new ValidationError("taskInput.workspaceCwd is required and must be a non-empty string");
			}
		}

		if (request.declaredDependencies !== undefined) {
			if (!Array.isArray(request.declaredDependencies)) {
				throw new ValidationError("declaredDependencies must be an array if provided");
			}
		}

		if (request.criteriaIds !== undefined) {
			if (!Array.isArray(request.criteriaIds)) {
				throw new ValidationError("criteriaIds must be an array if provided");
			}
		}

		const executionResult = this.store.linkTask({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			milestoneId: request.milestoneId?.trim(),
			taskId: request.taskId?.trim(),
			taskInput: request.taskInput
				? {
						objective: request.taskInput.objective?.trim(),
						workspaceCwd: request.taskInput.workspaceCwd.trim(),
						parentTaskId: request.taskInput.parentTaskId?.trim(),
					}
				: undefined,
			declaredDependencies: request.declaredDependencies,
			criteriaIds: request.criteriaIds,
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Record a durable decision on a project.
	 */
	async recordDecision(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		input: {
			id?: string;
			action: DecisionAction;
			reason: string;
			scopeDigest?: string;
			targetRevision?: number;
			supersedesDecisionId?: string;
		};
	}): Promise<ProjectCommandResult<Decision>> {
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.projectId || typeof request.projectId !== "string" || !request.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (!request.input || typeof request.input !== "object") {
			throw new ValidationError("input is required and must be an object");
		}
		if (!request.input.action || !["accepted", "rejected", "superseded"].includes(request.input.action)) {
			throw new ValidationError("input.action must be 'accepted', 'rejected', or 'superseded'");
		}
		if (!request.input.reason || typeof request.input.reason !== "string" || !request.input.reason.trim()) {
			throw new ValidationError("input.reason is required and must be a non-empty string");
		}

		const decisionId = request.input.id?.trim() || randomUUID();
		const decision: Decision = {
			id: decisionId,
			action: request.input.action,
			actor: request.actor.trim(),
			reason: request.input.reason.trim(),
			scopeDigest: request.input.scopeDigest?.trim() || "",
			targetRevision: request.input.targetRevision ?? request.expectedRevision,
			timestamp: new Date().toISOString(),
			supersedesDecisionId: request.input.supersedesDecisionId?.trim(),
		};

		const executionResult = this.store.recordDecision({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			decision,
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Transition project lifecycle (active, paused, archived).
	 */
	async setLifecycle(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		lifecycle: ProjectLifecycle;
	}): Promise<ProjectCommandResult<ProjectSnapshot>> {
		if (!request.commandId || typeof request.commandId !== "string" || !request.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor || typeof request.actor !== "string" || !request.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		if (!request.projectId || typeof request.projectId !== "string" || !request.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (!request.lifecycle || !["draft", "active", "paused", "archived"].includes(request.lifecycle)) {
			throw new ValidationError("lifecycle must be 'draft', 'active', 'paused', or 'archived'");
		}

		const executionResult = this.store.setLifecycle({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			lifecycle: request.lifecycle,
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Record a durable source reference (document, note, API specification).
	 * If text content is provided, it is persisted to ArtifactStore and bound by content hash.
	 */
	async recordSourceReference(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		input: {
			id?: string;
			uri: string;
			content?: string;
			digest?: string;
			provenance: string;
			accessScope: string;
			collectedAt?: string;
		};
		artifactStore?: ArtifactStore;
	}): Promise<ProjectCommandResult<SourceReference>> {
		if (!request.commandId?.trim()) throw new ValidationError("commandId is required");
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.input?.uri?.trim()) throw new ValidationError("uri is required");
		if (!request.input.provenance?.trim()) throw new ValidationError("provenance is required");
		if (!request.input.accessScope?.trim()) throw new ValidationError("accessScope is required");

		let digest = request.input.digest?.trim();
		let contentArtifactHash: string | undefined;
		if (request.input.content !== undefined) {
			if (!request.artifactStore) {
				const hash = createHash("sha256").update(request.input.content).digest("hex");
				digest = hash;
				contentArtifactHash = hash;
			} else {
				const ref = request.artifactStore.putText(request.input.content);
				digest = ref.sha256;
				contentArtifactHash = ref.sha256;
			}
		}

		if (!digest) {
			throw new ValidationError("digest or content is required for source reference");
		}

		const source: SourceReference = {
			id: request.input.id?.trim() || randomUUID(),
			uri: request.input.uri.trim(),
			digest,
			contentArtifactHash,
			provenance: request.input.provenance.trim(),
			accessScope: request.input.accessScope.trim(),
			collectedAt: request.input.collectedAt ?? new Date().toISOString(),
			revoked: false,
		};

		const executionResult = this.store.recordSourceReference({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			source,
			input: request.input,
		});

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Revoke a durable source reference.
	 */
	async revokeSourceReference(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		sourceId: string;
		reason?: string;
	}): Promise<ProjectCommandResult<SourceReference>> {
		if (!request.commandId?.trim()) throw new ValidationError("commandId is required");
		if (
			typeof request.expectedRevision !== "number" ||
			!Number.isInteger(request.expectedRevision) ||
			request.expectedRevision < 0
		) {
			throw new ValidationError("expectedRevision is required and must be a non-negative integer");
		}
		if (!request.actor?.trim()) throw new ValidationError("actor is required");
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.sourceId?.trim()) throw new ValidationError("sourceId is required");

		const executionResult = this.store.revokeSourceReference({
			commandId: request.commandId.trim(),
			expectedRevision: request.expectedRevision,
			actor: request.actor.trim(),
			projectId: request.projectId.trim(),
			sourceId: request.sourceId.trim(),
			reason: request.reason?.trim(),
		});
		invalidateObservationProjection(request.projectId);

		return {
			projectId: executionResult.projectId,
			revision: executionResult.revision,
			eventIds: executionResult.eventIds,
			result: executionResult.result,
		};
	}

	/**
	 * Get Overview projection for a project.
	 */
	async getProjectOverview(projectId: string): Promise<ProjectOverviewView | undefined> {
		const snapshot = await this.getProject(projectId);
		return snapshot ? projectOverviewProjection(snapshot) : undefined;
	}

	/**
	 * Get Plan projection for a project.
	 */
	async getProjectPlan(projectId: string): Promise<ProjectPlanView | undefined> {
		const snapshot = await this.getProject(projectId);
		return snapshot ? projectPlanProjection(snapshot) : undefined;
	}

	/**
	 * Get Work projection for a project.
	 */
	async getProjectWork(projectId: string): Promise<ProjectWorkView | undefined> {
		const snapshot = await this.getProject(projectId);
		return snapshot ? projectWorkProjection(snapshot) : undefined;
	}

	/**
	 * Get Evidence references projection for a project.
	 */
	async getProjectEvidence(
		projectId: string,
		options: { artifactStore?: ArtifactStore } = {},
	): Promise<ProjectEvidenceView | undefined> {
		const snapshot = await this.getProject(projectId);
		if (!snapshot) return undefined;
		const runs = await this.getVerificationRuns(projectId);
		return projectEvidenceProjection(snapshot, runs, options.artifactStore);
	}

	/**
	 * Verify a milestone by executing declared checks against candidate workspace.
	 */
	async verifyMilestone(request: {
		projectId: string;
		milestoneId: string;
		executor: VerificationExecutor;
		artifactStore: ArtifactStore;
		candidateWorkspaceDir: string;
		candidateTreeDigest?: string;
		authority?: string;
		securityVerifier?: (request: {
			projectId: string;
			milestoneId: string;
			criterion: Criterion;
			attempt: number;
			candidateRoot: string;
			candidateTreeDigest: string;
			acceptedPlanRevision: number;
		}) => Promise<VerificationRun>;
	}): Promise<MilestoneAssessment> {
		return VerificationRunner.verifyMilestone({
			projectId: request.projectId,
			milestoneId: request.milestoneId,
			executor: request.executor,
			artifactStore: request.artifactStore,
			projectStore: this.store,
			candidateWorkspaceDir: request.candidateWorkspaceDir,
			candidateTreeDigest: request.candidateTreeDigest,
			authority: request.authority,
			securityVerifier: request.securityVerifier,
		});
	}

	/**
	 * Record a verification run directly into the store.
	 */
	async recordVerificationRun(run: VerificationRun): Promise<void> {
		this.store.recordVerificationRun(run);
	}

	/**
	 * Ingest an external verification claim (from external tool, worker, or imported report).
	 * Public SDK/worker/report imports cannot choose a trusted producer by string.
	 * All external claims are marked supervised: false and cannot satisfy automated criteria.
	 */
	async ingestVerificationClaim(claim: VerificationRun): Promise<VerificationRun> {
		const isTrustedString = isTrustedAutomatedProducer(claim.producerIdentity);
		const sanitizedProducer = isTrustedString
			? `claim:${claim.producerIdentity}`
			: claim.producerIdentity || "untrusted";
		const claimRun: VerificationRun = {
			...claim,
			producerIdentity: sanitizedProducer,
			supervised: false,
		};
		this.store.recordVerificationRun(claimRun);
		return claimRun;
	}

	/**
	 * Get all verification runs for a project (optionally filtered by milestone).
	 */
	async getVerificationRuns(projectId: string, milestoneId?: string): Promise<VerificationRun[]> {
		return this.store.getVerificationRuns(projectId, milestoneId);
	}

	/**
	 * Assess a milestone against current state without executing new checks.
	 */
	async getMilestoneAssessment(request: {
		projectId: string;
		milestoneId: string;
		candidateTreeDigest: string;
		artifactStore?: ArtifactStore;
	}): Promise<MilestoneAssessment> {
		const project = await this.getProject(request.projectId);
		if (!project) {
			throw new ProjectNotFoundError(`Project '${request.projectId}' not found`);
		}
		const milestone = project.milestones[request.milestoneId];
		if (!milestone) {
			throw new ValidationError(`Milestone '${request.milestoneId}' not found in project '${request.projectId}'`);
		}
		const runs = await this.getVerificationRuns(request.projectId, request.milestoneId);
		return assessMilestone({
			projectId: request.projectId,
			milestoneId: request.milestoneId,
			acceptedPlanRevision: project.acceptedPlanRevision,
			candidateTreeDigest: request.candidateTreeDigest,
			criteria: milestone.criteria,
			runs,
			artifactStore: request.artifactStore,
		});
	}

	/**
	 * Record a human review for a milestone criterion.
	 * Inspection criteria can be satisfied by a human reviewer.
	 * Automated criteria will evaluate inspection evidence as inconclusive.
	 */
	async recordHumanReview(request: {
		commandId?: string;
		projectId: string;
		milestoneId: string;
		criterionId: string;
		reviewer: string;
		decision: "approved" | "rejected";
		notes?: string;
		candidateTreeDigest: string;
		taskId?: string;
	}): Promise<VerificationRun> {
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.milestoneId?.trim()) throw new ValidationError("milestoneId is required");
		if (!request.criterionId?.trim()) throw new ValidationError("criterionId is required");
		if (!request.reviewer?.trim()) throw new ValidationError("reviewer is required");
		if (!["approved", "rejected"].includes(request.decision)) {
			throw new ValidationError("decision must be 'approved' or 'rejected'");
		}
		if (!request.candidateTreeDigest?.trim()) {
			throw new ValidationError("candidateTreeDigest is required");
		}

		const project = await this.getProject(request.projectId);
		if (!project) throw new ProjectNotFoundError(`Project '${request.projectId}' not found`);

		const milestone = project.milestones[request.milestoneId];
		if (!milestone) {
			throw new ValidationError(`Milestone '${request.milestoneId}' not found in project '${request.projectId}'`);
		}

		const criterion = milestone.criteria.find((c) => c.id === request.criterionId);
		if (!criterion) {
			throw new ValidationError(
				`Criterion '${request.criterionId}' not found in milestone '${request.milestoneId}'`,
			);
		}

		const existingRuns = await this.getVerificationRuns(request.projectId, request.milestoneId);
		const criterionRuns = existingRuns.filter((r) => r.request.criterionId === request.criterionId);
		const attempt = criterionRuns.length + 1;

		const now = new Date().toISOString();
		const run: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: request.projectId,
				milestoneId: request.milestoneId,
				taskId: request.taskId?.trim() || "human-review",
				criterionId: request.criterionId,
				criterionVersion: criterion.version,
				acceptedPlanRevision: project.acceptedPlanRevision,
				candidateTreeDigest: request.candidateTreeDigest,
				verifierDigest: "human-review",
				command: "human-review",
				args: [request.reviewer, request.decision, ...(request.notes ? [request.notes] : [])],
				workingDirectory: "",
				environmentDescriptor: {},
				timeoutMs: 0,
				authority: "human-reviewer",
				attempt,
			},
			producerIdentity: "human-reviewer",
			status: request.decision === "approved" ? "passed" : "failed",
			exitCode: request.decision === "approved" ? 0 : 1,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: request.candidateTreeDigest,
			candidateDigestAfter: request.candidateTreeDigest,
			startedAt: now,
			completedAt: now,
			supervised: true,
		};

		this.store.recordVerificationRun(run);
		return run;
	}

	/**
	 * Plan 11 (slice 11.1) local delivery export.
	 *
	 * Builds a reviewable bundle + manifest from actual artifacts for a
	 * milestone (`project deliver <id> --milestone <id> --destination
	 * local`), refusing missing/stale/unsatisfied evidence and unapproved
	 * scope with actionable reasons. Preparation is recorded durably and
	 * separately from acceptance (see recordDeliveryAcceptance). Repeated
	 * exports of the same request return the same receipt.
	 */
	async prepareLocalDelivery(request: {
		commandId: string;
		actor: string;
		projectId: string;
		milestoneId: string;
		candidateWorkspaceDir?: string;
		candidateTreeDigest?: string;
		artifactStore: ArtifactStore;
		exportRoot: string;
		limitations?: string[];
	}): Promise<LocalDeliveryResult> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.artifactStore || typeof request.artifactStore !== "object") {
			throw new ValidationError("artifactStore is required");
		}
		if (typeof request.exportRoot !== "string" || !request.exportRoot.trim()) {
			throw new ValidationError("exportRoot is required and must be a non-empty string");
		}
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: request.exportRoot.trim() });
		return deliveries.prepareLocalDelivery({
			commandId: request.commandId,
			actor: request.actor,
			projectId: request.projectId,
			milestoneId: request.milestoneId,
			...(request.candidateWorkspaceDir !== undefined
				? { candidateWorkspaceDir: request.candidateWorkspaceDir }
				: {}),
			...(request.candidateTreeDigest !== undefined ? { candidateTreeDigest: request.candidateTreeDigest } : {}),
			artifactStore: request.artifactStore,
			exportRoot: request.exportRoot.trim(),
			...(request.limitations !== undefined ? { limitations: request.limitations } : {}),
		});
	}

	/**
	 * Records the owner's review decision on a prepared local delivery as
	 * a separate acceptance record. Never rewrites the preparation.
	 */
	async recordDeliveryAcceptance(request: {
		commandId: string;
		actor: string;
		receipt: string;
		reviewer: string;
		decision: "approved" | "rejected";
		notes?: string;
	}): Promise<DeliveryPackage> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		// Acceptance needs no export root, but the delivery service owns the
		// ledger: resolve any export root (the stored bundle path is absolute).
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.recordDeliveryAcceptance({
			commandId: request.commandId,
			actor: request.actor,
			receipt: request.receipt,
			reviewer: request.reviewer,
			decision: request.decision,
			...(request.notes !== undefined ? { notes: request.notes } : {}),
		});
	}

	/**
	 * Reads a prepared (and possibly accepted) delivery by receipt.
	 * Durable across service reopen.
	 */
	async getDelivery(receipt: string): Promise<DeliveryPackage | undefined> {
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.getDelivery(receipt);
	}

	/**
	 * Plan 11 (slice 11.2) remote-delivery outbox.
	 *
	 * Persists a GitHub PR request for a prepared local delivery BEFORE any
	 * remote work, gated on explicit target configuration, the current
	 * candidate digest, and a standing or one-off scoped approval for
	 * operation `delivery.github-pr`. Uncertain effects are resolved by
	 * reconcileRemoteDelivery (query by marker), never by blind retry.
	 */
	async enqueueRemoteDelivery(request: {
		commandId: string;
		actor: string;
		receipt: string;
		repository: string;
		baseBranch: string;
		headBranch: string;
		candidateWorkspaceDir?: string;
		candidateTreeDigest?: string;
		title?: string;
	}): Promise<DeliveryOutboxEntry> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.enqueueRemoteDelivery({ ...request });
	}

	/**
	 * Attempts one remote send for a queued/sending outbox entry via the
	 * injected transport. The scoped approval is rechecked; uncertain
	 * outcomes persist as needs-reconciliation for reconcileRemoteDelivery.
	 */
	async attemptRemoteDelivery(request: {
		commandId: string;
		actor: string;
		outboxId: string;
		authToken: string;
		transport: GitHubPrTransport;
	}): Promise<DeliveryOutboxEntry> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.transport || typeof request.transport !== "object") {
			throw new ValidationError("transport is required");
		}
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.attemptRemoteDelivery({ ...request });
	}

	/**
	 * Resolves an uncertain outbox entry by querying the remote for the
	 * delivery marker: adopts an existing pull request (confirmed) or
	 * re-arms the entry while attempts remain.
	 */
	async reconcileRemoteDelivery(request: {
		commandId: string;
		actor: string;
		outboxId: string;
		transport: GitHubPrTransport;
	}): Promise<DeliveryOutboxEntry> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		if (!request.transport || typeof request.transport !== "object") {
			throw new ValidationError("transport is required");
		}
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.reconcileRemoteDelivery({ ...request });
	}

	/** Reads a durable outbox entry by ID. Stable across service reopen. */
	async getRemoteDelivery(outboxId: string): Promise<DeliveryOutboxEntry | undefined> {
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.getRemoteDelivery(outboxId);
	}

	/** Lists durable outbox entries for a local preparation receipt, oldest first. */
	async listRemoteDeliveries(receipt: string): Promise<DeliveryOutboxEntry[]> {
		const deliveries = new DeliveryService({ projectStore: this.store, exportRoot: "." });
		return deliveries.listRemoteDeliveries(receipt);
	}

	/**
	 * Plan 11 (slice 11.4) observation lifecycle.
	 *
	 * Records supplied feedback/measurements as durable observations
	 * (`project observe <id> --input <json>`), corrects by supersede, and
	 * reads revocation-cascaded projections. Observing never creates
	 * proposals, decisions, or approvals: learnings stay suggestions until
	 * accepted through 08 (11.5 builds that bridge).
	 */
	async recordObservation(request: {
		commandId: string;
		actor: string;
		projectId: string;
		observation: ObservationInput;
	}): Promise<RecordObservationResult> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		return recordStoredObservation({
			commandId: request.commandId,
			actor: request.actor,
			projectId: request.projectId,
			projectStore: this.store,
			observation: request.observation,
		});
	}

	/** Records an explicit correction: a new row superseding the prior id; history preserved. */
	async correctObservation(request: {
		commandId: string;
		actor: string;
		projectId: string;
		observationId: string;
		observation: ObservationInput;
	}): Promise<RecordObservationResult> {
		if (!request || typeof request !== "object") throw new ValidationError("request is required");
		return correctStoredObservation({
			commandId: request.commandId,
			actor: request.actor,
			projectId: request.projectId,
			projectStore: this.store,
			observationId: request.observationId,
			observation: request.observation,
		});
	}

	/** Reads one observation by id, with the durable supersede pointer overlaid. */
	async getObservation(observationId: string): Promise<Observation | undefined> {
		return getStoredObservation(this.store, observationId);
	}

	/** Lists every observation row for a project, oldest first. */
	async listObservations(projectId: string): Promise<Observation[]> {
		return listStoredObservations(this.store, projectId);
	}

	/** Builds the derived observation projection (revocation cascaded, suggestions carried). */
	async getObservationProjection(projectId: string): Promise<ObservationProjection> {
		return buildObservationProjection({ projectStore: this.store, projectId });
	}

	/** Discards the derived observation index and rebuilds it from durable rows (identical). */
	async rebuildObservationProjections(projectId: string): Promise<ObservationProjection> {
		return rebuildStoredObservationProjections({ projectStore: this.store, projectId });
	}

	/** Evaluates learning assessment for a declared question and evidence window. */
	async assessLearning(request: Omit<AssessLearningInput, "projectStore">): Promise<LearningAssessment> {
		return evaluateLearningAssessment({
			...request,
			projectStore: this.store,
		});
	}

	/** Proposes a 08 revision based on a learning assessment. */
	async proposeFromLearning(request: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		assessment: LearningAssessment;
		action?: "stop" | "revise" | "proceed" | "investigate";
		targetMilestoneId?: string;
		targetCriterionId?: string;
		rationale?: string;
	}): Promise<ProjectCommandResult<PlanProposal>> {
		const project = await this.getProject(request.projectId);
		if (!project) throw new ProjectNotFoundError(`Project '${request.projectId}' not found`);
		const input = proposeFollowUpFromLearning({
			project,
			assessment: request.assessment,
			action: request.action,
			targetMilestoneId: request.targetMilestoneId,
			targetCriterionId: request.targetCriterionId,
			rationale: request.rationale,
		});
		return this.proposeRevision({
			commandId: request.commandId,
			expectedRevision: request.expectedRevision,
			actor: request.actor,
			projectId: request.projectId,
			input,
		});
	}

	/** Exports a privacy-safe learning summary according to targetScope. */
	exportPrivacySafeLearningSummary(assessment: LearningAssessment, targetScope: string): PrivacySafeLearningExport {
		return exportPrivacySafeLearningSummary(assessment, targetScope, this.store);
	}

	/**
	 * Computes a detailed impact preview for a proposal.
	 * Analyzes added/dropped/kept milestones and criteria, evidence invalidations, and budget deltas.
	 */
	async previewRevision(request: { projectId: string; proposalId: string }): Promise<RevisionImpactPreview> {
		if (!request.projectId?.trim()) throw new ValidationError("projectId is required");
		if (!request.proposalId?.trim()) throw new ValidationError("proposalId is required");

		const project = await this.getProject(request.projectId.trim());
		if (!project) throw new ProjectNotFoundError(`Project '${request.projectId.trim()}' not found`);

		const runs = await this.getVerificationRuns(request.projectId.trim());
		return computePreviewRevision(project, request.proposalId.trim(), { verificationRuns: runs });
	}
}
