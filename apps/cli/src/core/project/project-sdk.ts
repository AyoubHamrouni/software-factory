import { existsSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { InMemoryCredentialStore, uuidv7 } from "@engineering-runtime/providers";
import {
	ArtifactStore,
	type BriefRevision,
	buildSourceContext,
	CommandConflictError,
	type CreateProjectInput,
	type Criterion,
	computeWorkspaceTreeDigest,
	type Decision,
	type DecisionAction,
	type FeedbackImportResult,
	importFeedbackEvent,
	type LearningAssessment,
	type LinkTaskRequest,
	type Milestone,
	type MilestoneAssessment,
	normalizeFeedbackEvent,
	type Observation,
	type ObservationInput,
	type ObservationProjection,
	type PlanProposal,
	type PlanProposalDelta,
	ProjectAlreadyExistsError,
	type ProjectCommandResult,
	type ProjectEvent,
	type ProjectEvidenceView,
	type ProjectLifecycle,
	ProjectNotFoundError,
	type ProjectOverviewView,
	type ProjectPlanView,
	type ProjectService,
	type ProjectSnapshot,
	type ProjectSourceContext,
	ProjectStateError,
	type ProjectSummary,
	type ProjectWorkView,
	type ProposeRevisionInput,
	type RecordObservationResult,
	RevisionConflictError,
	type RevisionImpactPreview,
	ProjectService as RuntimeProjectService,
	type SourceReference,
	type TaskLink,
	ValidationError,
	type VerificationRun,
} from "@engineering-runtime/runtime";
import { getAgentDir } from "../../config.ts";
import {
	createGitHubPrHttpTransport,
	type GitHubCredentialReader,
	reconcileGitHubPrDelivery as reconcileGitHubPrEntry,
	requestGitHubPrDelivery as requestGitHubPrEntry,
	resolveGitHubToken,
	sendGitHubPrDelivery as sendGitHubPrEntry,
} from "../../integrations/github-delivery.ts";
import { SupervisedVerificationExecutor } from "./project-verification.ts";

export {
	CommandConflictError,
	ProjectAlreadyExistsError,
	ProjectNotFoundError,
	ProjectStateError,
	RevisionConflictError,
	ValidationError,
	type BriefRevision,
	type Criterion,
	type CreateProjectInput,
	type Decision,
	type DecisionAction,
	type Milestone,
	type PlanProposal,
	type PlanProposalDelta,
	type ProjectCommandResult,
	type ProjectEvent,
	type ProjectEvidenceView,
	type ProjectLifecycle,
	type ProjectOverviewView,
	type ProjectPlanView,
	type ProjectSnapshot,
	type ProjectSummary,
	type ProjectWorkView,
	type ProposeRevisionInput,
	type LinkTaskRequest,
	type TaskLink,
};

/**
 * Resolve the actor identity from local environment or local user info.
 * Adapter-authenticated; model output cannot supply this.
 */
export function resolveLocalActor(): string {
	const envActor =
		process.env.ENGINEERING_RUNTIME_ACTOR ?? process.env.USER ?? process.env.LOGNAME ?? process.env.USERNAME;
	if (envActor?.trim()) {
		return envActor.trim();
	}
	try {
		const info = userInfo();
		if (info.username?.trim()) {
			return info.username.trim();
		}
	} catch {
		// Environment fallback
	}
	return "local-user";
}

/**
 * Resolve the SQLite database path for projects, sharing the runtime task database boundary.
 */
export function resolveProjectDatabasePath(options?: { databasePath?: string; agentDir?: string }): string {
	if (options?.databasePath) {
		return options.databasePath;
	}
	const envDb = process.env.ENGINEERING_RUNTIME_DATABASE_PATH ?? process.env.ENGINEERING_RUNTIME_TASK_STORE_PATH;
	if (envDb) {
		return envDb;
	}
	const agentDir = options?.agentDir ?? getAgentDir();
	return join(agentDir, "tasks", "tasks.sqlite");
}

/**
 * Opens a ProjectService against the shared runtime database.
 */
export async function openProjectService(options?: {
	databasePath?: string;
	agentDir?: string;
}): Promise<ProjectService> {
	const dbPath = resolveProjectDatabasePath(options);
	const dir = dirname(dbPath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return RuntimeProjectService.open(dbPath);
}

export interface CreateProjectSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Create a new project via SDK.
 */
export async function createProject(
	input: CreateProjectInput,
	options: CreateProjectSdkOptions = {},
): Promise<ProjectCommandResult<ProjectSnapshot>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.createProject({
			commandId,
			expectedRevision: null,
			actor,
			input,
		});
	} finally {
		service.close();
	}
}

