import http from "node:http";
import { ApprovalWorkflowManager } from "./approvals.ts";
import { DeterministicAuthorizer } from "./authorizer.ts";
import { EvidenceGovernanceManager } from "./governance.ts";
import { ControlPlaneStore, DuplicateResourceError, ResourceNotFoundError, TenantIsolationError } from "./store.ts";
import type { Environment, Membership, Organization, PolicyRecord, Principal, Repository } from "./types.ts";

export interface ControlPlaneApiOptions {
	store?: ControlPlaneStore;
	authorizer?: DeterministicAuthorizer;
	approvals?: ApprovalWorkflowManager;
	governance?: EvidenceGovernanceManager;
	port?: number;
	host?: string;
	secretKey?: string;
}

interface AuthenticatedContext {
	principalId: string;
	orgId: string;
	membership: Membership;
}

async function parseJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	if (chunks.length === 0) return {};
	const str = Buffer.concat(chunks).toString("utf-8");
	if (!str.trim()) return {};
	try {
		return JSON.parse(str) as Record<string, unknown>;
	} catch {
		throw new Error("Invalid JSON in request body");
	}
}

function sendJson(
	res: http.ServerResponse,
	statusCode: number,
	data: unknown,
	headers: Record<string, string> = {},
): void {
	const body = JSON.stringify(data);
	res.writeHead(statusCode, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(body),
		...headers,
	});
	res.end(body);
}

export class ControlPlaneApi {
	public readonly store: ControlPlaneStore;
	public readonly authorizer: DeterministicAuthorizer;
	public readonly approvals: ApprovalWorkflowManager;
	public readonly governance: EvidenceGovernanceManager;
	private readonly secretKey: string;

	private server: http.Server | null = null;
	private readonly listenPort: number;
	private readonly listenHost: string;
	private boundPort = 0;

	constructor(options: ControlPlaneApiOptions = {}) {
		this.store = options.store ?? new ControlPlaneStore();
		this.authorizer = options.authorizer ?? new DeterministicAuthorizer({ store: this.store });
		this.approvals = options.approvals ?? new ApprovalWorkflowManager(this.store, this.authorizer);
		this.governance = options.governance ?? new EvidenceGovernanceManager(this.store);
		this.listenPort = options.port ?? 0;
		this.listenHost = options.host ?? "127.0.0.1";
		this.secretKey = options.secretKey ?? "cp-default-secret-key-1234567890123456";
	}

	get port(): number {
		return this.boundPort;
	}

	get url(): string {
		return `http://${this.listenHost}:${this.boundPort}`;
	}

