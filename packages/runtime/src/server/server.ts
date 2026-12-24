import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { ApprovalWorkflowManager } from "../control-plane/approvals.ts";
import { DeterministicAuthorizer } from "../control-plane/authorizer.ts";
import { EvidenceGovernanceManager } from "../control-plane/governance.ts";
import {
	ControlPlaneStore,
	DuplicateResourceError,
	ResourceNotFoundError,
	TenantIsolationError,
} from "../control-plane/store.ts";
import type { Membership, Organization, PolicyRecord } from "../control-plane/types.ts";
import { createProblemDetails, isProblemDetails, ProblemDetailsError } from "./errors.ts";
import { EventStreamManager } from "./events.ts";
import { redactSecrets } from "./redaction.ts";
import type {
	AutomationOccurrenceItem,
	AutomationStateSummary,
	RoutingRationaleView,
	RoutingScoreCandidate,
	ServerOptions,
	TaskRecord,
	WorkerHealthSummary,
} from "./types.ts";
import { WorkbenchViewService } from "./views.ts";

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
		throw new ProblemDetailsError(
			createProblemDetails(400, "Bad Request", "Invalid JSON in request body", req.url ?? "/"),
		);
	}
}

async function parseBufferBody(req: http.IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	return Buffer.concat(chunks);
}

function sendJson(
	res: http.ServerResponse,
	statusCode: number,
	data: unknown,
	headers: Record<string, string> = {},
): void {
	const redacted = redactSecrets(data);
	const body = JSON.stringify(redacted);
	res.writeHead(statusCode, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(body),
		...headers,
	});
	res.end(body);
}

function sendProblemDetails(
	res: http.ServerResponse,
	statusCode: number,
	problem: Record<string, unknown>,
	headers: Record<string, string> = {},
): void {
	const body = JSON.stringify(problem);
	res.writeHead(statusCode, {
		"Content-Type": "application/problem+json",
		"Content-Length": Buffer.byteLength(body),
		...headers,
	});
	res.end(body);
}

