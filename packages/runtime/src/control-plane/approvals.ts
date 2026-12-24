import { randomUUID } from "node:crypto";
import type { DeterministicAuthorizer } from "./authorizer.ts";
import { type ControlPlaneStore, ResourceNotFoundError } from "./store.ts";
import type { ApprovalEntry, ApprovalRequest, ApprovalStatus } from "./types.ts";

export class SeparationOfDutiesError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SeparationOfDutiesError";
	}
}

export class ApprovalExpiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApprovalExpiredError";
	}
}

export class ApprovalStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApprovalStateError";
	}
}

export class DuplicateApproverError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DuplicateApproverError";
	}
}

export interface CreateApprovalRequestOptions {
	id?: string;
	orgId: string;
	operation: string;
	requesterId: string;
	candidateDigest: string;
	planDigest: string;
	requiredQuorum?: number;
	expiresInMs?: number;
	policyDigest?: string;
}

export interface ApproveRequestOptions {
	orgId: string;
	requestId: string;
	approverId: string;
	reason?: string;
}

export interface RejectRequestOptions {
	orgId: string;
	requestId: string;
	actorId: string;
	reason: string;
}

export class ApprovalWorkflowManager {
	private readonly store: ControlPlaneStore;
	private readonly authorizer: DeterministicAuthorizer;

	constructor(store: ControlPlaneStore, authorizer: DeterministicAuthorizer) {
		this.store = store;
		this.authorizer = authorizer;
	}

	createRequest(options: CreateApprovalRequestOptions): ApprovalRequest {
		this.authorizer.assertAuthorized({
			actorId: options.requesterId,
			orgId: options.orgId,
			action: "approval:create",
			resourceType: "approval",
			resourceId: options.id,
		});

		const now = new Date();
		const expiresInMs = options.expiresInMs ?? 24 * 60 * 60 * 1000;
		const expiresAt = new Date(now.getTime() + expiresInMs).toISOString();
		const requestId = options.id ?? `appr-${randomUUID()}`;

		const request: ApprovalRequest = {
			id: requestId,
			orgId: options.orgId,
			operation: options.operation,
			requesterId: options.requesterId,
			candidateDigest: options.candidateDigest,
			planDigest: options.planDigest,
			requiredQuorum: Math.max(1, options.requiredQuorum ?? 1),
			approvals: [],
			status: "pending",
			expiresAt,
			createdAt: now.toISOString(),
			policyDigest: options.policyDigest,
		};

		this.store.createApprovalRequest(request);

		this.store.appendAuditEvent({
			id: `audit-${randomUUID()}`,
			orgId: options.orgId,
			actorId: options.requesterId,
			action: "approval:request_created",
			resourceType: "approval",
			resourceId: requestId,
			timestamp: now.toISOString(),
			details: {
				operation: options.operation,
				candidateDigest: options.candidateDigest,
				planDigest: options.planDigest,
				requiredQuorum: request.requiredQuorum,
				expiresAt,
			},
			policyDigest: options.policyDigest,
		});

		return request;
	}

	approve(options: ApproveRequestOptions): ApprovalRequest {
		const request = this.store.getApprovalRequest(options.orgId, options.requestId);
		if (!request) {
			throw new ResourceNotFoundError(
				`Approval request '${options.requestId}' not found in organization '${options.orgId}'`,
			);
		}

		// Check expiry
		const now = Date.now();
		if (new Date(request.expiresAt).getTime() <= now) {
			if (request.status === "pending") {
				this.store.updateApprovalRequest(options.orgId, options.requestId, { status: "expired" });
			}
			throw new ApprovalExpiredError(`Approval request '${options.requestId}' has expired`);
		}

		// Check status
		if (request.status !== "pending") {
			throw new ApprovalStateError(`Cannot approve request '${options.requestId}' with status '${request.status}'`);
		}

		// Check separation of duties: requester cannot approve their own change
		if (request.requesterId === options.approverId) {
			throw new SeparationOfDutiesError(
				`Requester '${options.approverId}' cannot approve their own request '${options.requestId}' (Separation of Duties enforced)`,
			);
		}

		// Check authorizer: approver must have approval:approve permission
		this.authorizer.assertAuthorized({
			actorId: options.approverId,
			orgId: options.orgId,
			action: "approval:approve",
			resourceType: "approval",
			resourceId: options.requestId,
		});

		// Check duplicate approver
		if (request.approvals.some((a) => a.approverId === options.approverId)) {
			throw new DuplicateApproverError(
				`Approver '${options.approverId}' has already approved request '${options.requestId}'`,
			);
		}

		const newEntry: ApprovalEntry = {
			approverId: options.approverId,
			approvedAt: new Date().toISOString(),
			reason: options.reason,
		};
		const newApprovals = [...request.approvals, newEntry];
		const quorumReached = newApprovals.length >= request.requiredQuorum;
		const newStatus: ApprovalStatus = quorumReached ? "approved" : "pending";

		const updated = this.store.updateApprovalRequest(options.orgId, options.requestId, {
			approvals: newApprovals,
			status: newStatus,
		});

		this.store.appendAuditEvent({
			id: `audit-${randomUUID()}`,
			orgId: options.orgId,
			actorId: options.approverId,
			action: quorumReached ? "approval:quorum_reached" : "approval:approved",
			resourceType: "approval",
			resourceId: options.requestId,
			timestamp: newEntry.approvedAt,
			details: {
				approverId: options.approverId,
				approvedCount: newApprovals.length,
				requiredQuorum: request.requiredQuorum,
				status: newStatus,
				reason: options.reason,
			},
			policyDigest: request.policyDigest,
		});

		return updated;
	}

	reject(options: RejectRequestOptions): ApprovalRequest {
		const request = this.store.getApprovalRequest(options.orgId, options.requestId);
		if (!request) {
			throw new ResourceNotFoundError(
				`Approval request '${options.requestId}' not found in organization '${options.orgId}'`,
			);
		}

		if (request.status !== "pending") {
			throw new ApprovalStateError(`Cannot reject request '${options.requestId}' with status '${request.status}'`);
		}

		this.authorizer.assertAuthorized({
			actorId: options.actorId,
			orgId: options.orgId,
			action: "approval:reject",
			resourceType: "approval",
			resourceId: options.requestId,
		});

		const now = new Date().toISOString();
		const updated = this.store.updateApprovalRequest(options.orgId, options.requestId, {
			status: "rejected",
			rejectionReason: options.reason,
			rejectedBy: options.actorId,
		});

		this.store.appendAuditEvent({
			id: `audit-${randomUUID()}`,
			orgId: options.orgId,
			actorId: options.actorId,
			action: "approval:rejected",
			resourceType: "approval",
			resourceId: options.requestId,
			timestamp: now,
			details: {
				actorId: options.actorId,
				reason: options.reason,
			},
			policyDigest: request.policyDigest,
		});

		return updated;
	}

	isApproved(orgId: string, requestId: string, expectedCandidateDigest?: string): boolean {
		const request = this.store.getApprovalRequest(orgId, requestId);
		if (!request) return false;

		if (new Date(request.expiresAt).getTime() <= Date.now()) {
			if (request.status === "pending") {
				this.store.updateApprovalRequest(orgId, requestId, { status: "expired" });
			}
			return false;
		}

		if (request.status !== "approved") return false;

		if (expectedCandidateDigest && request.candidateDigest !== expectedCandidateDigest) {
			return false;
		}

		return true;
	}
}