export interface ProposeRevisionSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Propose a revision to an existing project via SDK.
 */
export async function proposeRevision(
	projectId: string,
	expectedRevision: number,
	input: ProposeRevisionInput,
	options: ProposeRevisionSdkOptions = {},
): Promise<ProjectCommandResult<PlanProposal>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.proposeRevision({
			commandId,
			expectedRevision,
			actor,
			projectId,
			input,
		});
	} finally {
		service.close();
	}
}

export interface AcceptRevisionSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
	expectedPayloadDigest?: string;
}

/**
 * Accept a proposed revision to an existing project via SDK.
 * Pass expectedPayloadDigest to recheck the exact proposal hash at acceptance.
 */
export async function acceptRevision(
	projectId: string,
	proposalId: string,
	expectedRevision: number,
	options: AcceptRevisionSdkOptions = {},
): Promise<ProjectCommandResult<ProjectSnapshot>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.acceptRevision({
			commandId,
			expectedRevision,
			actor,
			projectId,
			proposalId,
			...(options.expectedPayloadDigest !== undefined
				? { expectedPayloadDigest: options.expectedPayloadDigest }
				: {}),
		});
	} finally {
		service.close();
	}
}

/**
 * Retrieve a project snapshot by its ID.
 */
export async function getProject(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectSnapshot | undefined> {
	const service = await openProjectService(options);
	try {
		return await service.getProject(projectId);
	} finally {
		service.close();
	}
}

/**
 * List all known projects.
 */
export async function listProjects(
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectSummary[]> {
	const service = await openProjectService(options);
	try {
		return await service.listProjects();
	} finally {
		service.close();
	}
}

/**
 * Get events for a specific project.
 */
export async function getProjectEvents(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectEvent[]> {
	const service = await openProjectService(options);
	try {
		return await service.getProjectEvents(projectId);
	} finally {
		service.close();
	}
}

export interface LinkTaskSdkOptions {
	expectedRevision: number;
	actor?: string;
	commandId?: string;
	milestoneId?: string;
	taskId?: string;
	taskInput?: {
		objective?: string;
		workspaceCwd: string;
		parentTaskId?: string;
	};
	declaredDependencies?: string[];
	criteriaIds?: string[];
	databasePath?: string;
	agentDir?: string;
}

/**
 * Link an engineering task to a project via SDK.
 */
export async function linkTask(
	projectId: string,
	options: LinkTaskSdkOptions,
): Promise<ProjectCommandResult<TaskLink>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.linkTask({
			commandId,
			expectedRevision: options.expectedRevision,
			actor,
			projectId,
			milestoneId: options.milestoneId,
			taskId: options.taskId,
			taskInput: options.taskInput,
			declaredDependencies: options.declaredDependencies,
			criteriaIds: options.criteriaIds,
		});
	} finally {
		service.close();
	}
}

export interface RecordDecisionSdkOptions {
	expectedRevision: number;
	actor?: string;
	commandId?: string;
	action: DecisionAction;
	reason: string;
	id?: string;
	scopeDigest?: string;
	targetRevision?: number;
	supersedesDecisionId?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Record a durable decision via SDK.
 */
export async function recordDecision(
	projectId: string,
	options: RecordDecisionSdkOptions,
): Promise<ProjectCommandResult<Decision>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.recordDecision({
			commandId,
			expectedRevision: options.expectedRevision,
			actor,
			projectId,
			input: {
				id: options.id,
				action: options.action,
				reason: options.reason,
				scopeDigest: options.scopeDigest,
				targetRevision: options.targetRevision,
				supersedesDecisionId: options.supersedesDecisionId,
			},
		});
	} finally {
		service.close();
	}
}

