import { createHash } from "node:crypto";
import type http from "node:http";
import { Readable, Writable } from "node:stream";
import type { ProblemDetails } from "../server/errors.ts";
import { EngineeringControlServer } from "../server/server.ts";
import type {
	ApprovalDecisionRequest,
	ApprovalInboxView,
	ApprovalRequestParams,
	ArtifactMetadata,
	AutomationOccurrenceItem,
	AutomationSpecRequest,
	AutomationStateView,
	DeliveryReconcileRequest,
	EngineeringControlClientOptions,
	EventStreamPage,
	EvidenceReviewView,
	EvidenceSubmitRequest,
	JobCreateRequest,
	JobLeaseRequest,
	JobLeaseResult,
	JobSettleRequest,
	PolicyCreateRequest,
	ProjectCreateRequest,
	RequestOptions,
	RoutingDecisionRequest,
	RoutingRationaleView,
	RoutingRecommendationRequest,
	RuntimeEvent,
	SubscribeEventsOptions,
	TaskCreateRequest,
	TaskRecord,
	TaskUpdateRequest,
	WorkerEnrollRequest,
	WorkerHealthSummary,
	WorkerHealthView,
	WorkQueueView,
} from "./types.ts";
import { EngineeringControlError } from "./types.ts";

function isIdempotent(method: string, options?: RequestOptions): boolean {
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
	if (options?.idempotencyKey) return true;
	return false;
}

interface LocalHttpResponse {
	statusCode: number;
	headers: Record<string, string>;
	body: string;
	rawBuffer: Buffer;
}

async function dispatchLocalHttp(
	server: EngineeringControlServer,
	method: string,
	url: string,
	headers: Record<string, string>,
	body?: unknown,
): Promise<LocalHttpResponse> {
	return new Promise<LocalHttpResponse>((resolve, reject) => {
		let bodyBuffer = Buffer.alloc(0);
		if (body !== undefined) {
			if (Buffer.isBuffer(body)) {
				bodyBuffer = Buffer.from(body);
			} else if (typeof body === "string") {
				bodyBuffer = Buffer.from(body, "utf-8");
			} else {
				bodyBuffer = Buffer.from(JSON.stringify(body), "utf-8");
			}
		}

		// Mock IncomingMessage
		const reqStream = new Readable({
			read() {
				this.push(bodyBuffer);
				this.push(null);
			},
		}) as unknown as http.IncomingMessage;

		reqStream.method = method;
		reqStream.url = url;
		reqStream.headers = { ...headers };

		// Mock ServerResponse
		let statusCode = 200;
		const resHeaders: Record<string, string> = {};
		const chunks: Buffer[] = [];

		const resStream = new Writable({
			write(chunk, _encoding, callback) {
				chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
				callback();
			},
		}) as unknown as http.ServerResponse;

		resStream.writeHead = (code: number, headersOrReason?: unknown, headersMaybe?: unknown): http.ServerResponse => {
			statusCode = code;
			const hdrs = (typeof headersOrReason === "object" ? headersOrReason : headersMaybe) as
				| Record<string, string>
				| undefined;
			if (hdrs) {
				for (const [k, v] of Object.entries(hdrs)) {
					resHeaders[k.toLowerCase()] = String(v);
				}
			}
			return resStream;
		};

		resStream.setHeader = (name: string, value: string | number | readonly string[]): http.ServerResponse => {
			resHeaders[name.toLowerCase()] = String(value);
			return resStream;
		};

		resStream.end = (chunk?: unknown): http.ServerResponse => {
			if (chunk) {
				chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
			}
			const finalBuffer = Buffer.concat(chunks);
			resolve({
				statusCode,
				headers: resHeaders,
				body: finalBuffer.toString("utf-8"),
				rawBuffer: finalBuffer,
			});
			return resStream;
		};

		server.handleRequest(reqStream, resStream).catch(reject);
	});
}

export class EngineeringControlClient {
	private readonly mode: "remote" | "local";
	private readonly baseUrl?: string;
	private readonly token?: string;
	private readonly orgId: string;
	private readonly server?: EngineeringControlServer;
	private readonly maxRetries: number;
	private readonly retryDelayMs: number;

