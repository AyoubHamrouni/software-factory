import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ApprovalExpiredError,
	ApprovalWorkflowManager,
	ControlPlaneApi,
	ControlPlaneStore,
	DeterministicAuthorizer,
	DuplicateApproverError,
	EvidenceGovernanceManager,
	InvalidTokenError,
	SeparationOfDutiesError,
	TokenExpiredError,
} from "../src/index.ts";

describe("Organization Policy and Evidence Control Plane (Plan 24)", () => {
	describe("1. Tenancy and Cross-Tenant Isolation", () => {
		it("strictly partitions resources by orgId and blocks cross-tenant access", async () => {
			const store = new ControlPlaneStore();

			// Setup Org Alpha
			store.createOrganization({ id: "org-alpha", name: "Org Alpha", createdAt: new Date().toISOString() });
			store.createPrincipal({
				id: "user-alpha",
				orgId: "org-alpha",
				type: "user",
				subject: "alpha@example.com",
				name: "Alice Alpha",
			});
			store.createMembership({
				orgId: "org-alpha",
				principalId: "user-alpha",
				role: "owner",
				status: "active",
			});
			store.createRepository({ id: "repo-alpha", orgId: "org-alpha", name: "Repo Alpha" });

			// Setup Org Beta
			store.createOrganization({ id: "org-beta", name: "Org Beta", createdAt: new Date().toISOString() });
			store.createPrincipal({
				id: "user-beta",
				orgId: "org-beta",
				type: "user",
				subject: "beta@example.com",
				name: "Bob Beta",
			});
			store.createMembership({
				orgId: "org-beta",
				principalId: "user-beta",
				role: "owner",
				status: "active",
			});
			store.createRepository({ id: "repo-beta", orgId: "org-beta", name: "Repo Beta" });

			// Direct store isolation
			expect(store.getRepository("org-alpha", "repo-alpha")).toBeDefined();
			expect(store.getRepository("org-alpha", "repo-beta")).toBeUndefined();
			expect(store.listRepositories("org-alpha")).toHaveLength(1);
			expect(store.listRepositories("org-alpha")[0].id).toBe("repo-alpha");

			expect(store.getRepository("org-beta", "repo-beta")).toBeDefined();
			expect(store.getRepository("org-beta", "repo-alpha")).toBeUndefined();
			expect(store.listRepositories("org-beta")).toHaveLength(1);
			expect(store.listRepositories("org-beta")[0].id).toBe("repo-beta");

			// Authorizer isolation
			const authorizer = new DeterministicAuthorizer({ store });
			const crossTenantDecision = authorizer.authorize({
				actorId: "user-alpha",
				orgId: "org-beta",
				action: "repo:read",
				resourceType: "repository",
				resourceId: "repo-beta",
			});
			expect(crossTenantDecision.decision).toBe("deny");
			expect(crossTenantDecision.reason).toContain("cross-tenant access prohibited");

			store.close();
		});
	});

	describe("2. Deterministic Role Enforcement and Scoped Grants", () => {
		let store: ControlPlaneStore;
		let authorizer: DeterministicAuthorizer;

		beforeAll(() => {
			store = new ControlPlaneStore();
			authorizer = new DeterministicAuthorizer({ store });

			store.createOrganization({ id: "org-test", name: "Test Org", createdAt: new Date().toISOString() });

			// Create users with different roles
			const roles = ["viewer", "operator", "reviewer", "admin", "owner"] as const;
			for (const r of roles) {
				store.createPrincipal({
					id: `user-${r}`,
					orgId: "org-test",
					type: "user",
					subject: `${r}@example.com`,
					name: `${r} user`,
				});
			}

			// Assign memberships
			store.createMembership({
				orgId: "org-test",
				principalId: "user-viewer",
				role: "viewer",
				status: "active",
			});

			// Operator is scoped only to repo-allowed and env-sandbox
			store.createMembership({
				orgId: "org-test",
				principalId: "user-operator",
				role: "operator",
				status: "active",
				repositoryScopes: ["repo-allowed"],
				environmentScopes: ["env-sandbox"],
			});

			store.createMembership({
				orgId: "org-test",
				principalId: "user-reviewer",
				role: "reviewer",
				status: "active",
			});

			store.createMembership({
				orgId: "org-test",
				principalId: "user-admin",
				role: "admin",
				status: "active",
			});

			store.createMembership({
				orgId: "org-test",
				principalId: "user-owner",
				role: "owner",
				status: "active",
			});
		});

		afterAll(() => {
			store.close();
		});

		it("viewer can read but cannot dispatch, approve, or configure policy", () => {
			const readDec = authorizer.authorize({
				actorId: "user-viewer",
				orgId: "org-test",
				action: "repo:read",
				resourceType: "repository",
			});
			expect(readDec.decision).toBe("allow");

			const dispatchDec = authorizer.authorize({
				actorId: "user-viewer",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
			});
			expect(dispatchDec.decision).toBe("deny");
			expect(dispatchDec.reason).toContain("vertical escalation rejected");

			const approveDec = authorizer.authorize({
				actorId: "user-viewer",
				orgId: "org-test",
				action: "approval:approve",
				resourceType: "approval",
			});
			expect(approveDec.decision).toBe("deny");
			expect(approveDec.reason).toContain("vertical escalation rejected");

			const policyDec = authorizer.authorize({
				actorId: "user-viewer",
				orgId: "org-test",
				action: "policy:create",
				resourceType: "policy",
			});
			expect(policyDec.decision).toBe("deny");
		});

		it("operator can dispatch within scoped repo/env, but cannot approve, edit policy, or breach scopes", () => {
			// Scoped allow
			const dispatchAllowed = authorizer.authorize({
				actorId: "user-operator",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
				repositoryId: "repo-allowed",
				environmentId: "env-sandbox",
			});
			expect(dispatchAllowed.decision).toBe("allow");

			// Out-of-scope repo denial
			const outOfScopeRepo = authorizer.authorize({
				actorId: "user-operator",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
				repositoryId: "repo-forbidden",
				environmentId: "env-sandbox",
			});
			expect(outOfScopeRepo.decision).toBe("deny");
			expect(outOfScopeRepo.reason).toContain("horizontal escalation rejected");
			expect(outOfScopeRepo.reason).toContain("outside granted repository scopes");

			// Out-of-scope env denial
			const outOfScopeEnv = authorizer.authorize({
				actorId: "user-operator",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
				repositoryId: "repo-allowed",
				environmentId: "env-production",
			});
			expect(outOfScopeEnv.decision).toBe("deny");
			expect(outOfScopeEnv.reason).toContain("horizontal escalation rejected");
			expect(outOfScopeEnv.reason).toContain("outside granted environment scopes");

			// Operator cannot approve
			const approveDec = authorizer.authorize({
				actorId: "user-operator",
				orgId: "org-test",
				action: "approval:approve",
				resourceType: "approval",
			});
			expect(approveDec.decision).toBe("deny");

			// Operator cannot configure policy
			const policyDec = authorizer.authorize({
				actorId: "user-operator",
				orgId: "org-test",
				action: "policy:create",
				resourceType: "policy",
			});
			expect(policyDec.decision).toBe("deny");
		});

		it("reviewer can approve, but cannot dispatch or configure policies", () => {
			const approveDec = authorizer.authorize({
				actorId: "user-reviewer",
				orgId: "org-test",
				action: "approval:approve",
				resourceType: "approval",
			});
			expect(approveDec.decision).toBe("allow");

			const dispatchDec = authorizer.authorize({
				actorId: "user-reviewer",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
			});
			expect(dispatchDec.decision).toBe("deny");

			const policyDec = authorizer.authorize({
				actorId: "user-reviewer",
				orgId: "org-test",
				action: "policy:create",
				resourceType: "policy",
			});
			expect(policyDec.decision).toBe("deny");
		});

		it("admin can configure policies, dispatch, and approve, but cannot delete org or manage memberships", () => {
			const policyDec = authorizer.authorize({
				actorId: "user-admin",
				orgId: "org-test",
				action: "policy:create",
				resourceType: "policy",
			});
			expect(policyDec.decision).toBe("allow");

			const dispatchDec = authorizer.authorize({
				actorId: "user-admin",
				orgId: "org-test",
				action: "task:dispatch",
				resourceType: "task",
			});
			expect(dispatchDec.decision).toBe("allow");

			const approveDec = authorizer.authorize({
				actorId: "user-admin",
				orgId: "org-test",
				action: "approval:approve",
				resourceType: "approval",
			});
			expect(approveDec.decision).toBe("allow");

			const orgDeleteDec = authorizer.authorize({
				actorId: "user-admin",
				orgId: "org-test",
				action: "org:delete",
				resourceType: "organization",
			});
			expect(orgDeleteDec.decision).toBe("deny");

			const memberManageDec = authorizer.authorize({
				actorId: "user-admin",
				orgId: "org-test",
				action: "membership:manage",
				resourceType: "membership",
			});
			expect(memberManageDec.decision).toBe("deny");
		});

		it("owner can perform all actions including org deletion and membership management", () => {
			const actions = [
				"org:delete",
				"membership:manage",
				"policy:create",
				"task:dispatch",
				"approval:approve",
				"export:generate",
			];
			for (const action of actions) {
				const dec = authorizer.authorize({
					actorId: "user-owner",
					orgId: "org-test",
					action,
					resourceType: "system",
				});
				expect(dec.decision).toBe("allow");
			}
		});
	});

	describe("3. Separation of Duties", () => {
		it("enforces separation of duties: requester cannot approve their own critical change", () => {
			const store = new ControlPlaneStore();
			const authorizer = new DeterministicAuthorizer({ store });
			const workflow = new ApprovalWorkflowManager(store, authorizer);

			store.createOrganization({ id: "org-sod", name: "SoD Org", createdAt: new Date().toISOString() });

			// Alice is reviewer/admin who requests a change
			store.createPrincipal({
				id: "alice",
				orgId: "org-sod",
				type: "user",
				subject: "alice@example.com",
				name: "Alice",
			});
			store.createMembership({
				orgId: "org-sod",
				principalId: "alice",
				role: "reviewer",
				status: "active",
			});

			// Bob is another reviewer
			store.createPrincipal({
				id: "bob",
				orgId: "org-sod",
				type: "user",
				subject: "bob@example.com",
				name: "Bob",
			});
			store.createMembership({
				orgId: "org-sod",
				principalId: "bob",
				role: "reviewer",
				status: "active",
			});

			const request = workflow.createRequest({
				orgId: "org-sod",
				requesterId: "alice",
				operation: "deploy:production",
				candidateDigest: "sha256:candidate-123",
				planDigest: "sha256:plan-123",
				requiredQuorum: 1,
			});

			expect(request.status).toBe("pending");

			// Alice tries to approve her own request -> must fail!
			expect(() => {
				workflow.approve({
					orgId: "org-sod",
					requestId: request.id,
					approverId: "alice",
					reason: "Self approval attempt",
				});
			}).toThrow(SeparationOfDutiesError);

			// Request remains pending
			expect(store.getApprovalRequest("org-sod", request.id)?.status).toBe("pending");

			// Bob (distinct reviewer) approves -> success!
			const approved = workflow.approve({
				orgId: "org-sod",
				requestId: request.id,
				approverId: "bob",
				reason: "Verified staging metrics and security audit",
			});

			expect(approved.status).toBe("approved");
			expect(approved.approvals).toHaveLength(1);
			expect(approved.approvals[0].approverId).toBe("bob");
			expect(workflow.isApproved("org-sod", request.id, "sha256:candidate-123")).toBe(true);

			store.close();
		});
	});

	describe("4. Quorum Enforcement and Candidate Binding", () => {
		it("requires N distinct authorized approvers and rejects duplicate approvals", () => {
			const store = new ControlPlaneStore();
			const authorizer = new DeterministicAuthorizer({ store });
			const workflow = new ApprovalWorkflowManager(store, authorizer);

			store.createOrganization({ id: "org-quorum", name: "Quorum Org", createdAt: new Date().toISOString() });

			// Requester
			store.createPrincipal({
				id: "requester",
				orgId: "org-quorum",
				type: "user",
				subject: "req@example.com",
				name: "Req",
			});
			store.createMembership({ orgId: "org-quorum", principalId: "requester", role: "operator", status: "active" });

			// Approver 1 & 2
			store.createPrincipal({
				id: "approver-1",
				orgId: "org-quorum",
				type: "user",
				subject: "app1@example.com",
				name: "App1",
			});
			store.createMembership({ orgId: "org-quorum", principalId: "approver-1", role: "reviewer", status: "active" });

			store.createPrincipal({
				id: "approver-2",
				orgId: "org-quorum",
				type: "user",
				subject: "app2@example.com",
				name: "App2",
			});
			store.createMembership({ orgId: "org-quorum", principalId: "approver-2", role: "reviewer", status: "active" });

			const request = workflow.createRequest({
				orgId: "org-quorum",
				requesterId: "requester",
				operation: "release:cut",
				candidateDigest: "sha256:cand-alpha",
				planDigest: "sha256:plan-alpha",
				requiredQuorum: 2,
			});

			// First approval
			const afterFirst = workflow.approve({
				orgId: "org-quorum",
				requestId: request.id,
				approverId: "approver-1",
			});
			expect(afterFirst.status).toBe("pending");
			expect(afterFirst.approvals).toHaveLength(1);
			expect(workflow.isApproved("org-quorum", request.id)).toBe(false);

			// Same approver cannot approve again
			expect(() => {
				workflow.approve({
					orgId: "org-quorum",
					requestId: request.id,
					approverId: "approver-1",
				});
			}).toThrow(DuplicateApproverError);

			// Second distinct approver completes quorum
			const afterSecond = workflow.approve({
				orgId: "org-quorum",
				requestId: request.id,
				approverId: "approver-2",
			});
			expect(afterSecond.status).toBe("approved");
			expect(afterSecond.approvals).toHaveLength(2);
			expect(workflow.isApproved("org-quorum", request.id, "sha256:cand-alpha")).toBe(true);

			// Approving candidate alpha NEVER authorizes candidate beta
			expect(workflow.isApproved("org-quorum", request.id, "sha256:cand-beta")).toBe(false);

			store.close();
		});
	});

	describe("5. Expiry and Revocation", () => {
		it("expired approval requests cannot be approved or used", async () => {
			const store = new ControlPlaneStore();
			const authorizer = new DeterministicAuthorizer({ store });
			const workflow = new ApprovalWorkflowManager(store, authorizer);

			store.createOrganization({ id: "org-exp", name: "Exp Org", createdAt: new Date().toISOString() });
			store.createPrincipal({
				id: "user-req",
				orgId: "org-exp",
				type: "user",
				subject: "r@example.com",
				name: "Req",
			});
			store.createMembership({ orgId: "org-exp", principalId: "user-req", role: "operator", status: "active" });
			store.createPrincipal({
				id: "user-rev",
				orgId: "org-exp",
				type: "user",
				subject: "rev@example.com",
				name: "Rev",
			});
			store.createMembership({ orgId: "org-exp", principalId: "user-rev", role: "reviewer", status: "active" });

			// Request with 20ms expiry
			const req = workflow.createRequest({
				orgId: "org-exp",
				requesterId: "user-req",
				operation: "fast:expire",
				candidateDigest: "sha256:fast",
				planDigest: "sha256:fast",
				expiresInMs: 20,
			});

			await new Promise((resolve) => setTimeout(resolve, 35));

			expect(() => {
				workflow.approve({
					orgId: "org-exp",
					requestId: req.id,
					approverId: "user-rev",
				});
			}).toThrow(ApprovalExpiredError);

			expect(workflow.isApproved("org-exp", req.id)).toBe(false);
			store.close();
		});

		it("suspended user access is immediately denied across all operations", () => {
			const store = new ControlPlaneStore();
			const authorizer = new DeterministicAuthorizer({ store });

			store.createOrganization({ id: "org-susp", name: "Susp Org", createdAt: new Date().toISOString() });
			store.createPrincipal({
				id: "user-bad",
				orgId: "org-susp",
				type: "user",
				subject: "bad@example.com",
				name: "Bad",
			});
			store.createMembership({
				orgId: "org-susp",
				principalId: "user-bad",
				role: "operator",
				status: "active",
			});

			// Initially active
			const activeDec = authorizer.authorize({
				actorId: "user-bad",
				orgId: "org-susp",
				action: "task:read",
				resourceType: "task",
			});
			expect(activeDec.decision).toBe("allow");

			// Suspend user
			store.updateMembership("org-susp", "user-bad", { status: "suspended" });

			// Immediately denied
			const suspDec = authorizer.authorize({
				actorId: "user-bad",
				orgId: "org-susp",
				action: "task:read",
				resourceType: "task",
			});
			expect(suspDec.decision).toBe("deny");
			expect(suspDec.reason).toContain("suspended");

			store.close();
		});
	});

	describe("6. Immutable Audit Log and Provenance", () => {
		it("records every operation as an append-only attributable audit event", () => {
			const store = new ControlPlaneStore();
			const authorizer = new DeterministicAuthorizer({ store });
			const workflow = new ApprovalWorkflowManager(store, authorizer);

			store.createOrganization({ id: "org-audit", name: "Audit Org", createdAt: new Date().toISOString() });
			store.createPrincipal({
				id: "alice",
				orgId: "org-audit",
				type: "user",
				subject: "alice@example.com",
				name: "Alice",
			});
			store.createMembership({ orgId: "org-audit", principalId: "alice", role: "operator", status: "active" });

			store.createPrincipal({
				id: "bob",
				orgId: "org-audit",
				type: "user",
				subject: "bob@example.com",
				name: "Bob",
			});
			store.createMembership({ orgId: "org-audit", principalId: "bob", role: "reviewer", status: "active" });

			const req = workflow.createRequest({
				orgId: "org-audit",
				requesterId: "alice",
				operation: "deploy:staging",
				candidateDigest: "sha256:cand-1",
				planDigest: "sha256:plan-1",
			});

			workflow.approve({
				orgId: "org-audit",
				requestId: req.id,
				approverId: "bob",
				reason: "Looks great",
			});

			const events = store.listAuditEvents("org-audit");
			expect(events.length).toBeGreaterThanOrEqual(2);

			const requestEvent = events.find((e) => e.action === "approval:request_created");
			expect(requestEvent).toBeDefined();
			expect(requestEvent?.actorId).toBe("alice");
			expect(requestEvent?.resourceId).toBe(req.id);

			const approveEvent = events.find((e) => e.action === "approval:quorum_reached");
			expect(approveEvent).toBeDefined();
			expect(approveEvent?.actorId).toBe("bob");
			expect(approveEvent?.details.reason).toBe("Looks great");

			store.close();
		});
	});

	describe("7. Evidence Governance and Verifiable Export Manifests", () => {
		it("generates signed access tokens and detects expiration/tampering", async () => {
			const store = new ControlPlaneStore();
			const governance = new EvidenceGovernanceManager(store);
			const secretKey = "test-secret-key-12345";

			const tokenInfo = governance.generateAccessToken({
				orgId: "org-gov",
				resourceId: "artifact-100",
				secretKey,
				expiresInSeconds: 1,
				scope: "read",
			});

			expect(tokenInfo.token).toBeDefined();

			// Valid token verification
			const payload = governance.verifyAccessToken(tokenInfo.token, secretKey);
			expect(payload.orgId).toBe("org-gov");
			expect(payload.resourceId).toBe("artifact-100");
			expect(payload.scope).toBe("read");

			// Tampered signature verification
			expect(() => {
				governance.verifyAccessToken(tokenInfo.token, "wrong-secret-key");
			}).toThrow(InvalidTokenError);

			// Expired token verification
			await new Promise((resolve) => setTimeout(resolve, 1100));
			expect(() => {
				governance.verifyAccessToken(tokenInfo.token, secretKey);
			}).toThrow(TokenExpiredError);

			store.close();
		});

		it("produces portable export manifests with secret redaction and verifiable checksum", () => {
			const store = new ControlPlaneStore();
			const governance = new EvidenceGovernanceManager(store);

			store.createOrganization({ id: "org-manifest", name: "Manifest Org", createdAt: new Date().toISOString() });
			store.createRepository({ id: "repo-1", orgId: "org-manifest", name: "Repo 1" });
			store.createEnvironment({ id: "env-1", orgId: "org-manifest", name: "Env 1", trustClass: "isolated" });

			// Add evidence record
			governance.registerEvidence({
				id: "ev-1",
				orgId: "org-manifest",
				digest: "sha256:evidence-digest",
				size: 1024,
				type: "verification-report",
				classification: "internal",
				producer: "worker-1",
				metadata: {
					commit: "abcdef",
					sensitive_api_key: "super-secret-password-123", // Must be redacted
				},
			});

			const manifest = governance.generateExportManifest("org-manifest");

			// Check structure
			expect(manifest.organization.id).toBe("org-manifest");
			expect(manifest.checksum.startsWith("sha256:")).toBe(true);
			expect(manifest.resources.repositories).toHaveLength(1);
			expect(manifest.resources.environments).toHaveLength(1);
			expect(manifest.resources.artifacts).toHaveLength(1);

			// Verify secret redaction
			const artifact = manifest.resources.artifacts[0];
			expect(artifact.metadata?.sensitive_api_key).toBe("[REDACTED]");

			// Check integrity verification
			expect(governance.verifyExportManifest(manifest)).toBe(true);

			// Tamper with manifest -> verification must fail
			const tamperedManifest = JSON.parse(JSON.stringify(manifest));
			tamperedManifest.resources.repositories[0].name = "Tampered Name";
			expect(governance.verifyExportManifest(tamperedManifest)).toBe(false);

			store.close();
		});
	});

	describe("8. End-to-End Control Plane HTTP API and Idempotency", () => {
		let api: ControlPlaneApi;
		let baseUrl: string;

		beforeAll(async () => {
			api = new ControlPlaneApi();
			const port = await api.listen(0, "127.0.0.1");
			baseUrl = `http://127.0.0.1:${port}`;
		});

		afterAll(async () => {
			await api.close();
			api.store.close();
		});

		it("bootstraps organization, handles authentication, enforces roles, and respects Idempotency-Key", async () => {
			// 1. Create Organization
			const createOrgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: "org-e2e", name: "E2E Org" }),
			});
			expect(createOrgRes.status).toBe(201);
			const orgData = (await createOrgRes.json()) as { id: string };
			expect(orgData.id).toBe("org-e2e");

			// 2. Direct store bootstrap for owner principal & membership
			api.store.createPrincipal({
				id: "owner-1",
				orgId: "org-e2e",
				type: "user",
				subject: "owner@e2e.com",
				name: "E2E Owner",
			});
			api.store.createMembership({
				orgId: "org-e2e",
				principalId: "owner-1",
				role: "owner",
				status: "active",
			});

			// 3. Owner creates operator principal via API
			const createOpRes = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/principals`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer owner-1",
				},
				body: JSON.stringify({
					id: "operator-1",
					type: "user",
					subject: "op@e2e.com",
					name: "E2E Operator",
				}),
			});
			expect(createOpRes.status).toBe(201);

			// Owner assigns membership with repository scope
			const createMemRes = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/memberships`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer owner-1",
				},
				body: JSON.stringify({
					principalId: "operator-1",
					role: "operator",
					repositoryScopes: ["repo-primary"],
				}),
			});
			expect(createMemRes.status).toBe(201);

			// 4. Create repositories
			api.store.createRepository({ id: "repo-primary", orgId: "org-e2e", name: "Primary Repo" });
			api.store.createRepository({ id: "repo-secondary", orgId: "org-e2e", name: "Secondary Repo" });

			// 5. Test Operator Dispatch inside scope
			const dispatchAllowed = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/dispatch`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer operator-1",
					"Idempotency-Key": "idemp-dispatch-1",
				},
				body: JSON.stringify({
					taskId: "task-001",
					repositoryId: "repo-primary",
				}),
			});
			expect(dispatchAllowed.status).toBe(200);
			const dispatchBody = (await dispatchAllowed.json()) as { status: string };
			expect(dispatchBody.status).toBe("dispatched");

			// Idempotent re-submission returns cached response
			const dispatchIdempotent = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/dispatch`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer operator-1",
					"Idempotency-Key": "idemp-dispatch-1",
				},
				body: JSON.stringify({
					taskId: "task-001",
					repositoryId: "repo-primary",
				}),
			});
			expect(dispatchIdempotent.status).toBe(200);
			expect(dispatchIdempotent.headers.get("x-cache-lookup")).toBe("HIT");

			// 6. Test Operator Dispatch outside scope -> 403 Forbidden
			const dispatchDenied = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/dispatch`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer operator-1",
				},
				body: JSON.stringify({
					taskId: "task-002",
					repositoryId: "repo-secondary",
				}),
			});
			expect(dispatchDenied.status).toBe(403);

			// 7. Test Missing Auth -> 401 Unauthorized
			const unauth = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/dispatch`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ taskId: "task-003" }),
			});
			expect(unauth.status).toBe(401);

			// 8. Test Export Manifest via API
			const exportRes = await fetch(`${baseUrl}/api/v1/organizations/org-e2e/export`, {
				method: "POST",
				headers: {
					Authorization: "Bearer owner-1",
				},
			});
			expect(exportRes.status).toBe(200);
			const exportManifest = (await exportRes.json()) as { checksum: string; auditTrail: unknown[] };
			expect(exportManifest.checksum).toBeDefined();
			expect(exportManifest.auditTrail.length).toBeGreaterThan(0);
		});
	});
});