export interface SetLifecycleSdkOptions {
	expectedRevision: number;
	actor?: string;
	commandId?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Transition project lifecycle via SDK.
 */
export async function setLifecycle(
	projectId: string,
	lifecycle: ProjectLifecycle,
	options: SetLifecycleSdkOptions,
): Promise<ProjectCommandResult<ProjectSnapshot>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.setLifecycle({
			commandId,
			expectedRevision: options.expectedRevision,
			actor,
			projectId,
			lifecycle,
		});
	} finally {
		service.close();
	}
}

/**
 * Get project overview projection via SDK.
 */
export async function getProjectOverview(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectOverviewView | undefined> {
	const service = await openProjectService(options);
	try {
		return await service.getProjectOverview(projectId);
	} finally {
		service.close();
	}
}

/**
 * Get project plan projection via SDK.
 */
export async function getProjectPlan(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectPlanView | undefined> {
	const service = await openProjectService(options);
	try {
		return await service.getProjectPlan(projectId);
	} finally {
		service.close();
	}
}

/**
 * Get project work projection via SDK.
 */
export async function getProjectWork(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectWorkView | undefined> {
	const service = await openProjectService(options);
	try {
		return await service.getProjectWork(projectId);
	} finally {
		service.close();
	}
}

/**
 * Get project evidence projection via SDK.
 */
export async function getProjectEvidence(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<ProjectEvidenceView | undefined> {
	const service = await openProjectService(options);
	try {
		return await service.getProjectEvidence(projectId);
	} finally {
		service.close();
	}
}

export interface VerifyMilestoneSdkOptions {
	databasePath?: string;
	agentDir?: string;
	artifactDirectory?: string;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	authority?: string;
}

/**
 * Verify a project milestone by executing declared checks against candidate workspace.
 */
export async function verifyMilestone(
	projectId: string,
	milestoneId: string,
	options: VerifyMilestoneSdkOptions = {},
): Promise<MilestoneAssessment> {
	const service = await openProjectService(options);
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const artifactDir = options.artifactDirectory ?? join(agentDir, "artifacts");
		const artifactStore = new ArtifactStore(artifactDir);
		const executor = new SupervisedVerificationExecutor(artifactStore);
		const candidateDir = options.candidateWorkspaceDir ?? process.cwd();

		return await service.verifyMilestone({
			projectId,
			milestoneId,
			executor,
			artifactStore,
			candidateWorkspaceDir: candidateDir,
			candidateTreeDigest: options.candidateTreeDigest,
			authority: options.authority,
		});
	} finally {
		service.close();
	}
}

/**
 * Get recorded verification runs for a project or milestone.
 */
export async function getVerificationRuns(
	projectId: string,
	milestoneId?: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<VerificationRun[]> {
	const service = await openProjectService(options);
	try {
		return await service.getVerificationRuns(projectId, milestoneId);
	} finally {
		service.close();
	}
}

/**
 * Ingest an external verification claim (from external tool, worker, or imported report).
 * Untrusted external claims cannot choose a trusted host-supervised producer by string.
 */
export async function ingestVerificationClaim(
	projectId: string,
	claim: VerificationRun,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<VerificationRun> {
	if (claim.request?.projectId && claim.request.projectId !== projectId) {
		throw new ValidationError(
			`Claim project '${claim.request.projectId}' does not match expected project '${projectId}'`,
		);
	}
	const service = await openProjectService(options);
	try {
		return await service.ingestVerificationClaim(claim);
	} finally {
		service.close();
	}
}

/**
 * Assess a milestone without running new checks.
 */
export async function getMilestoneAssessment(
	projectId: string,
	milestoneId: string,
	candidateTreeDigest: string,
	options: { databasePath?: string; agentDir?: string; artifactDirectory?: string } = {},
): Promise<MilestoneAssessment> {
	const service = await openProjectService(options);
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const artifactDir = options.artifactDirectory ?? join(agentDir, "artifacts");
		const artifactStore = new ArtifactStore(artifactDir);
		return await service.getMilestoneAssessment({
			projectId,
			milestoneId,
			candidateTreeDigest,
			artifactStore,
		});
	} finally {
		service.close();
	}
}

/**
 * Record a human review for a milestone criterion via SDK.
 */
export async function recordHumanReview(
	projectId: string,
	milestoneId: string,
	criterionId: string,
	reviewer: string,
	decision: "approved" | "rejected",
	options: {
		commandId?: string;
		databasePath?: string;
		notes?: string;
		candidateTreeDigest?: string;
		candidateWorkspaceDir?: string;
	} = {},
): Promise<VerificationRun> {
	const service = await openProjectService(options);
	try {
		const digest =
			options.candidateTreeDigest ||
			(options.candidateWorkspaceDir ? computeWorkspaceTreeDigest(options.candidateWorkspaceDir) : "sha256:unknown");
		return await service.recordHumanReview({
			commandId: options.commandId,
			projectId,
			milestoneId,
			criterionId,
			reviewer,
			decision,
			notes: options.notes,
			candidateTreeDigest: digest,
		});
	} finally {
		service.close();
	}
}

/**
 * Record a source reference for a project via SDK.
 */
export async function recordSourceReference(
	projectId: string,
	input: {
		id?: string;
		uri: string;
		content?: string;
		digest?: string;
		provenance: string;
		accessScope: string;
		collectedAt?: string;
	},
	expectedRevision: number,
	options: {
		commandId?: string;
		actor?: string;
		databasePath?: string;
		agentDir?: string;
		artifactDirectory?: string;
	} = {},
): Promise<ProjectCommandResult<SourceReference>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		const agentDir = options.agentDir ?? getAgentDir();
		const artifactDir = options.artifactDirectory ?? join(agentDir, "artifacts");
		const artifactStore = new ArtifactStore(artifactDir);

		return await service.recordSourceReference({
			commandId,
			expectedRevision,
			actor,
			projectId,
			input,
			artifactStore,
		});
	} finally {
		service.close();
	}
}

/**
 * Revoke a source reference for a project via SDK.
 */
export async function revokeSourceReference(
	projectId: string,
	sourceId: string,
	expectedRevision: number,
	options: {
		reason?: string;
		commandId?: string;
		actor?: string;
		databasePath?: string;
		agentDir?: string;
	} = {},
): Promise<ProjectCommandResult<SourceReference>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();

		return await service.revokeSourceReference({
			commandId,
			expectedRevision,
			actor,
			projectId,
			sourceId,
			reason: options.reason,
		});
	} finally {
		service.close();
	}
}

