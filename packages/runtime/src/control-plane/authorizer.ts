import { randomUUID } from "node:crypto";
import type { ControlPlaneStore } from "./store.ts";
import type { AuthorizationDecision, AuthorizationRequest, Membership, OrgRole } from "./types.ts";

export class AuthorizationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AuthorizationError";
	}
}

const ROLE_PERMISSIONS: Record<OrgRole, Set<string>> = {
	owner: new Set(["*"]),
	admin: new Set([
		"policy:create",
		"policy:update",
		"policy:delete",
		"policy:read",
		"repo:create",
		"repo:update",
		"repo:delete",
		"repo:read",
		"env:create",
		"env:update",
		"env:delete",
		"env:read",
		"task:dispatch",
		"task:execute",
		"task:read",
		"job:run",
		"approval:create",
		"approval:approve",
		"approval:reject",
		"approval:read",
		"evidence:create",
		"evidence:read",
		"audit:read",
		"export:generate",
		"export:read",
		"principal:read",
		"membership:read",
	]),
	operator: new Set([
		"task:dispatch",
		"task:execute",
		"task:read",
		"job:run",
		"approval:create",
		"approval:read",
		"repo:read",
		"env:read",
		"policy:read",
		"evidence:create",
		"evidence:read",
		"principal:read",
		"membership:read",
	]),
	reviewer: new Set([
		"approval:approve",
		"approval:reject",
		"approval:create",
		"approval:read",
		"task:read",
		"repo:read",
		"env:read",
		"policy:read",
		"evidence:read",
		"audit:read",
		"export:read",
		"principal:read",
		"membership:read",
	]),
	viewer: new Set([
		"task:read",
		"repo:read",
		"env:read",
		"policy:read",
		"evidence:read",
		"approval:read",
		"audit:read",
		"export:read",
		"principal:read",
		"membership:read",
	]),
};

export interface AuthorizerOptions {
	store?: ControlPlaneStore;
	defaultPolicyDigest?: string;
}

export class DeterministicAuthorizer {
	private readonly store?: ControlPlaneStore;
	private readonly defaultPolicyDigest: string;

	constructor(options: AuthorizerOptions = {}) {
		this.store = options.store;
		this.defaultPolicyDigest = options.defaultPolicyDigest ?? "sha256:builtin-deterministic-authorizer-v1";
	}

	isActionPermittedByRole(role: OrgRole, action: string): boolean {
		const perms = ROLE_PERMISSIONS[role];
		if (!perms) return false;
		if (perms.has("*")) return true;
		if (perms.has(action)) return true;

		// General read permission for standard read actions if the role has resource:read
		if (action.endsWith(":read") && perms.has(action)) return true;
		return false;
	}

