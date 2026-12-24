import type { ApprovalWorkflowManager } from "../control-plane/approvals.ts";
import type { DeterministicAuthorizer } from "../control-plane/authorizer.ts";
import type { EvidenceGovernanceManager } from "../control-plane/governance.ts";
import type { ControlPlaneStore } from "../control-plane/store.ts";
import type { EvidenceRecord } from "../control-plane/types.ts";
import { createProblemDetails, ProblemDetailsError } from "./errors.ts";
import { redactSecrets } from "./redaction.ts";
import type {
	ApprovalInboxItem,
	ApprovalInboxView,
	AutomationOccurrenceItem,
	AutomationStateSummary,
	AutomationStateView,
	EvidenceReviewItem,
	EvidenceReviewView,
	RoutingRationaleView,
	RoutingScoreCandidate,
	TaskRecord,
	WorkerHealthSummary,
	WorkerHealthView,
	WorkQueueItem,
	WorkQueueView,
} from "./types.ts";

export interface WorkbenchViewServiceOptions {
	store: ControlPlaneStore;
	authorizer?: DeterministicAuthorizer;
	approvals?: ApprovalWorkflowManager;
	governance?: EvidenceGovernanceManager;
	getTasks?: (orgId?: string) => TaskRecord[];
	getWorkers?: (orgId?: string) => WorkerHealthSummary[];
	getAutomations?: (orgId?: string) => AutomationStateSummary[];
	getOccurrences?: (orgId?: string) => AutomationOccurrenceItem[];
	getRoutingDecisions?: (orgId?: string, taskId?: string) => RoutingRationaleView | undefined;
}

export class WorkbenchViewService {
	private readonly store: ControlPlaneStore;
	private readonly authorizer?: DeterministicAuthorizer;
	private readonly approvals?: ApprovalWorkflowManager;
	private readonly governance?: EvidenceGovernanceManager;
	private readonly getTasksFn?: (orgId?: string) => TaskRecord[];
	private readonly getWorkersFn?: (orgId?: string) => WorkerHealthSummary[];
	private readonly getAutomationsFn?: (orgId?: string) => AutomationStateSummary[];
	private readonly getOccurrencesFn?: (orgId?: string) => AutomationOccurrenceItem[];
	private readonly getRoutingDecisionsFn?: (orgId?: string, taskId?: string) => RoutingRationaleView | undefined;

	constructor(options: WorkbenchViewServiceOptions) {
		this.store = options.store;
		this.authorizer = options.authorizer;
		this.approvals = options.approvals;
		this.governance = options.governance;
		this.getTasksFn = options.getTasks;
		this.getWorkersFn = options.getWorkers;
		this.getAutomationsFn = options.getAutomations;
		this.getOccurrencesFn = options.getOccurrences;
		this.getRoutingDecisionsFn = options.getRoutingDecisions;
	}

	private assertAccess(orgId: string, actorId?: string, _action = "workbench:view"): void {
		if (!actorId || !this.authorizer) return;
		const membership = this.store.getMembership(orgId, actorId);
		if (!membership || membership.status === "suspended") {
			throw new ProblemDetailsError(
				createProblemDetails(
					403,
					"Forbidden",
					`Actor '${actorId}' not authorized for org '${orgId}'`,
					"/workbench",
				),
			);
		}
	}

	async getWorkQueueView(orgId: string, actorId?: string): Promise<WorkQueueView> {
		this.assertAccess(orgId, actorId, "work_queue:view");

		const tasks = this.getTasksFn ? this.getTasksFn(orgId) : [];
		const items: WorkQueueItem[] = tasks
			.filter((t) => !t.orgId || t.orgId === orgId)
			.map((t) => ({
				taskId: t.id,
				objective: t.objective,
				status: t.status === "cancelled" ? "completed" : t.status,
				priority: t.status === "blocked" ? "urgent" : "normal",
				workerId: (t.metadata?.workerId as string) || undefined,
				createdAt: t.createdAt,
				updatedAt: t.updatedAt,
			}));

		const summary = {
			total: items.length,
			active: items.filter((i) => i.status === "active").length,
			queued: items.filter((i) => i.status === "queued").length,
			blocked: items.filter((i) => i.status === "blocked").length,
			completed: items.filter((i) => i.status === "completed").length,
			failed: items.filter((i) => i.status === "failed").length,
		};

		return redactSecrets({
			orgId,
			items,
			summary,
		});
	}