/**
 * List sources for a project via SDK.
 */
export async function listSources(
	projectId: string,
	options: {
		includeRevoked?: boolean;
		databasePath?: string;
		agentDir?: string;
	} = {},
): Promise<SourceReference[]> {
	const service = await openProjectService(options);
	try {
		const project = await service.getProject(projectId);
		if (!project) return [];
		return Object.values(project.sources).filter((s) => options.includeRevoked || !s.revoked);
	} finally {
		service.close();
	}
}

/**
 * Get compiled source context for a project via SDK.
 */
export async function getSourceContext(
	projectId: string,
	options: {
		includeRevoked?: boolean;
		databasePath?: string;
		agentDir?: string;
		artifactDirectory?: string;
	} = {},
): Promise<ProjectSourceContext | undefined> {
	const service = await openProjectService(options);
	try {
		const project = await service.getProject(projectId);
		if (!project) return undefined;
		const agentDir = options.agentDir ?? getAgentDir();
		const artifactDir = options.artifactDirectory ?? join(agentDir, "artifacts");
		const artifactStore = new ArtifactStore(artifactDir);
		return buildSourceContext(project, { artifactStore, includeRevoked: options.includeRevoked });
	} finally {
		service.close();
	}
}

export {
	type PlanningReport,
	type PlanProjectOptions,
	type ProposedVsAcceptedAnalysis,
	planProject,
} from "./project-planner.ts";

