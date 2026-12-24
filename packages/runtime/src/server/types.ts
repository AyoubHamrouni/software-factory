import type { ApprovalWorkflowManager } from "../control-plane/approvals.ts";
import type { DeterministicAuthorizer } from "../control-plane/authorizer.ts";
import type { EvidenceGovernanceManager } from "../control-plane/governance.ts";
import type { ControlPlaneStore } from "../control-plane/store.ts";
import type { EventStreamManager } from "./events.ts";

export interface ServerOptions {
	port?: number;
	host?: string;
	store?: ControlPlaneStore;
	authorizer?: DeterministicAuthorizer;
	approvals?: ApprovalWorkflowManager;
	governance?: EvidenceGovernanceManager;
	eventStream?: EventStreamManager;
	secretKey?: string;
	rateLimitPerMinute?: number;
}

export interface TaskRecord {
	id: string;
	objective?: string;
	status: "active" | "queued" | "completed" | "failed" | "cancelled" | "blocked";
	workspaceCwd: string;
	parentTaskId?: string;
	orgId?: string;
	version: number;
	createdAt: string;
	updatedAt: string;
	metadata?: Record<string, unknown>;
}

export interface WorkQueueItem {
	taskId: string;
	objective?: string;
	status: "active" | "queued" | "blocked" | "completed" | "failed";
	priority: "urgent" | "normal" | "low";
	workerId?: string;
	createdAt: string;
	updatedAt: string;
}

export interface WorkQueueView {
	orgId: string;
	items: WorkQueueItem[];
	summary: {
		total: number;
		active: number;
		queued: number;
		blocked: number;
		completed: number;
		failed: number;
	};
}

export interface ApprovalInboxItem {
	approvalId: string;
	operation: string;
	requesterId: string;
	status: "pending" | "approved" | "rejected" | "expired";
	requiredQuorum: number;
	currentApprovals: number;
	isUrgent: boolean;
	expiresAt: string;
	createdAt: string;
	taskId?: string;
}

export interface ApprovalInboxView {
	orgId: string;
	pending: ApprovalInboxItem[];
	decided: ApprovalInboxItem[];
	urgentCount: number;
	totalPending: number;
}

export interface WorkerHealthSummary {
	workerId: string;
	status: "active" | "draining" | "revoked" | "expired";
	platform: string;
	enrolledAt: string;
	expiresAt: string;
	activeJobs: number;
	isHealthy: boolean;
}

export interface WorkerHealthView {
	orgId: string;
	workers: WorkerHealthSummary[];
	summary: {
		total: number;
		healthy: number;
		degraded: number;
		offline: number;
	};
}

export interface EvidenceReviewItem {
	evidenceId: string;
	taskId?: string;
	type: string;
	digest: string;
	classification: "public" | "internal" | "confidential" | "restricted";
	verified: boolean;
	createdAt: string;
}

export interface EvidenceReviewView {
	orgId: string;
	taskId?: string;
	items: EvidenceReviewItem[];
	verifiedCount: number;
	pendingCount: number;
	riskLevel: "low" | "medium" | "high";
	passed: boolean;
}

export interface AutomationOccurrenceItem {
	occurrenceId: string;
	automationId: string;
	status: "triggered" | "executing" | "completed" | "failed" | "superseded";
	taskId?: string;
	triggeredAt: string;
	completedAt?: string;
}

export interface AutomationStateSummary {
	automationId: string;
	name: string;
	targetRepository: string;
	status: "enabled" | "paused" | "disabled";
	totalOccurrences: number;
	lastTriggeredAt?: string;
}

export interface AutomationStateView {
	orgId: string;
	automations: AutomationStateSummary[];
	recentOccurrences: AutomationOccurrenceItem[];
	failureRate: number;
}

export interface RoutingScoreCandidate {
	executorId: string;
	score: number;
	estimatedCost: number | null;
	estimatedLatencyMs: number | null;
	confidenceLowerBound: number;
	recommendationReason: string;
}

export interface RoutingRationaleView {
	orgId: string;
	taskId: string;
	recommendation: RoutingScoreCandidate | null;
	candidateScores: RoutingScoreCandidate[];
	rationale: string;
	uncertainty: number;
}