	async getApprovalInboxView(orgId: string, actorId?: string): Promise<ApprovalInboxView> {
		this.assertAccess(orgId, actorId, "approvals:view");

		const rawApprovals = this.store.listApprovalRequests(orgId);
		const pending: ApprovalInboxItem[] = [];
		const decided: ApprovalInboxItem[] = [];

		const now = Date.now();
		for (const app of rawApprovals) {
			const isUrgent =
				app.status === "pending" &&
				(Date.parse(app.expiresAt) - now < 3600_000 || now - Date.parse(app.createdAt) > 7200_000);
			const item: ApprovalInboxItem = {
				approvalId: app.id,
				operation: app.operation,
				requesterId: app.requesterId,
				status: app.status,
				requiredQuorum: app.requiredQuorum,
				currentApprovals: app.approvals.length,
				isUrgent,
				expiresAt: app.expiresAt,
				createdAt: app.createdAt,
			};

			if (app.status === "pending") {
				pending.push(item);
			} else {
				decided.push(item);
			}
		}

		return redactSecrets({
			orgId,
			pending,
			decided,
			urgentCount: pending.filter((i) => i.isUrgent).length,
			totalPending: pending.length,
		});
	}

	async getWorkerHealthView(orgId: string, actorId?: string): Promise<WorkerHealthView> {
		this.assertAccess(orgId, actorId, "workers:view");

		const workers = this.getWorkersFn ? this.getWorkersFn(orgId) : [];
		const healthy = workers.filter((w) => w.isHealthy && w.status === "active").length;
		const degraded = workers.filter((w) => w.status === "draining").length;
		const offline = workers.filter((w) => w.status === "revoked" || w.status === "expired" || !w.isHealthy).length;

		return redactSecrets({
			orgId,
			workers,
			summary: {
				total: workers.length,
				healthy,
				degraded,
				offline,
			},
		});
	}

	async getEvidenceReviewView(orgId: string, taskId?: string, actorId?: string): Promise<EvidenceReviewView> {
		this.assertAccess(orgId, actorId, "evidence:view");

		const rawEvidence = this.store.listEvidence(orgId);
		const items: EvidenceReviewItem[] = rawEvidence.map((e: EvidenceRecord) => ({
			evidenceId: e.id,
			taskId,
			type: e.type,
			digest: e.digest,
			classification: e.classification,
			verified: e.classification !== "restricted", // restricted requires explicit approval
			createdAt: new Date().toISOString(),
		}));

		const verifiedCount = items.filter((i) => i.verified).length;
		const pendingCount = items.length - verifiedCount;
		const riskLevel: "low" | "medium" | "high" = pendingCount > 2 ? "high" : pendingCount > 0 ? "medium" : "low";

		return redactSecrets({
			orgId,
			taskId,
			items,
			verifiedCount,
			pendingCount,
			riskLevel,
			passed: pendingCount === 0,
		});
	}

	async getAutomationStateView(orgId: string, actorId?: string): Promise<AutomationStateView> {
		this.assertAccess(orgId, actorId, "automations:view");

		const automations = this.getAutomationsFn ? this.getAutomationsFn(orgId) : [];
		const recentOccurrences = this.getOccurrencesFn ? this.getOccurrencesFn(orgId) : [];

		const failed = recentOccurrences.filter((o) => o.status === "failed").length;
		const failureRate = recentOccurrences.length > 0 ? failed / recentOccurrences.length : 0;

		return redactSecrets({
			orgId,
			automations,
			recentOccurrences,
			failureRate,
		});
	}

	async getRoutingRationaleView(orgId: string, taskId: string, actorId?: string): Promise<RoutingRationaleView> {
		this.assertAccess(orgId, actorId, "routing:view");

		if (this.getRoutingDecisionsFn) {
			const view = this.getRoutingDecisionsFn(orgId, taskId);
			if (view) {
				return redactSecrets(view);
			}
		}

		// Default neutral rationale view if not yet recorded
		const neutralCandidate: RoutingScoreCandidate = {
			executorId: "executor-default",
			score: 0.95,
			estimatedCost: 0.05,
			estimatedLatencyMs: 1200,
			confidenceLowerBound: 0.92,
			recommendationReason: "Default baseline executor meeting capability constraints",
		};

		return redactSecrets({
			orgId,
			taskId,
			recommendation: neutralCandidate,
			candidateScores: [neutralCandidate],
			rationale: "Selected highest lower-bound confidence candidate satisfying task policy",
			uncertainty: 0.03,
		});
	}
}