export type { RevisionImpactPreview };

export type {
	AcceptedBrief,
	ProjectRunState,
	ProjectRunView,
	RunAttemptOutcome,
	RunAttemptState,
	RunAttemptView,
	RunPendingEffect,
	RunSuspendedTask,
} from "@engineering-runtime/runtime";

/**
 * Export a concise accepted brief and decision history for task execution.
 * Derived from durable project state only; never relies on a PM transcript.
 */
export async function exportAcceptedBrief(
	projectId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<import("@engineering-runtime/runtime").AcceptedBrief> {
	const service = await openProjectService(options);
	try {
		return await service.exportAcceptedBrief(projectId);
	} finally {
		service.close();
	}
}

/**
 * Preview impact and diff for a proposal against project aggregate history via SDK.
 */
export async function previewRevision(
	projectId: string,
	proposalId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<RevisionImpactPreview> {
	const service = await openProjectService(options);
	try {
		return await service.previewRevision({ projectId, proposalId });
	} finally {
		service.close();
	}
}

/**
 * Atomically proposes a revision and returns both the proposal result and the derived impact preview.
 */
export async function replanProject(
	projectId: string,
	input: ProposeRevisionInput,
	expectedRevision: number,
	options: ProposeRevisionSdkOptions = {},
): Promise<{
	proposal: ProjectCommandResult<PlanProposal>;
	impact: RevisionImpactPreview;
}> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		const normalizedInput: ProposeRevisionInput = {
			...input,
			basedOnRevision: input.basedOnRevision ?? input.basedOnAcceptedPlanRevision ?? expectedRevision,
		};
		const proposal = await service.proposeRevision({
			commandId,
			expectedRevision,
			actor,
			projectId,
			input: normalizedInput,
		});
		const impact = await service.previewRevision({
			projectId,
			proposalId: proposal.result.id,
		});
		return { proposal, impact };
	} finally {
		service.close();
	}
}

export interface StartMilestoneRunSdkOptions {
	commandId?: string;
	actor?: string;
	candidateBase?: string;
	reservationIds?: string[];
	pendingEffects?: Array<{ operation: string; operationDigest: string }>;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Start a durable serial run for a milestone via SDK.
 */
export async function startMilestoneRun(
	projectId: string,
	milestoneId: string,
	expectedRevision: number,
	options: StartMilestoneRunSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.startMilestone({
			commandId,
			expectedRevision,
			actor,
			projectId,
			milestoneId,
			input: {
				...(options.candidateBase !== undefined ? { candidateBase: options.candidateBase } : {}),
				...(options.reservationIds !== undefined ? { reservationIds: options.reservationIds } : {}),
				...(options.pendingEffects !== undefined ? { pendingEffects: options.pendingEffects } : {}),
			},
		});
	} finally {
		service.close();
	}
}

export interface RunCommandSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Pause a running run via SDK.
 */
export async function pauseRun(
	projectId: string,
	runId: string,
	expectedRevision: number,
	options: RunCommandSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.pauseRun({ commandId, expectedRevision, actor, projectId, runId });
	} finally {
		service.close();
	}
}

/**
 * Resume a paused run via SDK.
 */
export async function resumeRun(
	projectId: string,
	runId: string,
	expectedRevision: number,
	options: RunCommandSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.resumeRun({ commandId, expectedRevision, actor, projectId, runId });
	} finally {
		service.close();
	}
}

export interface CancelRunSdkOptions extends RunCommandSdkOptions {
	reason?: string;
}

/**
 * Cancel a run via SDK.
 */
export async function cancelRun(
	projectId: string,
	runId: string,
	expectedRevision: number,
	options: CancelRunSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.cancelRun({
			commandId,
			expectedRevision,
			actor,
			projectId,
			runId,
			...(options.reason !== undefined ? { input: { reason: options.reason } } : {}),
		});
	} finally {
		service.close();
	}
}

