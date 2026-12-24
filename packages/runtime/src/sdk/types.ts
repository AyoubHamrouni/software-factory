import type { ProblemDetails } from "../server/errors.ts";
import type { EventStreamPage, RuntimeEvent } from "../server/events.ts";
import type { EngineeringControlServer } from "../server/server.ts";
import type {
	ApprovalInboxView,
	AutomationOccurrenceItem,
	AutomationStateSummary,
	AutomationStateView,
	EvidenceReviewView,
	RoutingRationaleView,
	RoutingScoreCandidate,
	TaskRecord,
	WorkerHealthSummary,
	WorkerHealthView,
	WorkQueueView,
} from "../server/types.ts";

export type ClientMode = "remote" | "local";

export interface EngineeringControlClientOptions {
	mode: ClientMode;
	baseUrl?: string;
	token?: string;
	orgId?: string;
	server?: EngineeringControlServer;
	maxRetries?: number;
	retryDelayMs?: number;
	timeoutMs?: number;
}

export interface RequestOptions {
	signal?: AbortSignal;
	idempotencyKey?: string;
	ifMatch?: string;
	headers?: Record<string, string>;
	timeoutMs?: number;
}

export class EngineeringControlError extends Error {
	public readonly status: number;
	public readonly problem: ProblemDetails;

	constructor(problem: ProblemDetails) {
		super(problem.detail || problem.title || `HTTP error ${problem.status}`);
		this.name = "EngineeringControlError";
		this.status = problem.status;
		this.problem = problem;
	}
}

export interface TaskCreateRequest {
	id?: string;
	objective?: string;
	workspaceCwd?: string;
	parentTaskId?: string;
	orgId?: string;
	metadata?: Record<string, unknown>;
}

export interface TaskUpdateRequest {
	status?: "active" | "completed" | "failed" | "cancelled" | "blocked";
	objective?: string;
	metadata?: Record<string, unknown>;
}

export interface ProjectCreateRequest {
	id?: string;
	name: string;
}

export interface WorkerEnrollRequest {
	workerId?: string;
	platform?: string;
	maxCapabilities?: string[];
}

export interface JobCreateRequest {
	jobId?: string;
	taskId: string;
}

export interface JobLeaseRequest {
	workerId: string;
}

export interface JobLeaseResult {
	jobId: string;
	workerId: string;
	leaseToken: string;
	fencingToken: number;
	expiresAt: string;
}

export interface JobSettleRequest {
	status?: string;
}

export interface PolicyCreateRequest {
	id?: string;
	name: string;
	version?: number;
	rules?: Record<string, unknown>;
}

export interface ApprovalRequestParams {
	operation: string;
	candidateDigest?: string;
	planDigest?: string;
	requiredQuorum?: number;
	ttlSeconds?: number;
}

export interface ApprovalDecisionRequest {
	decision: "approved" | "rejected";
	reason?: string;
	approverId?: string;
}

export interface EvidenceSubmitRequest {
	digest?: string;
	size?: number;
	type?: string;
	classification?: "public" | "internal" | "confidential" | "restricted";
	producer?: string;
	signature?: string;
}

export interface ArtifactMetadata {
	artifactId: string;
	sha256: string;
	sizeBytes: number;
	mediaType: string;
}

export interface AutomationSpecRequest {
	id?: string;
	name: string;
	targetRepository: string;
	status?: "enabled" | "paused" | "disabled";
	[key: string]: unknown;
}

export interface RoutingRecommendationRequest {
	taskId?: string;
	taskClass?: string;
	cohort?: "canary" | "production" | "experimental";
	requiredCapabilities?: string[];
}

export interface RoutingDecisionRequest {
	taskId: string;
	recommendation?: RoutingScoreCandidate;
	candidateScores?: RoutingScoreCandidate[];
	rationale?: string;
	uncertainty?: number;
}

export interface DeliveryReconcileRequest {
	id?: string;
	taskId: string;
}

export interface SubscribeEventsOptions {
	signal?: AbortSignal;
	limit?: number;
	pollIntervalMs?: number;
	orgId?: string;
	taskId?: string;
	type?: string;
}

export type {
	ApprovalInboxView,
	AutomationOccurrenceItem,
	AutomationStateSummary,
	AutomationStateView,
	EventStreamPage,
	EvidenceReviewView,
	ProblemDetails,
	RoutingRationaleView,
	RoutingScoreCandidate,
	RuntimeEvent,
	TaskRecord,
	WorkerHealthSummary,
	WorkerHealthView,
	WorkQueueView,
};