	constructor(options: EngineeringControlClientOptions) {
		this.mode = options.mode;
		this.baseUrl = options.baseUrl?.replace(/\/$/, "");
		this.token = options.token;
		this.orgId = options.orgId ?? "org-default";
		this.server = options.server ?? (this.mode === "local" ? new EngineeringControlServer() : undefined);
		this.maxRetries = options.maxRetries ?? 3;
		this.retryDelayMs = options.retryDelayMs ?? 50;

		if (this.mode === "remote" && !this.baseUrl) {
			throw new Error("EngineeringControlClient in remote mode requires a baseUrl");
		}
	}

	private async executeRequest<T>(
		method: string,
		path: string,
		body?: unknown,
		options?: RequestOptions,
		binary = false,
	): Promise<{ data: T; headers: Record<string, string>; status: number }> {
		if (options?.signal?.aborted) {
			throw new DOMException("The operation was aborted", "AbortError");
		}

		const headers: Record<string, string> = {
			"x-org-id": this.orgId,
			...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
			...(options?.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
			...(options?.ifMatch ? { "if-match": options.ifMatch } : {}),
			...(body !== undefined && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}),
			...(binary ? { accept: "application/octet-stream" } : {}),
			...(options?.headers ?? {}),
		};

		const idempotent = isIdempotent(method, options);
		const maxAttempts = idempotent ? this.maxRetries + 1 : 1;

		let lastError: unknown;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (options?.signal?.aborted) {
				throw new DOMException("The operation was aborted", "AbortError");
			}

			try {
				let statusCode: number;
				let responseHeaders: Record<string, string>;
				let responseText: string;
				let rawBuffer: Buffer;

				if (this.mode === "local") {
					const localRes = await dispatchLocalHttp(this.server!, method, path, headers, body);
					statusCode = localRes.statusCode;
					responseHeaders = localRes.headers;
					responseText = localRes.body;
					rawBuffer = localRes.rawBuffer;
				} else {
					const fullUrl = `${this.baseUrl}${path}`;
					const reqBody = body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body);

					const res = await fetch(fullUrl, {
						method,
						headers,
						body: reqBody,
						signal: options?.signal,
					});

					statusCode = res.status;
					responseHeaders = {};
					res.headers.forEach((v, k) => {
						responseHeaders[k.toLowerCase()] = v;
					});
					rawBuffer = Buffer.from(await res.arrayBuffer());
					responseText = rawBuffer.toString("utf-8");
				}

				if (statusCode >= 200 && statusCode < 300) {
					if (binary) {
						return {
							data: rawBuffer as unknown as T,
							headers: responseHeaders,
							status: statusCode,
						};
					}
					if (!responseText.trim()) {
						return { data: {} as T, headers: responseHeaders, status: statusCode };
					}
					try {
						return {
							data: JSON.parse(responseText) as T,
							headers: responseHeaders,
							status: statusCode,
						};
					} catch {
						return { data: responseText as unknown as T, headers: responseHeaders, status: statusCode };
					}
				}

				// Error response: parse RFC 7807 problem details
				let problem: ProblemDetails;
				try {
					problem = JSON.parse(responseText) as ProblemDetails;
				} catch {
					problem = {
						type: "https://engineering-runtime.dev/problems/http-error",
						title: `HTTP ${statusCode}`,
						status: statusCode,
						detail: responseText || `Request failed with status ${statusCode}`,
						instance: path,
					};
				}

				// Do not retry 4xx errors
				if (statusCode >= 400 && statusCode < 500) {
					throw new EngineeringControlError(problem);
				}

				// 5xx errors: retry only if idempotent
				if (attempt < maxAttempts) {
					await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
					continue;
				}

				throw new EngineeringControlError(problem);
			} catch (err: unknown) {
				if ((err as Error)?.name === "AbortError" || options?.signal?.aborted) {
					throw new DOMException("The operation was aborted", "AbortError");
				}

				if (err instanceof EngineeringControlError) {
					throw err;
				}

				lastError = err;
				if (attempt < maxAttempts && idempotent) {
					await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
					continue;
				}
				break;
			}
		}

		throw lastError;
	}

	// ================= Tasks =================
	async listTasks(options?: RequestOptions & { status?: string; limit?: number }): Promise<TaskRecord[]> {
		const params = new URLSearchParams();
		if (options?.status) params.set("status", options.status);
		if (options?.limit) params.set("limit", String(options.limit));
		const qs = params.toString() ? `?${params.toString()}` : "";
		const res = await this.executeRequest<{ tasks: TaskRecord[] }>("GET", `/api/v1/tasks${qs}`, undefined, options);
		return res.data.tasks;
	}

	async getTask(taskId: string, options?: RequestOptions): Promise<TaskRecord & { etag?: string }> {
		const res = await this.executeRequest<TaskRecord>(
			"GET",
			`/api/v1/tasks/${encodeURIComponent(taskId)}`,
			undefined,
			options,
		);
		return {
			...res.data,
			etag: res.headers.etag,
		};
	}

	async createTask(request: TaskCreateRequest, options?: RequestOptions): Promise<TaskRecord> {
		const res = await this.executeRequest<TaskRecord>("POST", "/api/v1/tasks", request, options);
		return res.data;
	}

	async updateTask(taskId: string, update: TaskUpdateRequest, options?: RequestOptions): Promise<TaskRecord> {
		const res = await this.executeRequest<TaskRecord>(
			"PATCH",
			`/api/v1/tasks/${encodeURIComponent(taskId)}`,
			update,
			options,
		);
		return res.data;
	}

	// ================= Projects =================
	async listProjects(options?: RequestOptions): Promise<Array<{ id: string; name: string }>> {
		const res = await this.executeRequest<{ projects: Array<{ id: string; name: string }> }>(
			"GET",
			"/api/v1/projects",
			undefined,
			options,
		);
		return res.data.projects;
	}

	async getProject(projectId: string, options?: RequestOptions): Promise<{ id: string; name: string }> {
		const res = await this.executeRequest<{ id: string; name: string }>(
			"GET",
			`/api/v1/projects/${encodeURIComponent(projectId)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async createProject(request: ProjectCreateRequest, options?: RequestOptions): Promise<{ id: string; name: string }> {
		const res = await this.executeRequest<{ id: string; name: string }>("POST", "/api/v1/projects", request, options);
		return res.data;
	}

	// ================= Workers & Jobs =================
	async listWorkers(options?: RequestOptions): Promise<WorkerHealthSummary[]> {
		const res = await this.executeRequest<{ workers: WorkerHealthSummary[] }>(
			"GET",
			"/api/v1/workers",
			undefined,
			options,
		);
		return res.data.workers;
	}

	async enrollWorker(request: WorkerEnrollRequest, options?: RequestOptions): Promise<WorkerHealthSummary> {
		const res = await this.executeRequest<WorkerHealthSummary>("POST", "/api/v1/workers", request, options);
		return res.data;
	}

	async getWorker(workerId: string, options?: RequestOptions): Promise<WorkerHealthSummary> {
		const res = await this.executeRequest<WorkerHealthSummary>(
			"GET",
			`/api/v1/workers/${encodeURIComponent(workerId)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async listJobs(options?: RequestOptions): Promise<Array<{ jobId: string; taskId: string; state: string }>> {
		const res = await this.executeRequest<{ jobs: Array<{ jobId: string; taskId: string; state: string }> }>(
			"GET",
			"/api/v1/jobs",
			undefined,
			options,
		);
		return res.data.jobs;
	}

	async createJob(
		request: JobCreateRequest,
		options?: RequestOptions,
	): Promise<{ jobId: string; taskId: string; state: string }> {
		const res = await this.executeRequest<{ jobId: string; taskId: string; state: string }>(
			"POST",
			"/api/v1/jobs",
			request,
			options,
		);
		return res.data;
	}

	async leaseJob(jobId: string, request: JobLeaseRequest, options?: RequestOptions): Promise<JobLeaseResult> {
		const res = await this.executeRequest<JobLeaseResult>(
			"POST",
			`/api/v1/jobs/${encodeURIComponent(jobId)}/lease`,
			request,
			options,
		);
		return res.data;
	}

	async settleJob(
		jobId: string,
		request: JobSettleRequest,
		options?: RequestOptions,
	): Promise<{ jobId: string; status: string; settled: boolean }> {
		const res = await this.executeRequest<{ jobId: string; status: string; settled: boolean }>(
			"POST",
			`/api/v1/jobs/${encodeURIComponent(jobId)}/settle`,
			request,
			options,
		);
		return res.data;
	}

	// ================= Policies & Approvals =================
	async listPolicies(options?: RequestOptions): Promise<Array<{ id: string; name: string; digest: string }>> {
		const res = await this.executeRequest<{ policies: Array<{ id: string; name: string; digest: string }> }>(
			"GET",
			"/api/v1/policies",
			undefined,
			options,
		);
		return res.data.policies;
	}

	async createPolicy(request: PolicyCreateRequest, options?: RequestOptions): Promise<{ id: string; name: string }> {
		const res = await this.executeRequest<{ id: string; name: string }>("POST", "/api/v1/policies", request, options);
		return res.data;
	}

	async listApprovals(options?: RequestOptions): Promise<Array<{ id: string; operation: string; status: string }>> {
		const res = await this.executeRequest<{ approvals: Array<{ id: string; operation: string; status: string }> }>(
			"GET",
			"/api/v1/approvals",
			undefined,
			options,
		);
		return res.data.approvals;
	}

	async getApproval(
		approvalId: string,
		options?: RequestOptions,
	): Promise<{ id: string; operation: string; status: string }> {
		const res = await this.executeRequest<{ id: string; operation: string; status: string }>(
			"GET",
			`/api/v1/approvals/${encodeURIComponent(approvalId)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async requestApproval(
		params: ApprovalRequestParams,
		options?: RequestOptions,
	): Promise<{ id: string; status: string }> {
		const res = await this.executeRequest<{ id: string; status: string }>(
			"POST",
			"/api/v1/approvals",
			params,
			options,
		);
		return res.data;
	}

	async submitApproval(
		approvalId: string,
		decision: ApprovalDecisionRequest,
		options?: RequestOptions,
	): Promise<{ id: string; status: string }> {
		const res = await this.executeRequest<{ id: string; status: string }>(
			"POST",
			`/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
			decision,
			options,
		);
		return res.data;
	}

	// ================= Evidence & Artifacts =================
	async listEvidence(options?: RequestOptions): Promise<Array<{ id: string; digest: string; type: string }>> {
		const res = await this.executeRequest<{ evidence: Array<{ id: string; digest: string; type: string }> }>(
			"GET",
			"/api/v1/evidence",
			undefined,
			options,
		);
		return res.data.evidence;
	}

	async submitEvidence(
		request: EvidenceSubmitRequest,
		options?: RequestOptions,
	): Promise<{ id: string; digest: string }> {
		const res = await this.executeRequest<{ id: string; digest: string }>(
			"POST",
			"/api/v1/evidence",
			request,
			options,
		);
		return res.data;
	}

	async getArtifact(artifactId: string, options?: RequestOptions): Promise<ArtifactMetadata> {
		const res = await this.executeRequest<ArtifactMetadata>(
			"GET",
			`/api/v1/artifacts/${encodeURIComponent(artifactId)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async uploadArtifact(
		artifactId: string,
		data: Uint8Array | Buffer,
		options?: { chunkSize?: number; contentType?: string; signal?: AbortSignal },
	): Promise<{ artifactId: string; sha256: string; size: number }> {
		const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
		const sha256 = createHash("sha256").update(buf).digest("hex");
		const chunkSize = options?.chunkSize ?? 65536;
		const totalChunks = Math.ceil(buf.length / chunkSize) || 1;

		if (totalChunks <= 1) {
			// Single upload via PUT
			const res = await this.executeRequest<{ artifactId: string; sha256: string; sizeBytes: number }>(
				"PUT",
				`/api/v1/artifacts/${encodeURIComponent(artifactId)}`,
				buf,
				{
					signal: options?.signal,
					headers: {
						"x-sha256": sha256,
						"content-type": options?.contentType || "application/octet-stream",
					},
				},
			);
			return { artifactId, sha256, size: res.data.sizeBytes };
		}

		// Chunked upload
		for (let i = 0; i < totalChunks; i++) {
			const start = i * chunkSize;
			const end = Math.min(start + chunkSize, buf.length);
			const chunkBuf = buf.subarray(start, end);
			const chunkData = chunkBuf.toString("base64");

			await this.executeRequest(
				"POST",
				`/api/v1/artifacts/${encodeURIComponent(artifactId)}/chunks`,
				{
					chunkIndex: i,
					totalChunks,
					chunkData,
					expectedSha256: sha256,
					mediaType: options?.contentType || "application/octet-stream",
				},
				{ signal: options?.signal },
			);
		}

		return { artifactId, sha256, size: buf.length };
	}

	async downloadArtifact(
		artifactId: string,
		options?: { expectedSha256?: string; signal?: AbortSignal },
	): Promise<Uint8Array> {
		const res = await this.executeRequest<Buffer>(
			"GET",
			`/api/v1/artifacts/${encodeURIComponent(artifactId)}?download=true`,
			undefined,
			{ signal: options?.signal },
			true,
		);
		const data = new Uint8Array(res.data);
		const actualSha256 = createHash("sha256").update(data).digest("hex");

		if (options?.expectedSha256) {
			const expectedClean = options.expectedSha256.toLowerCase().replace(/^sha256:/, "");
			if (actualSha256 !== expectedClean) {
				throw new Error(
					`Artifact verification failed: expected SHA-256 '${expectedClean}', computed '${actualSha256}'`,
				);
			}
		}

		return data;
	}

	// ================= Automations =================
	async listAutomations(options?: RequestOptions): Promise<Array<{ automationId: string; name: string }>> {
		const res = await this.executeRequest<{ automations: Array<{ automationId: string; name: string }> }>(
			"GET",
			"/api/v1/automations",
			undefined,
			options,
		);
		return res.data.automations;
	}

	async registerAutomation(
		request: AutomationSpecRequest,
		options?: RequestOptions,
	): Promise<{ automationId: string; name: string }> {
		const res = await this.executeRequest<{ automationId: string; name: string }>(
			"POST",
			"/api/v1/automations",
			request,
			options,
		);
		return res.data;
	}

	async getAutomationOccurrences(automationId: string, options?: RequestOptions): Promise<AutomationOccurrenceItem[]> {
		const res = await this.executeRequest<{ occurrences: AutomationOccurrenceItem[] }>(
			"GET",
			`/api/v1/automations/${encodeURIComponent(automationId)}/occurrences`,
			undefined,
			options,
		);
		return res.data.occurrences;
	}

	// ================= Routing =================
	async recommendRoute(
		request: RoutingRecommendationRequest,
		options?: RequestOptions,
	): Promise<RoutingRationaleView> {
		const res = await this.executeRequest<RoutingRationaleView>(
			"POST",
			"/api/v1/routing/recommend",
			request,
			options,
		);
		return res.data;
	}

	async recordRoutingDecision(
		request: RoutingDecisionRequest,
		options?: RequestOptions,
	): Promise<RoutingRationaleView> {
		const res = await this.executeRequest<RoutingRationaleView>(
			"POST",
			"/api/v1/routing/decisions",
			request,
			options,
		);
		return res.data;
	}

	async listRoutingDecisions(options?: RequestOptions): Promise<RoutingRationaleView[]> {
		const res = await this.executeRequest<{ decisions: RoutingRationaleView[] }>(
			"GET",
			"/api/v1/routing/decisions",
			undefined,
			options,
		);
		return res.data.decisions;
	}

	// ================= Deliveries =================
	async listDeliveries(options?: RequestOptions): Promise<Array<{ id: string; taskId: string; status: string }>> {
		const res = await this.executeRequest<{ deliveries: Array<{ id: string; taskId: string; status: string }> }>(
			"GET",
			"/api/v1/deliveries",
			undefined,
			options,
		);
		return res.data.deliveries;
	}

	async reconcileDelivery(
		request: DeliveryReconcileRequest,
		options?: RequestOptions,
	): Promise<{ id: string; status: string }> {
		const res = await this.executeRequest<{ id: string; status: string }>(
			"POST",
			"/api/v1/deliveries",
			request,
			options,
		);
		return res.data;
	}

	// ================= Events =================
	async getEvents(
		cursor?: string,
		limit?: number,
		options?: RequestOptions & { orgId?: string; taskId?: string; type?: string },
	): Promise<EventStreamPage> {
		const params = new URLSearchParams();
		if (cursor) params.set("cursor", cursor);
		if (limit) params.set("limit", String(limit));
		if (options?.orgId) params.set("orgId", options.orgId);
		if (options?.taskId) params.set("taskId", options.taskId);
		if (options?.type) params.set("type", options.type);
		const qs = params.toString() ? `?${params.toString()}` : "";

		const res = await this.executeRequest<EventStreamPage>("GET", `/api/v1/events${qs}`, undefined, options);
		return res.data;
	}

	async *subscribeEvents(
		cursor?: string,
		options?: SubscribeEventsOptions,
	): AsyncGenerator<RuntimeEvent, void, unknown> {
		let currentCursor = cursor;
		const pollInterval = options?.pollIntervalMs ?? 50;

		while (!options?.signal?.aborted) {
			const page = await this.getEvents(currentCursor, options?.limit ?? 50, {
				signal: options?.signal,
				orgId: options?.orgId,
				taskId: options?.taskId,
				type: options?.type,
			});

			for (const event of page.events) {
				yield event;
				currentCursor = event.cursor;
			}

			if (options?.signal?.aborted) break;

			if (!page.hasMore) {
				await new Promise((resolve) => setTimeout(resolve, pollInterval));
			}
		}
	}

	// ================= Workbench Projection Views =================
	async getWorkQueueView(orgId?: string, options?: RequestOptions): Promise<WorkQueueView> {
		const targetOrg = orgId ?? this.orgId;
		const res = await this.executeRequest<WorkQueueView>(
			"GET",
			`/api/v1/workbench/work-queue?orgId=${encodeURIComponent(targetOrg)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async getApprovalInboxView(orgId?: string, options?: RequestOptions): Promise<ApprovalInboxView> {
		const targetOrg = orgId ?? this.orgId;
		const res = await this.executeRequest<ApprovalInboxView>(
			"GET",
			`/api/v1/workbench/approval-inbox?orgId=${encodeURIComponent(targetOrg)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async getWorkerHealthView(orgId?: string, options?: RequestOptions): Promise<WorkerHealthView> {
		const targetOrg = orgId ?? this.orgId;
		const res = await this.executeRequest<WorkerHealthView>(
			"GET",
			`/api/v1/workbench/worker-health?orgId=${encodeURIComponent(targetOrg)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async getEvidenceReviewView(orgId?: string, taskId?: string, options?: RequestOptions): Promise<EvidenceReviewView> {
		const targetOrg = orgId ?? this.orgId;
		const qs = taskId ? `&taskId=${encodeURIComponent(taskId)}` : "";
		const res = await this.executeRequest<EvidenceReviewView>(
			"GET",
			`/api/v1/workbench/evidence-review?orgId=${encodeURIComponent(targetOrg)}${qs}`,
			undefined,
			options,
		);
		return res.data;
	}

	async getAutomationStateView(orgId?: string, options?: RequestOptions): Promise<AutomationStateView> {
		const targetOrg = orgId ?? this.orgId;
		const res = await this.executeRequest<AutomationStateView>(
			"GET",
			`/api/v1/workbench/automation-state?orgId=${encodeURIComponent(targetOrg)}`,
			undefined,
			options,
		);
		return res.data;
	}

	async getRoutingRationaleView(
		orgId?: string,
		taskId?: string,
		options?: RequestOptions,
	): Promise<RoutingRationaleView> {
		const targetOrg = orgId ?? this.orgId;
		const qs = taskId ? `&taskId=${encodeURIComponent(taskId)}` : "";
		const res = await this.executeRequest<RoutingRationaleView>(
			"GET",
			`/api/v1/workbench/routing-rationale?orgId=${encodeURIComponent(targetOrg)}${qs}`,
			undefined,
			options,
		);
		return res.data;
	}
}