export interface SettleAttemptSdkOptions extends RunCommandSdkOptions {
	reason?: string;
	verificationRef?: string;
}

/**
 * Settle a dispatched attempt via SDK. The caller presents the fencing token
 * from the dispatch it holds; stale holders are rejected.
 */
export async function settleAttempt(
	projectId: string,
	runId: string,
	attemptId: string,
	fencingToken: number,
	outcome: "completed" | "failed" | "blocked",
	expectedRevision: number,
	options: SettleAttemptSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.settleAttempt({
			commandId,
			expectedRevision,
			actor,
			projectId,
			runId,
			attemptId,
			fencingToken,
			outcome,
			...(options.reason !== undefined ? { reason: options.reason } : {}),
			...(options.verificationRef !== undefined ? { verificationRef: options.verificationRef } : {}),
		});
	} finally {
		service.close();
	}
}

/**
 * Authorize a run pending effect against durable approvals via SDK.
 */
export async function approveOperation(
	projectId: string,
	runId: string,
	operation: string,
	expectedRevision: number,
	options: RunCommandSdkOptions = {},
): Promise<ProjectCommandResult<import("@engineering-runtime/runtime").ProjectRunView>> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.approveOperation({
			commandId,
			expectedRevision,
			actor,
			projectId,
			runId,
			operation,
		});
	} finally {
		service.close();
	}
}

/**
 * Read a durable run scoped to its owning project via SDK.
 */
export async function getRun(
	projectId: string,
	runId: string,
	options: { databasePath?: string; agentDir?: string } = {},
): Promise<import("@engineering-runtime/runtime").ProjectRunView> {
	const service = await openProjectService(options);
	try {
		return await service.getRun(projectId, runId);
	} finally {
		service.close();
	}
}

export interface RunOutcomeSdkOptions {
	candidateTreeDigest?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Read the actionable outcome for a durable run via SDK: its distinct cause
 * (denied authority, expired approval, budget pause, missing credential,
 * failed check, or uncertain effect) plus the permitted recovery actions.
 */
export async function getRunOutcome(
	projectId: string,
	runId: string,
	options: RunOutcomeSdkOptions = {},
): Promise<import("@engineering-runtime/runtime").RunOutcome> {
	const service = await openProjectService(options);
	try {
		return await service.getRunOutcome(projectId, runId, {
			...(options.candidateTreeDigest !== undefined ? { candidateTreeDigest: options.candidateTreeDigest } : {}),
		});
	} finally {
		service.close();
	}
}

export interface DeliverProjectSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
	artifactDirectory?: string;
	exportRoot?: string;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	limitations?: string[];
}

export interface ImportFeedbackSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
	milestoneId?: string;
}

/**
 * Import an authenticated adapter response (issue / PR / review / CI event
 * payload, offline fixture) as normalized feedback linked to the owning
 * milestone via SDK. Production path for `project feedback-import`: local
 * import only, no webhook listener. Replay-safe on the stable event ID.
 */
export async function importFeedback(
	projectId: string,
	payload: unknown,
	options: ImportFeedbackSdkOptions = {},
): Promise<FeedbackImportResult> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		const event = normalizeFeedbackEvent(
			payload,
			options.milestoneId !== undefined ? { milestoneId: options.milestoneId } : {},
		);
		return await importFeedbackEvent({ commandId, actor, projectId, event, projectStore: service.store });
	} finally {
		service.close();
	}
}

/**
 * Export a local review bundle + manifest for a milestone via SDK.
 * Production path for `project deliver <id> --milestone <id> --destination
 * local`: refuses missing/stale/unsatisfied evidence and unapproved scope.
 */