	async listen(port?: number, host?: string): Promise<number> {
		const targetPort = port ?? this.listenPort;
		const targetHost = host ?? this.listenHost;

		this.server = http.createServer((req, res) => {
			this.handleRequest(req, res).catch((err) => {
				sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
			});
		});

		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(targetPort, targetHost, () => {
				const addr = this.server!.address();
				if (addr && typeof addr === "object") {
					this.boundPort = addr.port;
				}
				resolve();
			});
		});

		return this.boundPort;
	}

	async close(): Promise<void> {
		if (!this.server) return;
		await new Promise<void>((resolve, reject) => {
			this.server!.close((err) => (err ? reject(err) : resolve()));
		});
		this.server = null;
	}

	private extractPrincipalId(req: http.IncomingMessage): string | undefined {
		const authHeader = req.headers.authorization;
		if (authHeader?.startsWith("Bearer ")) {
			return authHeader.substring(7).trim();
		}
		const xPrincipal = req.headers["x-principal-id"];
		if (typeof xPrincipal === "string" && xPrincipal.trim()) {
			return xPrincipal.trim();
		}
		return undefined;
	}

	private authenticate(req: http.IncomingMessage, orgId: string): AuthenticatedContext {
		const principalId = this.extractPrincipalId(req);
		if (!principalId) {
			const err = new Error("Missing authentication credentials");
			(err as unknown as { statusCode: number }).statusCode = 401;
			throw err;
		}

		const principal = this.store.getPrincipal(orgId, principalId);
		if (!principal) {
			const err = new Error(
				`Principal '${principalId}' not found in organization '${orgId}' (cross-tenant access prohibited)`,
			);
			(err as unknown as { statusCode: number }).statusCode = 403;
			throw err;
		}

		if (principal.orgId !== orgId) {
			const err = new TenantIsolationError("Cross-tenant access prohibited");
			(err as unknown as { statusCode: number }).statusCode = 403;
			throw err;
		}

		const membership = this.store.getMembership(orgId, principalId);
		if (!membership) {
			const err = new Error(`Principal '${principalId}' has no membership in organization '${orgId}'`);
			(err as unknown as { statusCode: number }).statusCode = 403;
			throw err;
		}

		if (membership.status === "suspended") {
			const err = new Error(`Principal '${principalId}' membership is suspended`);
			(err as unknown as { statusCode: number }).statusCode = 403;
			throw err;
		}

		return {
			principalId,
			orgId,
			membership,
		};
	}

	async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const method = req.method?.toUpperCase() ?? "GET";
		const rawUrl = req.url ?? "/";
		const [pathname, queryString] = rawUrl.split("?");
		const searchParams = new URLSearchParams(queryString ?? "");

		// Check idempotency header for mutating requests
		const idempotencyKey = req.headers["idempotency-key"] as string | undefined;

		try {
			// ================= Organization Bootstrap =================
			// POST /api/v1/organizations
			if (method === "POST" && pathname === "/api/v1/organizations") {
				const body = (await parseJsonBody(req)) as Partial<Organization>;
				if (!body.id || !body.name) {
					sendJson(res, 400, { error: "Organization id and name are required" });
					return;
				}
				const org: Organization = {
					id: body.id,
					name: body.name,
					createdAt: body.createdAt ?? new Date().toISOString(),
				};
				const created = this.store.createOrganization(org);
				sendJson(res, 201, created);
				return;
			}

			// GET /api/v1/organizations
			if (method === "GET" && pathname === "/api/v1/organizations") {
				const orgs = this.store.listOrganizations();
				sendJson(res, 200, { organizations: orgs });
				return;
			}

			// Tenant-scoped routing: /api/v1/organizations/:orgId/...
			const orgMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)(\/.*)?$/);
			if (!orgMatch) {
				sendJson(res, 404, { error: "Route not found" });
				return;
			}

			const orgId = decodeURIComponent(orgMatch[1]);
			const subPath = orgMatch[2] ?? "";

			// Check organization existence
			const org = this.store.getOrganization(orgId);
			if (!org) {
				sendJson(res, 404, { error: `Organization '${orgId}' not found` });
				return;
			}

			// GET /api/v1/organizations/:orgId
			if (method === "GET" && (!subPath || subPath === "/")) {
				sendJson(res, 200, org);
				return;
			}

			// DELETE /api/v1/organizations/:orgId
			if (method === "DELETE" && (!subPath || subPath === "/")) {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "org:delete",
					resourceType: "organization",
					resourceId: orgId,
				});
				this.store.deleteOrganization(orgId);
				sendJson(res, 204, {});
				return;
			}

			// Idempotency check for mutating subpath requests
			if (idempotencyKey && method !== "GET") {
				const existingRecord = this.store.getIdempotencyRecord(orgId, idempotencyKey);
				if (existingRecord) {
					sendJson(res, existingRecord.statusCode, existingRecord.response, {
						"X-Cache-Lookup": "HIT",
					});
					return;
				}
			}

			// ================= Principals =================
			// POST /api/v1/organizations/:orgId/principals
			if (method === "POST" && subPath === "/principals") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "membership:manage",
					resourceType: "principal",
				});
				const body = (await parseJsonBody(req)) as Partial<Principal>;
				if (!body.id || !body.type || !body.subject || !body.name) {
					sendJson(res, 400, { error: "Missing required principal fields (id, type, subject, name)" });
					return;
				}
				const principal: Principal = {
					id: body.id,
					orgId,
					type: body.type,
					subject: body.subject,
					name: body.name,
				};
				const created = this.store.createPrincipal(principal);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, created);
				}
				sendJson(res, 201, created);
				return;
			}

			// GET /api/v1/organizations/:orgId/principals
			if (method === "GET" && subPath === "/principals") {
				this.authenticate(req, orgId);
				const principals = this.store.listPrincipals(orgId);
				sendJson(res, 200, { principals });
				return;
			}

			// ================= Memberships =================
			// POST /api/v1/organizations/:orgId/memberships
			if (method === "POST" && subPath === "/memberships") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "membership:manage",
					resourceType: "membership",
				});
				const body = (await parseJsonBody(req)) as Partial<Membership>;
				if (!body.principalId || !body.role) {
					sendJson(res, 400, { error: "principalId and role are required" });
					return;
				}
				const membership: Membership = {
					orgId,
					principalId: body.principalId,
					role: body.role,
					status: body.status ?? "active",
					repositoryScopes: body.repositoryScopes,
					environmentScopes: body.environmentScopes,
				};
				const created = this.store.createMembership(membership);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, created);
				}
				sendJson(res, 201, created);
				return;
			}

			// PATCH /api/v1/organizations/:orgId/memberships/:principalId
			const membershipMatch = subPath.match(/^\/memberships\/([^/]+)$/);
			if (membershipMatch) {
				const targetPrincipalId = decodeURIComponent(membershipMatch[1]);
				if (method === "GET") {
					this.authenticate(req, orgId);
					const membership = this.store.getMembership(orgId, targetPrincipalId);
					if (!membership) {
						sendJson(res, 404, { error: "Membership not found" });
						return;
					}
					sendJson(res, 200, membership);
					return;
				}
				if (method === "PATCH") {
					const auth = this.authenticate(req, orgId);
					this.authorizer.assertAuthorized({
						actorId: auth.principalId,
						orgId,
						action: "membership:manage",
						resourceType: "membership",
						resourceId: targetPrincipalId,
					});
					const updates = (await parseJsonBody(req)) as Partial<Membership>;
					const updated = this.store.updateMembership(orgId, targetPrincipalId, updates);
					if (idempotencyKey) {
						this.store.saveIdempotencyRecord(orgId, idempotencyKey, 200, updated);
					}
					sendJson(res, 200, updated);
					return;
				}
			}

			// ================= Repositories =================
			// POST /api/v1/organizations/:orgId/repositories
			if (method === "POST" && subPath === "/repositories") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "repo:create",
					resourceType: "repository",
				});
				const body = (await parseJsonBody(req)) as Partial<Repository>;
				if (!body.id || !body.name) {
					sendJson(res, 400, { error: "id and name are required for repository" });
					return;
				}
				const repo: Repository = {
					id: body.id,
					orgId,
					name: body.name,
					defaultPolicyId: body.defaultPolicyId,
				};
				const created = this.store.createRepository(repo);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, created);
				}
				sendJson(res, 201, created);
				return;
			}

			// GET /api/v1/organizations/:orgId/repositories
			if (method === "GET" && subPath === "/repositories") {
				this.authenticate(req, orgId);
				const repositories = this.store.listRepositories(orgId);
				sendJson(res, 200, { repositories });
				return;
			}

			// GET /api/v1/organizations/:orgId/repositories/:id
			const repoMatch = subPath.match(/^\/repositories\/([^/]+)$/);
			if (repoMatch && method === "GET") {
				const repoId = decodeURIComponent(repoMatch[1]);
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "repo:read",
					resourceType: "repository",
					resourceId: repoId,
					repositoryId: repoId,
				});
				const repo = this.store.getRepository(orgId, repoId);
				if (!repo) {
					sendJson(res, 404, { error: `Repository '${repoId}' not found` });
					return;
				}
				sendJson(res, 200, repo);
				return;
			}

			// ================= Environments =================
			// POST /api/v1/organizations/:orgId/environments
			if (method === "POST" && subPath === "/environments") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "env:create",
					resourceType: "environment",
				});
				const body = (await parseJsonBody(req)) as Partial<Environment>;
				if (!body.id || !body.name || !body.trustClass) {
					sendJson(res, 400, { error: "id, name, and trustClass are required for environment" });
					return;
				}
				const env: Environment = {
					id: body.id,
					orgId,
					name: body.name,
					trustClass: body.trustClass,
				};
				const created = this.store.createEnvironment(env);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, created);
				}
				sendJson(res, 201, created);
				return;
			}

			// GET /api/v1/organizations/:orgId/environments
			if (method === "GET" && subPath === "/environments") {
				this.authenticate(req, orgId);
				const environments = this.store.listEnvironments(orgId);
				sendJson(res, 200, { environments });
				return;
			}

			// ================= Policies =================
			// POST /api/v1/organizations/:orgId/policies
			if (method === "POST" && subPath === "/policies") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "policy:create",
					resourceType: "policy",
				});
				const body = (await parseJsonBody(req)) as Partial<PolicyRecord>;
				if (!body.id || !body.name || !body.digest || !body.rules) {
					sendJson(res, 400, { error: "id, name, digest, and rules are required for policy" });
					return;
				}
				const policy: PolicyRecord = {
					id: body.id,
					orgId,
					name: body.name,
					version: body.version ?? 1,
					digest: body.digest,
					rules: body.rules,
					createdAt: body.createdAt ?? new Date().toISOString(),
				};
				const created = this.store.createPolicy(policy);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, created);
				}
				sendJson(res, 201, created);
				return;
			}

			// GET /api/v1/organizations/:orgId/policies
			if (method === "GET" && subPath === "/policies") {
				this.authenticate(req, orgId);
				const policies = this.store.listPolicies(orgId);
				sendJson(res, 200, { policies });
				return;
			}

			// ================= Approval Requests =================
			// POST /api/v1/organizations/:orgId/approvals
			if (method === "POST" && subPath === "/approvals") {
				const auth = this.authenticate(req, orgId);
				const body = (await parseJsonBody(req)) as {
					id?: string;
					operation: string;
					candidateDigest: string;
					planDigest: string;
					requiredQuorum?: number;
					expiresInMs?: number;
					policyDigest?: string;
				};
				if (!body.operation || !body.candidateDigest || !body.planDigest) {
					sendJson(res, 400, { error: "operation, candidateDigest, and planDigest are required" });
					return;
				}
				const request = this.approvals.createRequest({
					id: body.id,
					orgId,
					requesterId: auth.principalId,
					operation: body.operation,
					candidateDigest: body.candidateDigest,
					planDigest: body.planDigest,
					requiredQuorum: body.requiredQuorum,
					expiresInMs: body.expiresInMs,
					policyDigest: body.policyDigest,
				});
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 201, request);
				}
				sendJson(res, 201, request);
				return;
			}

			// GET /api/v1/organizations/:orgId/approvals/:id
			const approvalMatch = subPath.match(/^\/approvals\/([^/]+)$/);
			if (approvalMatch && method === "GET") {
				const approvalId = decodeURIComponent(approvalMatch[1]);
				this.authenticate(req, orgId);
				const approval = this.store.getApprovalRequest(orgId, approvalId);
				if (!approval) {
					sendJson(res, 404, { error: `Approval request '${approvalId}' not found` });
					return;
				}
				sendJson(res, 200, approval);
				return;
			}

			// POST /api/v1/organizations/:orgId/approvals/:id/approve
			const approveActionMatch = subPath.match(/^\/approvals\/([^/]+)\/approve$/);
			if (approveActionMatch && method === "POST") {
				const approvalId = decodeURIComponent(approveActionMatch[1]);
				const auth = this.authenticate(req, orgId);
				const body = (await parseJsonBody(req)) as { reason?: string };
				const approved = this.approvals.approve({
					orgId,
					requestId: approvalId,
					approverId: auth.principalId,
					reason: body.reason,
				});
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 200, approved);
				}
				sendJson(res, 200, approved);
				return;
			}

			// POST /api/v1/organizations/:orgId/approvals/:id/reject
			const rejectActionMatch = subPath.match(/^\/approvals\/([^/]+)\/reject$/);
			if (rejectActionMatch && method === "POST") {
				const approvalId = decodeURIComponent(rejectActionMatch[1]);
				const auth = this.authenticate(req, orgId);
				const body = (await parseJsonBody(req)) as { reason?: string };
				if (!body.reason) {
					sendJson(res, 400, { error: "Rejection reason is required" });
					return;
				}
				const rejected = this.approvals.reject({
					orgId,
					requestId: approvalId,
					actorId: auth.principalId,
					reason: body.reason,
				});
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 200, rejected);
				}
				sendJson(res, 200, rejected);
				return;
			}

			// ================= Task Dispatch =================
			// POST /api/v1/organizations/:orgId/dispatch
			if (method === "POST" && subPath === "/dispatch") {
				const auth = this.authenticate(req, orgId);
				const body = (await parseJsonBody(req)) as {
					taskId?: string;
					repositoryId?: string;
					environmentId?: string;
					command?: string;
				};

				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "task:dispatch",
					resourceType: "task",
					resourceId: body.taskId,
					repositoryId: body.repositoryId,
					environmentId: body.environmentId,
				});

				const result = {
					status: "dispatched",
					taskId: body.taskId ?? `task-${Date.now()}`,
					repositoryId: body.repositoryId,
					environmentId: body.environmentId,
					dispatchedBy: auth.principalId,
				};

				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 200, result);
				}
				sendJson(res, 200, result);
				return;
			}

			// ================= Artifact Access Tokens =================
			// POST /api/v1/organizations/:orgId/artifacts/:id/token
			const artifactTokenMatch = subPath.match(/^\/artifacts\/([^/]+)\/token$/);
			if (artifactTokenMatch && method === "POST") {
				const artifactId = decodeURIComponent(artifactTokenMatch[1]);
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "evidence:read",
					resourceType: "evidence",
					resourceId: artifactId,
				});
				const token = this.governance.generateAccessToken({
					orgId,
					resourceId: artifactId,
					secretKey: this.secretKey,
				});
				sendJson(res, 200, token);
				return;
			}

			// ================= Audit Log =================
			// GET /api/v1/organizations/:orgId/audit
			if (method === "GET" && subPath === "/audit") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "audit:read",
					resourceType: "audit",
				});
				const actorFilter = searchParams.get("actorId") ?? undefined;
				const resourceTypeFilter = searchParams.get("resourceType") ?? undefined;
				const actionFilter = searchParams.get("action") ?? undefined;
				const sinceFilter = searchParams.get("since") ?? undefined;

				const events = this.store.listAuditEvents(orgId, {
					actorId: actorFilter,
					resourceType: resourceTypeFilter,
					action: actionFilter,
					since: sinceFilter,
				});
				sendJson(res, 200, { events });
				return;
			}

			// ================= Evidence Export Manifest =================
			// POST /api/v1/organizations/:orgId/export
			if (method === "POST" && subPath === "/export") {
				const auth = this.authenticate(req, orgId);
				this.authorizer.assertAuthorized({
					actorId: auth.principalId,
					orgId,
					action: "export:generate",
					resourceType: "export",
				});
				const manifest = this.governance.generateExportManifest(orgId, auth.principalId);
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgId, idempotencyKey, 200, manifest);
				}
				sendJson(res, 200, manifest);
				return;
			}

			sendJson(res, 404, { error: `Route '${pathname}' not found` });
		} catch (error: unknown) {
			const statusCode =
				(error as { statusCode?: number })?.statusCode ??
				(error instanceof DuplicateResourceError
					? 409
					: error instanceof ResourceNotFoundError
						? 404
						: error instanceof TenantIsolationError
							? 403
							: (error as Error).name === "AuthorizationError" ||
									(error as Error).name === "SeparationOfDutiesError" ||
									(error as Error).name === "DuplicateApproverError" ||
									(error as Error).name === "ApprovalExpiredError" ||
									(error as Error).name === "ApprovalStateError"
								? 403
								: 400);

			sendJson(res, statusCode, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