	authorize(request: AuthorizationRequest, options: { emitAudit?: boolean } = {}): AuthorizationDecision {
		const now = new Date().toISOString();

		if (!this.store) {
			const decision: AuthorizationDecision = {
				decision: "deny",
				actorId: request.actorId,
				orgId: request.orgId,
				action: request.action,
				resourceType: request.resourceType,
				resourceId: request.resourceId,
				reason: "Control plane store not configured for authorizer",
				policyDigest: this.defaultPolicyDigest,
				timestamp: now,
			};
			return decision;
		}

		// 1. Fetch principal and membership in the target organization
		const principal = this.store.getPrincipal(request.orgId, request.actorId);
		if (!principal) {
			const decision: AuthorizationDecision = {
				decision: "deny",
				actorId: request.actorId,
				orgId: request.orgId,
				action: request.action,
				resourceType: request.resourceType,
				resourceId: request.resourceId,
				reason: `Principal '${request.actorId}' not found in organization '${request.orgId}' (cross-tenant access prohibited)`,
				policyDigest: this.defaultPolicyDigest,
				timestamp: now,
			};
			this.recordDecision(request, decision, options.emitAudit);
			return decision;
		}

		const membership = this.store.getMembership(request.orgId, request.actorId);
		if (!membership) {
			const decision: AuthorizationDecision = {
				decision: "deny",
				actorId: request.actorId,
				orgId: request.orgId,
				action: request.action,
				resourceType: request.resourceType,
				resourceId: request.resourceId,
				reason: `No active membership for principal '${request.actorId}' in organization '${request.orgId}'`,
				policyDigest: this.defaultPolicyDigest,
				timestamp: now,
			};
			this.recordDecision(request, decision, options.emitAudit);
			return decision;
		}

		// 2. Check membership status (active vs suspended)
		if (membership.status === "suspended") {
			const decision: AuthorizationDecision = {
				decision: "deny",
				actorId: request.actorId,
				orgId: request.orgId,
				action: request.action,
				resourceType: request.resourceType,
				resourceId: request.resourceId,
				reason: `Principal '${request.actorId}' membership is suspended`,
				policyDigest: this.defaultPolicyDigest,
				timestamp: now,
			};
			this.recordDecision(request, decision, options.emitAudit, membership);
			return decision;
		}

		// 3. Deny-by-default role permission check
		if (!this.isActionPermittedByRole(membership.role, request.action)) {
			const decision: AuthorizationDecision = {
				decision: "deny",
				actorId: request.actorId,
				orgId: request.orgId,
				action: request.action,
				resourceType: request.resourceType,
				resourceId: request.resourceId,
				reason: `Role '${membership.role}' is not permitted to perform action '${request.action}' (vertical escalation rejected)`,
				policyDigest: this.defaultPolicyDigest,
				timestamp: now,
			};
			this.recordDecision(request, decision, options.emitAudit, membership);
			return decision;
		}

		// 4. Scoped checks for Repository
		const targetRepoId =
			request.repositoryId ?? (request.resourceType === "repository" ? request.resourceId : undefined);
		if (targetRepoId && membership.repositoryScopes && membership.repositoryScopes.length > 0) {
			if (!membership.repositoryScopes.includes(targetRepoId)) {
				const decision: AuthorizationDecision = {
					decision: "deny",
					actorId: request.actorId,
					orgId: request.orgId,
					action: request.action,
					resourceType: request.resourceType,
					resourceId: request.resourceId,
					reason: `Repository '${targetRepoId}' is outside granted repository scopes [${membership.repositoryScopes.join(", ")}] (horizontal escalation rejected)`,
					policyDigest: this.defaultPolicyDigest,
					timestamp: now,
				};
				this.recordDecision(request, decision, options.emitAudit, membership);
				return decision;
			}
		}

		// 5. Scoped checks for Environment
		const targetEnvId =
			request.environmentId ?? (request.resourceType === "environment" ? request.resourceId : undefined);
		if (targetEnvId && membership.environmentScopes && membership.environmentScopes.length > 0) {
			if (!membership.environmentScopes.includes(targetEnvId)) {
				const decision: AuthorizationDecision = {
					decision: "deny",
					actorId: request.actorId,
					orgId: request.orgId,
					action: request.action,
					resourceType: request.resourceType,
					resourceId: request.resourceId,
					reason: `Environment '${targetEnvId}' is outside granted environment scopes [${membership.environmentScopes.join(", ")}] (horizontal escalation rejected)`,
					policyDigest: this.defaultPolicyDigest,
					timestamp: now,
				};
				this.recordDecision(request, decision, options.emitAudit, membership);
				return decision;
			}
		}

		// 6. Action allowed
		const decision: AuthorizationDecision = {
			decision: "allow",
			actorId: request.actorId,
			orgId: request.orgId,
			action: request.action,
			resourceType: request.resourceType,
			resourceId: request.resourceId,
			reason: `Action '${request.action}' authorized for role '${membership.role}'`,
			policyDigest: this.defaultPolicyDigest,
			timestamp: now,
		};
		this.recordDecision(request, decision, options.emitAudit, membership);
		return decision;
	}

	assertAuthorized(request: AuthorizationRequest, options: { emitAudit?: boolean } = {}): AuthorizationDecision {
		const decision = this.authorize(request, options);
		if (decision.decision === "deny") {
			throw new AuthorizationError(decision.reason);
		}
		return decision;
	}

	private recordDecision(
		request: AuthorizationRequest,
		decision: AuthorizationDecision,
		emitAudit = true,
		membership?: Membership,
	): void {
		if (!emitAudit || !this.store) return;
		try {
			this.store.appendAuditEvent({
				id: `audit-${randomUUID()}`,
				orgId: request.orgId,
				actorId: request.actorId,
				action: `authz:${request.action}:${decision.decision}`,
				resourceType: request.resourceType,
				resourceId: request.resourceId ?? request.repositoryId ?? request.environmentId ?? "org",
				timestamp: decision.timestamp,
				details: {
					action: request.action,
					decision: decision.decision,
					reason: decision.reason,
					role: membership?.role,
					repositoryId: request.repositoryId,
					environmentId: request.environmentId,
				},
				policyDigest: decision.policyDigest,
			});
		} catch {
			// Best effort audit emission for authorizer decision
		}
	}
}