export async function deliverProjectLocal(
	projectId: string,
	milestoneId: string,
	options: DeliverProjectSdkOptions = {},
): Promise<import("@engineering-runtime/runtime").LocalDeliveryResult> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		const agentDir = options.agentDir ?? getAgentDir();
		const artifactDir = options.artifactDirectory ?? join(agentDir, "artifacts");
		const exportRoot = options.exportRoot ?? join(agentDir, "deliveries");
		const artifactStore = new ArtifactStore(artifactDir);
		return await service.prepareLocalDelivery({
			commandId,
			actor,
			projectId,
			milestoneId,
			...(options.candidateWorkspaceDir !== undefined
				? { candidateWorkspaceDir: options.candidateWorkspaceDir }
				: {}),
			...(options.candidateTreeDigest !== undefined ? { candidateTreeDigest: options.candidateTreeDigest } : {}),
			artifactStore,
			exportRoot,
			...(options.limitations !== undefined ? { limitations: options.limitations } : {}),
		});
	} finally {
		service.close();
	}
}

export interface GitHubPrTargetInput {
	repository: string;
	baseBranch: string;
	headBranch: string;
}

export interface GitHubPrSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
	credentialId: string;
	credentials?: GitHubCredentialReader;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	title?: string;
	transport?: import("@engineering-runtime/runtime").GitHubPrTransport;
}

/**
 * Request remote delivery of a prepared local delivery as a GitHub pull
 * request via SDK. Persists the outbox entry BEFORE any remote work, gated
 * on explicit target configuration, the current candidate digest, and a
 * standing or one-off scoped approval. Production path for
 * `project deliver-remote`.
 */
export async function requestGitHubPrDelivery(
	receipt: string,
	target: GitHubPrTargetInput,
	options: GitHubPrSdkOptions,
): Promise<import("@engineering-runtime/runtime").DeliveryOutboxEntry> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await requestGitHubPrEntry({
			service,
			credentials: options.credentials ?? new InMemoryCredentialStore(),
			commandId,
			actor,
			receipt,
			repository: target.repository,
			baseBranch: target.baseBranch,
			headBranch: target.headBranch,
			credentialId: options.credentialId,
			...(options.candidateWorkspaceDir !== undefined
				? { candidateWorkspaceDir: options.candidateWorkspaceDir }
				: {}),
			...(options.candidateTreeDigest !== undefined ? { candidateTreeDigest: options.candidateTreeDigest } : {}),
			...(options.title !== undefined ? { title: options.title } : {}),
		});
	} finally {
		service.close();
	}
}

/**
 * Attempt one remote send for a queued outbox entry via SDK. Resolves the
 * token from the authorized credential store at send time; uncertain
 * outcomes persist for reconcileGitHubPrDelivery (never blind retry).
 */
export async function sendGitHubPrDelivery(
	outboxId: string,
	options: GitHubPrSdkOptions,
): Promise<import("@engineering-runtime/runtime").DeliveryOutboxEntry> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await sendGitHubPrEntry({
			service,
			credentials: options.credentials ?? new InMemoryCredentialStore(),
			commandId,
			actor,
			outboxId,
			credentialId: options.credentialId,
			...(options.transport !== undefined ? { transport: options.transport } : {}),
		});
	} finally {
		service.close();
	}
}

/**
 * Reconcile an uncertain outbox entry via SDK by querying the remote for
 * the delivery marker: adopts an existing pull request or re-arms the entry.
 */
export async function reconcileGitHubPrDelivery(
	outboxId: string,
	options: Omit<GitHubPrSdkOptions, "credentialId"> & {
		credentialId?: string;
		authToken?: string;
	},
): Promise<import("@engineering-runtime/runtime").DeliveryOutboxEntry> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		if (options.transport !== undefined) {
			return await reconcileGitHubPrEntry({
				service,
				commandId,
				actor,
				outboxId,
				transport: options.transport,
			});
		}
		let authToken = options.authToken?.trim() || undefined;
		if (authToken === undefined && options.credentialId?.trim()) {
			authToken = await resolveGitHubToken(
				options.credentials ?? new InMemoryCredentialStore(),
				options.credentialId,
			);
		}
		return await reconcileGitHubPrEntry({
			service,
			commandId,
			actor,
			outboxId,
			transport: createGitHubPrHttpTransport(authToken ? { authToken } : {}),
		});
	} finally {
		service.close();
	}
}