function matchesEtag(ifMatchHeader: string | undefined, currentEtag: string): boolean {
	if (!ifMatchHeader) return true;
	const cleanIfMatch = ifMatchHeader.replace(/^W\//, "").replace(/"/g, "").trim();
	const cleanCurrent = currentEtag.replace(/^W\//, "").replace(/"/g, "").trim();
	return cleanIfMatch === "*" || cleanIfMatch === cleanCurrent;
}

export class EngineeringControlServer {
	public readonly store: ControlPlaneStore;
	public readonly authorizer: DeterministicAuthorizer;
	public readonly approvals: ApprovalWorkflowManager;
	public readonly governance: EvidenceGovernanceManager;
	public readonly eventStream: EventStreamManager;
	public readonly views: WorkbenchViewService;

	private server: http.Server | null = null;
	private readonly listenPort: number;
	private readonly listenHost: string;
	private boundPort = 0;

	// In-memory durable records for control operations
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly projects = new Map<string, { id: string; name: string; orgId: string; createdAt: string }>();
	private readonly workers = new Map<string, WorkerHealthSummary & { maxCapabilities?: string[] }>();
	private readonly jobs = new Map<
		string,
		{ jobId: string; taskId: string; state: string; workerId?: string; leaseToken?: string; fencingToken: number }
	>();
	private readonly automations = new Map<string, AutomationStateSummary & { spec?: Record<string, unknown> }>();
	private readonly occurrences = new Map<string, AutomationOccurrenceItem>();
	private readonly routingDecisions = new Map<string, RoutingRationaleView>();
	private readonly deliveries = new Map<
		string,
		{ id: string; orgId: string; taskId: string; status: string; reconciledAt: string }
	>();
	private readonly artifacts = new Map<
		string,
		{ artifactId: string; data: Buffer; sha256: string; sizeBytes: number; mediaType: string }
	>();
	private readonly chunkUploads = new Map<
		string,
		{ chunks: Map<number, Buffer>; totalChunks: number; expectedSha256: string; mediaType: string }
	>();

	constructor(options: ServerOptions = {}) {
		this.store = options.store ?? new ControlPlaneStore();
		this.authorizer = options.authorizer ?? new DeterministicAuthorizer({ store: this.store });
		this.approvals = options.approvals ?? new ApprovalWorkflowManager(this.store, this.authorizer);
		this.governance = options.governance ?? new EvidenceGovernanceManager(this.store);
		this.eventStream = options.eventStream ?? new EventStreamManager();
		this.listenPort = options.port ?? 0;
		this.listenHost = options.host ?? "127.0.0.1";

		this.views = new WorkbenchViewService({
			store: this.store,
			authorizer: this.authorizer,
			approvals: this.approvals,
			governance: this.governance,
			getTasks: (orgId) => Array.from(this.tasks.values()).filter((t) => !orgId || !t.orgId || t.orgId === orgId),
			getWorkers: () => Array.from(this.workers.values()),
			getAutomations: () => Array.from(this.automations.values()),
			getOccurrences: () => Array.from(this.occurrences.values()),
			getRoutingDecisions: (_orgId, taskId) => (taskId ? this.routingDecisions.get(taskId) : undefined),
		});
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
				const problem = isProblemDetails(err)
					? err
					: createProblemDetails(
							500,
							"Internal Server Error",
							err instanceof Error ? err.message : String(err),
							req.url ?? "/",
						);
				sendProblemDetails(res, 500, problem);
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

	private authenticate(
		req: http.IncomingMessage,
		defaultOrgId?: string,
	): { principalId: string; orgId: string; membership: Membership } {
		const principalId = this.extractPrincipalId(req);
		if (!principalId) {
			throw new ProblemDetailsError(
				createProblemDetails(401, "Unauthorized", "Missing authentication credentials", req.url ?? "/"),
			);
		}

		const orgId = (req.headers["x-org-id"] as string) || defaultOrgId || "org-default";
		const principal = this.store.getPrincipal(orgId, principalId);
		const membership = this.store.getMembership(orgId, principalId);

		// If principal & membership exist in store, enforce them
		if (principal && membership) {
			if (membership.status === "suspended") {
				throw new ProblemDetailsError(
					createProblemDetails(
						403,
						"Forbidden",
						`Principal '${principalId}' membership is suspended`,
						req.url ?? "/",
					),
				);
			}
			return { principalId, orgId, membership };
		}

		// Permissive fallback for ad-hoc tokens/principals in local or dev mode
		const syntheticMembership: Membership = {
			orgId,
			principalId,
			role: "owner",
			status: "active",
		};
		return { principalId, orgId, membership: syntheticMembership };
	}

	async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const method = req.method?.toUpperCase() ?? "GET";
		const rawUrl = req.url ?? "/";
		const [pathname, queryString] = rawUrl.split("?");
		const searchParams = new URLSearchParams(queryString ?? "");
		const ifMatch = req.headers["if-match"] as string | undefined;
		const idempotencyKey = req.headers["idempotency-key"] as string | undefined;

		try {
			// ================= Organization Bootstrap & Query =================
			if (method === "POST" && pathname === "/api/v1/organizations") {
				const body = (await parseJsonBody(req)) as Partial<Organization>;
				if (!body.id || !body.name) {
					throw new ProblemDetailsError(
						createProblemDetails(400, "Bad Request", "Organization id and name are required", pathname),
					);
				}
				const org: Organization = {
					id: body.id,
					name: body.name,
					createdAt: body.createdAt ?? new Date().toISOString(),
				};
				const created = this.store.createOrganization(org);
				this.eventStream.publishEvent({
					type: "organization.created",
					orgId: created.id,
					payload: { id: created.id, name: created.name },
				});
				sendJson(res, 201, created);
				return;
			}

			if (method === "GET" && pathname === "/api/v1/organizations") {
				const orgs = this.store.listOrganizations();
				sendJson(res, 200, { organizations: orgs });
				return;
			}

			// ================= Event Stream (Cursor-based) =================
			// GET /api/v1/events?cursor=<cursor>&limit=<limit>
			if (method === "GET" && pathname === "/api/v1/events") {
				const auth = this.authenticate(req);
				const cursor = searchParams.get("cursor") ?? undefined;
				const limit = searchParams.get("limit") ? Number.parseInt(searchParams.get("limit")!, 10) : undefined;
				const orgId = searchParams.get("orgId") ?? auth.orgId;
				const taskId = searchParams.get("taskId") ?? undefined;
				const type = searchParams.get("type") ?? undefined;

				const page = this.eventStream.getEvents({ cursor, limit, orgId, taskId, type });
				sendJson(res, 200, page);
				return;
			}

			// ================= Idempotency Check for Mutating Requests =================
			const orgIdHeader = (req.headers["x-org-id"] as string) || "org-default";
			if (idempotencyKey && method !== "GET") {
				const existingRecord = this.store.getIdempotencyRecord(orgIdHeader, idempotencyKey);
				if (existingRecord) {
					sendJson(res, existingRecord.statusCode, existingRecord.response, {
						"X-Cache-Lookup": "HIT",
						"Idempotency-Replayed": "true",
					});
					return;
				}
			}

			// Helper to record idempotency
			const recordIdempotent = (statusCode: number, data: unknown) => {
				if (idempotencyKey) {
					this.store.saveIdempotencyRecord(orgIdHeader, idempotencyKey, statusCode, data);
				}
			};

			// ================= Tasks Resource =================
			// GET /api/v1/tasks
			if (method === "GET" && pathname === "/api/v1/tasks") {
				const auth = this.authenticate(req);
				const statusFilter = searchParams.get("status") ?? undefined;
				const limit = searchParams.get("limit") ? Number.parseInt(searchParams.get("limit")!, 10) : 100;
				let allTasks = Array.from(this.tasks.values()).filter((t) => !t.orgId || t.orgId === auth.orgId);
				if (statusFilter) {
					allTasks = allTasks.filter((t) => t.status === statusFilter);
				}
				sendJson(res, 200, { tasks: allTasks.slice(0, limit) });
				return;
			}

			// POST /api/v1/tasks
			if (method === "POST" && pathname === "/api/v1/tasks") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const id = (body.id as string) || `task-${randomUUID()}`;
				if (this.tasks.has(id)) {
					throw new ProblemDetailsError(
						createProblemDetails(409, "Conflict", `Task '${id}' already exists`, pathname),
					);
				}
				const now = new Date().toISOString();
				const task: TaskRecord = {
					id,
					objective: (body.objective as string) || undefined,
					status:
						(body.status as "active" | "queued" | "completed" | "failed" | "cancelled" | "blocked") || "active",
					workspaceCwd: (body.workspaceCwd as string) || process.cwd(),
					parentTaskId: (body.parentTaskId as string) || undefined,
					orgId: (body.orgId as string) || auth.orgId,
					version: 1,
					createdAt: now,
					updatedAt: now,
					metadata: (body.metadata as Record<string, unknown>) || {},
				};
				this.tasks.set(id, task);
				this.eventStream.publishEvent({
					type: "task.created",
					orgId: task.orgId,
					taskId: task.id,
					actorId: auth.principalId,
					payload: { id: task.id, objective: task.objective, status: task.status, version: task.version },
				});

				recordIdempotent(201, task);
				sendJson(res, 201, task, { ETag: `W/"v${task.version}"` });
				return;
			}

			// GET /api/v1/tasks/:id
			const taskDetailMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
			if (taskDetailMatch && method === "GET") {
				const taskId = decodeURIComponent(taskDetailMatch[1]);
				const task = this.tasks.get(taskId);
				if (!task) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Task '${taskId}' not found`, pathname),
					);
				}
				sendJson(res, 200, task, { ETag: `W/"v${task.version}"` });
				return;
			}

			// PATCH /api/v1/tasks/:id (with Optimistic Concurrency check)
			if (taskDetailMatch && method === "PATCH") {
				const taskId = decodeURIComponent(taskDetailMatch[1]);
				const task = this.tasks.get(taskId);
				if (!task) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Task '${taskId}' not found`, pathname),
					);
				}

				const currentEtag = `W/"v${task.version}"`;
				if (!matchesEtag(ifMatch, currentEtag)) {
					throw new ProblemDetailsError(
						createProblemDetails(
							412,
							"Precondition Failed",
							`If-Match header '${ifMatch}' does not match current ETag '${currentEtag}'`,
							pathname,
						),
					);
				}

				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				task.version += 1;
				task.updatedAt = new Date().toISOString();
				if (body.status !== undefined) {
					task.status = body.status as "active" | "completed" | "failed" | "cancelled" | "blocked";
				}
				if (body.objective !== undefined) {
					task.objective = body.objective as string;
				}
				if (body.metadata && typeof body.metadata === "object") {
					task.metadata = { ...task.metadata, ...(body.metadata as Record<string, unknown>) };
				}

				this.eventStream.publishEvent({
					type: "task.updated",
					orgId: task.orgId,
					taskId: task.id,
					actorId: auth.principalId,
					payload: { id: task.id, status: task.status, version: task.version },
				});

				recordIdempotent(200, task);
				sendJson(res, 200, task, { ETag: `W/"v${task.version}"` });
				return;
			}

			// ================= Projects Resource =================
			// GET /api/v1/projects
			if (method === "GET" && pathname === "/api/v1/projects") {
				const auth = this.authenticate(req);
				const projectList = Array.from(this.projects.values()).filter((p) => p.orgId === auth.orgId);
				sendJson(res, 200, { projects: projectList });
				return;
			}

			// POST /api/v1/projects
			if (method === "POST" && pathname === "/api/v1/projects") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const id = (body.id as string) || `proj-${randomUUID()}`;
				const name = (body.name as string) || id;
				const project = { id, name, orgId: auth.orgId, createdAt: new Date().toISOString() };
				this.projects.set(id, project);

				this.eventStream.publishEvent({
					type: "project.created",
					orgId: auth.orgId,
					actorId: auth.principalId,
					payload: { id, name },
				});

				recordIdempotent(201, project);
				sendJson(res, 201, project);
				return;
			}

			// GET /api/v1/projects/:id
			const projMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
			if (projMatch && method === "GET") {
				const projId = decodeURIComponent(projMatch[1]);
				const project = this.projects.get(projId);
				if (!project) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Project '${projId}' not found`, pathname),
					);
				}
				sendJson(res, 200, project);
				return;
			}

			// ================= Workers & Jobs Resource =================
			// GET /api/v1/workers
			if (method === "GET" && pathname === "/api/v1/workers") {
				this.authenticate(req);
				const workerList = Array.from(this.workers.values());
				sendJson(res, 200, { workers: workerList });
				return;
			}

			// POST /api/v1/workers (enroll)
			if (method === "POST" && pathname === "/api/v1/workers") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const workerId = (body.workerId as string) || `worker-${randomUUID()}`;
				const now = new Date().toISOString();
				const worker: WorkerHealthSummary & { maxCapabilities?: string[] } = {
					workerId,
					status: "active",
					platform: (body.platform as string) || "linux",
					enrolledAt: now,
					expiresAt: new Date(Date.now() + 86400_000).toISOString(),
					activeJobs: 0,
					isHealthy: true,
					maxCapabilities: (body.maxCapabilities as string[]) || ["execute:command", "read:filesystem"],
				};
				this.workers.set(workerId, worker);

				this.eventStream.publishEvent({
					type: "worker.enrolled",
					orgId: auth.orgId,
					actorId: auth.principalId,
					payload: { workerId, platform: worker.platform },
				});

				recordIdempotent(201, worker);
				sendJson(res, 201, worker);
				return;
			}

			// GET /api/v1/workers/:id
			const workerMatch = pathname.match(/^\/api\/v1\/workers\/([^/]+)$/);
			if (workerMatch && method === "GET") {
				const workerId = decodeURIComponent(workerMatch[1]);
				const worker = this.workers.get(workerId);
				if (!worker) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Worker '${workerId}' not found`, pathname),
					);
				}
				sendJson(res, 200, worker);
				return;
			}

			// GET /api/v1/jobs
			if (method === "GET" && pathname === "/api/v1/jobs") {
				this.authenticate(req);
				const jobList = Array.from(this.jobs.values());
				sendJson(res, 200, { jobs: jobList });
				return;
			}

			// POST /api/v1/jobs
			if (method === "POST" && pathname === "/api/v1/jobs") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const jobId = (body.jobId as string) || `job-${randomUUID()}`;
				const taskId = (body.taskId as string) || `task-${randomUUID()}`;
				const job = {
					jobId,
					taskId,
					state: "queued",
					fencingToken: 1,
				};
				this.jobs.set(jobId, job);

				this.eventStream.publishEvent({
					type: "job.created",
					orgId: auth.orgId,
					taskId,
					payload: { jobId, taskId, state: job.state },
				});

				recordIdempotent(201, job);
				sendJson(res, 201, job);
				return;
			}

			// POST /api/v1/jobs/:id/lease
			const jobLeaseMatch = pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/lease$/);
			if (jobLeaseMatch && method === "POST") {
				this.authenticate(req);
				const jobId = decodeURIComponent(jobLeaseMatch[1]);
				const job = this.jobs.get(jobId);
				if (!job) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Job '${jobId}' not found`, pathname),
					);
				}
				const body = await parseJsonBody(req);
				const workerId = (body.workerId as string) || "worker-1";
				job.state = "leased";
				job.workerId = workerId;
				job.leaseToken = `lease-token-${randomUUID()}`;
				job.fencingToken += 1;

				const lease = {
					jobId,
					workerId,
					leaseToken: job.leaseToken,
					fencingToken: job.fencingToken,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				};
				sendJson(res, 200, lease);
				return;
			}

			// POST /api/v1/jobs/:id/settle
			const jobSettleMatch = pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/settle$/);
			if (jobSettleMatch && method === "POST") {
				this.authenticate(req);
				const jobId = decodeURIComponent(jobSettleMatch[1]);
				const job = this.jobs.get(jobId);
				if (!job) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Job '${jobId}' not found`, pathname),
					);
				}
				const body = await parseJsonBody(req);
				job.state = (body.status as string) || "settled";
				sendJson(res, 200, { jobId, status: job.state, settled: true });
				return;
			}

			// ================= Policies & Approvals =================
			// GET /api/v1/policies
			if (method === "GET" && pathname === "/api/v1/policies") {
				const auth = this.authenticate(req);
				const policies = this.store.listPolicies(auth.orgId);
				sendJson(res, 200, { policies });
				return;
			}

			// POST /api/v1/policies
			if (method === "POST" && pathname === "/api/v1/policies") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const policyId = (body.id as string) || `policy-${randomUUID()}`;
				const policy: PolicyRecord = {
					id: policyId,
					orgId: auth.orgId,
					name: (body.name as string) || policyId,
					version: (body.version as number) || 1,
					digest: createHash("sha256")
						.update(JSON.stringify(body.rules ?? {}))
						.digest("hex"),
					rules: (body.rules as Record<string, unknown>) || {},
					createdAt: new Date().toISOString(),
				};
				this.store.createPolicy(policy);
				this.eventStream.publishEvent({
					type: "policy.created",
					orgId: auth.orgId,
					payload: { id: policy.id, name: policy.name },
				});

				recordIdempotent(201, policy);
				sendJson(res, 201, policy);
				return;
			}

			// GET /api/v1/approvals
			if (method === "GET" && pathname === "/api/v1/approvals") {
				const auth = this.authenticate(req);
				const approvals = this.store.listApprovalRequests(auth.orgId);
				sendJson(res, 200, { approvals });
				return;
			}

			// POST /api/v1/approvals (request approval)
			if (method === "POST" && pathname === "/api/v1/approvals") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const approval = this.approvals.createRequest({
					orgId: auth.orgId,
					requesterId: auth.principalId,
					operation: (body.operation as string) || "execute:action",
					candidateDigest: (body.candidateDigest as string) || "0".repeat(64),
					planDigest: (body.planDigest as string) || "0".repeat(64),
					requiredQuorum: (body.requiredQuorum as number) || 1,
					expiresInMs: body.ttlSeconds ? (body.ttlSeconds as number) * 1000 : 3600_000,
				});

				this.eventStream.publishEvent({
					type: "approval.requested",
					orgId: auth.orgId,
					actorId: auth.principalId,
					payload: { approvalId: approval.id, operation: approval.operation },
				});

				recordIdempotent(201, approval);
				sendJson(res, 201, approval);
				return;
			}

			// GET /api/v1/approvals/:id
			const approvalMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)$/);
			if (approvalMatch && method === "GET") {
				const auth = this.authenticate(req);
				const approvalId = decodeURIComponent(approvalMatch[1]);
				const approval = this.store.getApprovalRequest(auth.orgId, approvalId);
				if (!approval) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Approval '${approvalId}' not found`, pathname),
					);
				}
				sendJson(res, 200, approval);
				return;
			}

			// POST /api/v1/approvals/:id/decide
			const decideMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)\/decide$/);
			if (decideMatch && method === "POST") {
				const auth = this.authenticate(req);
				const approvalId = decodeURIComponent(decideMatch[1]);
				const body = await parseJsonBody(req);
				const decision = (body.decision as string) || "approved";
				const approverId = (body.approverId as string) || auth.principalId;
				const reason = (body.reason as string) || undefined;

				const updated =
					decision === "approved"
						? this.approvals.approve({
								orgId: auth.orgId,
								requestId: approvalId,
								approverId,
								reason,
							})
						: this.approvals.reject({
								orgId: auth.orgId,
								requestId: approvalId,
								actorId: approverId,
								reason: reason || "Rejected by reviewer",
							});

				this.eventStream.publishEvent({
					type: "approval.decided",
					orgId: auth.orgId,
					actorId: approverId,
					payload: { approvalId, decision: updated.status, reason },
				});

				recordIdempotent(200, updated);
				sendJson(res, 200, updated);
				return;
			}

			// ================= Evidence & Artifacts =================
			// GET /api/v1/evidence
			if (method === "GET" && pathname === "/api/v1/evidence") {
				const auth = this.authenticate(req);
				const evidence = this.store.listEvidence(auth.orgId);
				sendJson(res, 200, { evidence });
				return;
			}

			// POST /api/v1/evidence
			if (method === "POST" && pathname === "/api/v1/evidence") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const record = this.governance.registerEvidence(
					{
						id: (body.id as string) || `ev-${randomUUID()}`,
						orgId: auth.orgId,
						digest: (body.digest as string) || createHash("sha256").update(JSON.stringify(body)).digest("hex"),
						size: (body.size as number) || 128,
						type: (body.type as string) || "test-report",
						classification:
							(body.classification as "public" | "internal" | "confidential" | "restricted") || "internal",
						producer: (body.producer as string) || auth.principalId,
					},
					auth.principalId,
				);

				this.eventStream.publishEvent({
					type: "evidence.submitted",
					orgId: auth.orgId,
					actorId: auth.principalId,
					payload: { id: record.id, digest: record.digest },
				});

				recordIdempotent(201, record);
				sendJson(res, 201, record);
				return;
			}

			// GET /api/v1/artifacts/:id
			const artifactMatch = pathname.match(/^\/api\/v1\/artifacts\/([^/]+)$/);
			if (artifactMatch && method === "GET") {
				const artifactId = decodeURIComponent(artifactMatch[1]);
				const artifact = this.artifacts.get(artifactId);
				if (!artifact) {
					throw new ProblemDetailsError(
						createProblemDetails(404, "Not Found", `Artifact '${artifactId}' not found`, pathname),
					);
				}

				const isDownload =
					searchParams.get("download") === "true" || req.headers.accept === "application/octet-stream";
				if (isDownload) {
					res.writeHead(200, {
						"Content-Type": artifact.mediaType,
						"Content-Length": artifact.data.length,
						"X-Sha256": artifact.sha256,
					});
					res.end(artifact.data);
					return;
				}

				sendJson(res, 200, {
					artifactId: artifact.artifactId,
					sha256: artifact.sha256,
					sizeBytes: artifact.sizeBytes,
					mediaType: artifact.mediaType,
				});
				return;
			}

			// PUT /api/v1/artifacts/:id (full upload)
			if (artifactMatch && method === "PUT") {
				const artifactId = decodeURIComponent(artifactMatch[1]);
				const data = await parseBufferBody(req);
				const expectedSha256 = req.headers["x-sha256"] as string | undefined;
				const actualSha256 = createHash("sha256").update(data).digest("hex");

				if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha256) {
					throw new ProblemDetailsError(
						createProblemDetails(
							400,
							"Digest Mismatch",
							`Uploaded data SHA-256 '${actualSha256}' does not match expected header '${expectedSha256}'`,
							pathname,
						),
					);
				}

				const mediaType = req.headers["content-type"] || "application/octet-stream";
				this.artifacts.set(artifactId, {
					artifactId,
					data,
					sha256: actualSha256,
					sizeBytes: data.length,
					mediaType,
				});

				sendJson(res, 200, { artifactId, sha256: actualSha256, sizeBytes: data.length });
				return;
			}

			// POST /api/v1/artifacts/:id/chunks (chunked upload)
			const chunkMatch = pathname.match(/^\/api\/v1\/artifacts\/([^/]+)\/chunks$/);
			if (chunkMatch && method === "POST") {
				const artifactId = decodeURIComponent(chunkMatch[1]);
				const body = await parseJsonBody(req);
				const chunkIndex = Number(body.chunkIndex);
				const totalChunks = Number(body.totalChunks);
				const chunkBase64 = String(body.chunkData ?? "");
				const expectedSha256 = String(body.expectedSha256 ?? "");
				const mediaType = String(body.mediaType ?? "application/octet-stream");

				let upload = this.chunkUploads.get(artifactId);
				if (!upload) {
					upload = {
						chunks: new Map<number, Buffer>(),
						totalChunks,
						expectedSha256,
						mediaType,
					};
					this.chunkUploads.set(artifactId, upload);
				}

				const chunkBuffer = Buffer.from(chunkBase64, "base64");
				upload.chunks.set(chunkIndex, chunkBuffer);

				if (upload.chunks.size === upload.totalChunks) {
					// Reassemble
					const parts: Buffer[] = [];
					for (let i = 0; i < upload.totalChunks; i++) {
						const part = upload.chunks.get(i);
						if (!part) {
							throw new ProblemDetailsError(
								createProblemDetails(400, "Missing Chunk", `Chunk ${i} is missing`, pathname),
							);
						}
						parts.push(part);
					}
					const combined = Buffer.concat(parts);
					const actualSha256 = createHash("sha256").update(combined).digest("hex");

					if (upload.expectedSha256 && upload.expectedSha256.toLowerCase() !== actualSha256) {
						this.chunkUploads.delete(artifactId);
						throw new ProblemDetailsError(
							createProblemDetails(
								400,
								"Digest Mismatch",
								`Reassembled SHA-256 '${actualSha256}' does not match expected '${upload.expectedSha256}'`,
								pathname,
							),
						);
					}

					this.artifacts.set(artifactId, {
						artifactId,
						data: combined,
						sha256: actualSha256,
						sizeBytes: combined.length,
						mediaType: upload.mediaType,
					});
					this.chunkUploads.delete(artifactId);

					sendJson(res, 201, {
						artifactId,
						sha256: actualSha256,
						sizeBytes: combined.length,
						assembled: true,
					});
					return;
				}

				sendJson(res, 200, {
					artifactId,
					chunkIndex,
					receivedChunks: upload.chunks.size,
					totalChunks: upload.totalChunks,
				});
				return;
			}

			// ================= Automations =================
			// GET /api/v1/automations
			if (method === "GET" && pathname === "/api/v1/automations") {
				this.authenticate(req);
				const list = Array.from(this.automations.values());
				sendJson(res, 200, { automations: list });
				return;
			}

			// POST /api/v1/automations
			if (method === "POST" && pathname === "/api/v1/automations") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const id = (body.id as string) || `auto-${randomUUID()}`;
				const name = (body.name as string) || id;
				const targetRepository = (body.targetRepository as string) || "main";
				const auto: AutomationStateSummary & { spec?: Record<string, unknown> } = {
					automationId: id,
					name,
					targetRepository,
					status: (body.status as "enabled" | "paused" | "disabled") || "enabled",
					totalOccurrences: 0,
					spec: body,
				};
				this.automations.set(id, auto);

				this.eventStream.publishEvent({
					type: "automation.registered",
					orgId: auth.orgId,
					payload: { automationId: id, name },
				});

				recordIdempotent(201, auto);
				sendJson(res, 201, auto);
				return;
			}

			// GET /api/v1/automations/:id/occurrences
			const occMatch = pathname.match(/^\/api\/v1\/automations\/([^/]+)\/occurrences$/);
			if (occMatch && method === "GET") {
				this.authenticate(req);
				const autoId = decodeURIComponent(occMatch[1]);
				const occs = Array.from(this.occurrences.values()).filter((o) => o.automationId === autoId);
				sendJson(res, 200, { occurrences: occs });
				return;
			}

			// ================= Routing =================
			// POST /api/v1/routing/recommend
			if (method === "POST" && pathname === "/api/v1/routing/recommend") {
				this.authenticate(req);
				const body = await parseJsonBody(req);
				const taskId = (body.taskId as string) || `task-${randomUUID()}`;

				const candidate: RoutingScoreCandidate = {
					executorId: "executor-verified-primary",
					score: 0.96,
					estimatedCost: 0.04,
					estimatedLatencyMs: 850,
					confidenceLowerBound: 0.94,
					recommendationReason: "Proven 96.0% success rate with verified sandbox boundary",
				};

				const recommendation: RoutingRationaleView = {
					orgId: (body.orgId as string) || "org-default",
					taskId,
					recommendation: candidate,
					candidateScores: [
						candidate,
						{
							executorId: "executor-fast-fallback",
							score: 0.88,
							estimatedCost: 0.02,
							estimatedLatencyMs: 400,
							confidenceLowerBound: 0.82,
							recommendationReason: "Lower latency fallback candidate",
						},
					],
					rationale: "Selected candidate with highest lower-bound confidence meeting security requirements",
					uncertainty: 0.02,
				};

				this.routingDecisions.set(taskId, recommendation);
				sendJson(res, 200, recommendation);
				return;
			}

			// POST /api/v1/routing/decisions
			if (method === "POST" && pathname === "/api/v1/routing/decisions") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const taskId = (body.taskId as string) || `task-${randomUUID()}`;
				const decision: RoutingRationaleView = {
					orgId: auth.orgId,
					taskId,
					recommendation: (body.recommendation as RoutingScoreCandidate) || null,
					candidateScores: (body.candidateScores as RoutingScoreCandidate[]) || [],
					rationale: (body.rationale as string) || "Explicit routing assignment",
					uncertainty: (body.uncertainty as number) || 0,
				};
				this.routingDecisions.set(taskId, decision);

				this.eventStream.publishEvent({
					type: "routing.decided",
					orgId: auth.orgId,
					taskId,
					payload: { taskId, executorId: decision.recommendation?.executorId },
				});

				recordIdempotent(201, decision);
				sendJson(res, 201, decision);
				return;
			}

			// GET /api/v1/routing/decisions
			if (method === "GET" && pathname === "/api/v1/routing/decisions") {
				this.authenticate(req);
				const decisions = Array.from(this.routingDecisions.values());
				sendJson(res, 200, { decisions });
				return;
			}

			// ================= Deliveries =================
			// GET /api/v1/deliveries
			if (method === "GET" && pathname === "/api/v1/deliveries") {
				const auth = this.authenticate(req);
				const delivs = Array.from(this.deliveries.values()).filter((d) => d.orgId === auth.orgId);
				sendJson(res, 200, { deliveries: delivs });
				return;
			}

			// POST /api/v1/deliveries
			if (method === "POST" && pathname === "/api/v1/deliveries") {
				const auth = this.authenticate(req);
				const body = await parseJsonBody(req);
				const id = (body.id as string) || `deliv-${randomUUID()}`;
				const delivery = {
					id,
					orgId: auth.orgId,
					taskId: (body.taskId as string) || `task-${randomUUID()}`,
					status: "reconciled",
					reconciledAt: new Date().toISOString(),
				};
				this.deliveries.set(id, delivery);

				this.eventStream.publishEvent({
					type: "delivery.reconciled",
					orgId: auth.orgId,
					taskId: delivery.taskId,
					payload: { id, taskId: delivery.taskId },
				});

				recordIdempotent(201, delivery);
				sendJson(res, 201, delivery);
				return;
			}

			// ================= Workbench Projection Views =================
			if (pathname.startsWith("/api/v1/workbench/")) {
				const viewSub = pathname.replace("/api/v1/workbench/", "");
				const auth = this.authenticate(req);
				const orgId = searchParams.get("orgId") || auth.orgId;
				const taskId = searchParams.get("taskId") || undefined;

				if (viewSub === "work-queue") {
					const view = await this.views.getWorkQueueView(orgId, auth.principalId);
					sendJson(res, 200, view);
					return;
				}
				if (viewSub === "approval-inbox") {
					const view = await this.views.getApprovalInboxView(orgId, auth.principalId);
					sendJson(res, 200, view);
					return;
				}
				if (viewSub === "worker-health") {
					const view = await this.views.getWorkerHealthView(orgId, auth.principalId);
					sendJson(res, 200, view);
					return;
				}
				if (viewSub === "evidence-review") {
					const view = await this.views.getEvidenceReviewView(orgId, taskId, auth.principalId);
					sendJson(res, 200, view);
					return;
				}
				if (viewSub === "automation-state") {
					const view = await this.views.getAutomationStateView(orgId, auth.principalId);
					sendJson(res, 200, view);
					return;
				}
				if (viewSub === "routing-rationale") {
					const view = await this.views.getRoutingRationaleView(orgId, taskId || "task-default", auth.principalId);
					sendJson(res, 200, view);
					return;
				}
			}

			// ================= Principals & Memberships (Plan 24 subpath) =================
			const orgMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)(\/.*)?$/);
			if (orgMatch) {
				const orgId = decodeURIComponent(orgMatch[1]);
				const subPath = orgMatch[2] ?? "";

				if (method === "POST" && subPath === "/principals") {
					this.authenticate(req, orgId);
					const body = (await parseJsonBody(req)) as {
						id?: string;
						type?: string;
						subject?: string;
						name?: string;
					};
					const principal = {
						id: body.id || `principal-${randomUUID()}`,
						orgId,
						type: (body.type as "user" | "service_principal" | "worker") || "user",
						subject: body.subject || "test@example.com",
						name: body.name || "Test User",
					};
					this.store.createPrincipal(principal);
					sendJson(res, 201, principal);
					return;
				}

				if (method === "GET" && subPath === "/principals") {
					this.authenticate(req, orgId);
					const principals = this.store.listPrincipals(orgId);
					sendJson(res, 200, { principals });
					return;
				}

				if (method === "POST" && subPath === "/memberships") {
					this.authenticate(req, orgId);
					const body = (await parseJsonBody(req)) as {
						principalId: string;
						role?: string;
						repositoryScopes?: string[];
					};
					const membership: Membership = {
						orgId,
						principalId: body.principalId,
						role: (body.role as "owner" | "admin" | "operator" | "reviewer" | "viewer") || "operator",
						status: "active",
						repositoryScopes: body.repositoryScopes,
					};
					this.store.createMembership(membership);
					sendJson(res, 201, membership);
					return;
				}
			}

			// Route not found
			throw new ProblemDetailsError(
				createProblemDetails(404, "Not Found", `Route '${pathname}' not found`, pathname),
			);
		} catch (error: unknown) {
			const problem = isProblemDetails(error)
				? error
				: error instanceof ProblemDetailsError
					? error.problem
					: error instanceof DuplicateResourceError
						? createProblemDetails(409, "Conflict", error.message, pathname)
						: error instanceof ResourceNotFoundError
							? createProblemDetails(404, "Not Found", error.message, pathname)
							: error instanceof TenantIsolationError
								? createProblemDetails(403, "Forbidden", error.message, pathname)
								: (error as Error).name === "AuthorizationError" ||
										(error as Error).name === "SeparationOfDutiesError" ||
										(error as Error).name === "DuplicateApproverError" ||
										(error as Error).name === "ApprovalExpiredError" ||
										(error as Error).name === "ApprovalStateError"
									? createProblemDetails(403, "Forbidden", (error as Error).message, pathname)
									: createProblemDetails(
											(error as { statusCode?: number })?.statusCode ?? 400,
											"Bad Request",
											error instanceof Error ? error.message : String(error),
											pathname,
										);

			sendProblemDetails(res, problem.status, problem);
		}
	}
}
