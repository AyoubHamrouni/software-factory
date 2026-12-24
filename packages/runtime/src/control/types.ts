import type { Capability } from "../capability-policy.ts";

export interface ApprovalTrigger {
	name: string;
	pattern: string | RegExp;
	requiredRole?: string;
	requiresHumanApproval: boolean;
}

export interface OrganizationPolicy {
	orgId: string;
	repoId?: string;
	deniedCapabilities?: Capability[];
	capabilityCeilings?: Capability[];
	maxBudgetTokens?: number;
	approvalTriggers?: ApprovalTrigger[];
}

export type PolicyRoutingOutcome = "allowed" | "denied" | "needs-approval";

export interface ApprovalDecision {
	id: string;
	taskId: string;
	approver: string;
	scope: string;
	approved: boolean;
	reason?: string;
	expiresAt?: string;
	recordedAt: string;
}

export interface PolicyEvaluationRequest {
	capability?: Capability;
	operation?: string;
	budgetTokens?: number;
}

export interface PolicyEvaluationResult {
	outcome: PolicyRoutingOutcome;
	reason: string;
}

export interface ApprovalGateEvaluation {
	approved: boolean;
	outcome: PolicyRoutingOutcome;
	reason: string;
	decision?: ApprovalDecision;
}