export interface ObserveSdkOptions {
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
}

/**
 * Record a supplied-feedback/measurement observation via SDK. Production
 * path for `project observe <id> --input <json>`: full Observation
 * contract shape stored verbatim; learnings stay suggestions (never
 * proposals). Idempotent on the command envelope.
 */
export async function recordObservation(
	projectId: string,
	observation: ObservationInput,
	options: ObserveSdkOptions = {},
): Promise<RecordObservationResult> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.recordObservation({ commandId, actor, projectId, observation });
	} finally {
		service.close();
	}
}

/**
 * Record an explicit correction via SDK: a new row superseding the prior
 * observation id; the prior row is never edited in place.
 */
export async function correctObservation(
	projectId: string,
	observationId: string,
	observation: ObservationInput,
	options: ObserveSdkOptions = {},
): Promise<RecordObservationResult> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.correctObservation({ commandId, actor, projectId, observationId, observation });
	} finally {
		service.close();
	}
}

/** List every observation row for a project via SDK, oldest first. */
export async function listObservations(projectId: string, options: ObserveSdkOptions = {}): Promise<Observation[]> {
	const service = await openProjectService(options);
	try {
		return await service.listObservations(projectId);
	} finally {
		service.close();
	}
}

/** Discard the derived observation index and rebuild it from durable rows via SDK. */
export async function rebuildObservationProjections(
	projectId: string,
	options: ObserveSdkOptions = {},
): Promise<ObservationProjection> {
	const service = await openProjectService(options);
	try {
		return await service.rebuildObservationProjections(projectId);
	} finally {
		service.close();
	}
}

export interface AssessLearningSdkOptions extends ObserveSdkOptions {
	objective?: string;
	criterionId?: string;
	outcomeHypothesis?: string;
	citedObservationIds?: string[];
	assertedParticipants?: string[];
	callerAccessScope?: string;
}

/**
 * Evaluates learning assessment via SDK for a declared question and evidence window.
 * Distinguishes usability from functionality and offers stop/revise recommendations.
 */
export async function assessLearning(
	projectId: string,
	question: string,
	evidenceWindow: string,
	subject: string,
	options: AssessLearningSdkOptions = {},
): Promise<LearningAssessment> {
	const service = await openProjectService(options);
	try {
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.assessLearning({
			projectId,
			question,
			evidenceWindow,
			subject,
			commandId,
			actor,
			objective: options.objective,
			criterionId: options.criterionId,
			outcomeHypothesis: options.outcomeHypothesis,
			citedObservationIds: options.citedObservationIds,
			assertedParticipants: options.assertedParticipants,
			callerAccessScope: options.callerAccessScope,
		});
	} finally {
		service.close();
	}
}

/**
 * Proposes a 08 revision based on a learning assessment via SDK.
 */
export async function proposeFromLearning(
	projectId: string,
	assessment: LearningAssessment,
	options: {
		action?: "stop" | "revise" | "proceed" | "investigate";
		targetMilestoneId?: string;
		targetCriterionId?: string;
		rationale?: string;
		commandId?: string;
		actor?: string;
		databasePath?: string;
		agentDir?: string;
	} = {},
): Promise<ProjectCommandResult<PlanProposal>> {
	const service = await openProjectService(options);
	try {
		const project = await service.getProject(projectId);
		if (!project) throw new ProjectNotFoundError(`Project '${projectId}' not found`);
		const commandId = options.commandId?.trim() || uuidv7();
		const actor = options.actor?.trim() || resolveLocalActor();
		return await service.proposeFromLearning({
			commandId,
			expectedRevision: project.aggregateRevision,
			actor,
			projectId,
			assessment,
			action: options.action,
			targetMilestoneId: options.targetMilestoneId,
			targetCriterionId: options.targetCriterionId,
			rationale: options.rationale,
		});
	} finally {
		service.close();
	}
}
