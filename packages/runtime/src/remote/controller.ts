import { randomUUID } from "node:crypto";
import http from "node:http";
import type { Capability } from "../capability-policy.ts";
import type { SubtaskDelegationContract } from "../task-store.ts";
import type { WorkerHandoffPackage } from "../worker/protocol.ts";
import { ArtifactIntegrityError, ArtifactQuotaExceededError, RemoteArtifactStore } from "./artifacts.ts";
import {
	DuplicateWorkerError,
	EnrollmentError,
	type IssuedTokenResult,
	WorkerEnrollmentManager,
} from "./enrollment.ts";
import { EnvelopeVerificationError, RemoteEnvelopeManager } from "./envelope.ts";
import { JobStateError, LeaseExpiredError, RemoteLeaseManager, StaleFencingTokenError } from "./lease.ts";
import type {
	IssueEnrollmentTokenOptions,
	RemoteJob,
	RemoteResult,
	SupportedHostEngine,
	WorkerIdentity,
} from "./types.ts";

export interface RemoteWorkerControllerOptions {
	controllerId?: string;
	port?: number;
	host?: string;
	enrollmentManager?: WorkerEnrollmentManager;
	envelopeManager?: RemoteEnvelopeManager;
	leaseManager?: RemoteLeaseManager;
	artifactStore?: RemoteArtifactStore;
	reconciliationIntervalMs?: number;
}

export interface DispatchJobOptions {
	jobId?: string;
	requiredCapabilities?: Capability[];
	targetWorkerId?: string;
	labels?: Record<string, string>;
	expiresInMs?: number;
	handoff?: WorkerHandoffPackage;
}

interface StoredJobMetadata {
	contract: SubtaskDelegationContract | unknown;
	options?: DispatchJobOptions;
	handoff?: WorkerHandoffPackage;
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

export class RemoteWorkerController {
	public readonly controllerId: string;
	private readonly enrollmentManager: WorkerEnrollmentManager;
	private readonly envelopeManager: RemoteEnvelopeManager;
	private readonly leaseManager: RemoteLeaseManager;
	private readonly artifactStore: RemoteArtifactStore;

	private readonly workerSecrets = new Map<string, string>();
	private readonly tokenSecrets = new Map<string, string>();
	private readonly jobMetadata = new Map<string, StoredJobMetadata>();

	private server: http.Server | null = null;
	private readonly listenPort: number;
	private readonly listenHost: string;
	private boundPort = 0;

	private reconciliationTimer: NodeJS.Timeout | null = null;
	private readonly reconciliationIntervalMs: number;

	constructor(options: RemoteWorkerControllerOptions = {}) {
		this.controllerId = options.controllerId ?? `ctrl-${randomUUID()}`;
		this.enrollmentManager = options.enrollmentManager ?? new WorkerEnrollmentManager();
		this.envelopeManager = options.envelopeManager ?? new RemoteEnvelopeManager();
		this.leaseManager = options.leaseManager ?? new RemoteLeaseManager();
		this.artifactStore = options.artifactStore ?? new RemoteArtifactStore();

		this.listenPort = options.port ?? 0;
		this.listenHost = options.host ?? "127.0.0.1";
		this.reconciliationIntervalMs = options.reconciliationIntervalMs ?? 0;
	}

	public get port(): number {
		return this.boundPort;
	}

	public get url(): string {
		return `http://${this.listenHost}:${this.boundPort}`;
	}

	public getEnrollmentManager(): WorkerEnrollmentManager {
		return this.enrollmentManager;
	}

	public getEnvelopeManager(): RemoteEnvelopeManager {
		return this.envelopeManager;
	}

	public getLeaseManager(): RemoteLeaseManager {
		return this.leaseManager;
	}

	public getArtifactStore(): RemoteArtifactStore {
		return this.artifactStore;
	}

	public issueEnrollmentToken(options: IssueEnrollmentTokenOptions, now = Date.now()): IssuedTokenResult {
		const result = this.enrollmentManager.createEnrollmentToken(options, now);
		this.tokenSecrets.set(result.token.tokenId, result.secret);
		return result;
	}

	public registerWorkerSecret(workerId: string, secretKey: string): void {
		this.workerSecrets.set(workerId, secretKey);
	}

	public dispatchJob(
		taskId: string,
		attempt: number,
		contract: SubtaskDelegationContract | unknown,
		options?: DispatchJobOptions,
		now = Date.now(),
	): RemoteJob {
		const jobId = options?.jobId ?? `job-${randomUUID()}`;
		const expiresAt = options?.expiresInMs ? new Date(now + options.expiresInMs).toISOString() : null;

		const job = this.leaseManager.createJob(
			{
				jobId,
				taskId,
				attempt,
				controllerId: this.controllerId,
				expiresAt,
			},
			now,
		);

		this.jobMetadata.set(jobId, {
			contract,
			options,
			handoff: options?.handoff,
		});

		return job;
	}

	public listWorkers(now = Date.now()): WorkerIdentity[] {
		return this.enrollmentManager.listWorkers(now);
	}

	public drainWorker(workerId: string): void {
		this.enrollmentManager.drainWorker(workerId);
	}

	public revokeWorker(workerId: string): void {
		this.enrollmentManager.revokeWorker(workerId);
		for (const job of this.leaseManager.listJobs()) {
			if (
				job.workerId === workerId &&
				(job.state === "leased" || job.state === "running" || job.state === "uploading")
			) {
				this.leaseManager.cancelJob(job.jobId, `Worker '${workerId}' revoked`);
			}
		}
	}

	public getJob(jobId: string): RemoteJob | undefined {
		return this.leaseManager.getJob(jobId);
	}

	public cancelJob(jobId: string, reason?: string): RemoteJob {
		return this.leaseManager.cancelJob(jobId, reason);
	}

	public reconcileExpiredLeases(now = Date.now()): string[] {
		return this.leaseManager.checkAndReconcileExpiredLeases(now);
	}

	public async start(): Promise<void> {
		if (this.server) return;

		this.server = http.createServer(async (req, res) => {
			await this.handleHttpRequest(req, res);
		});

		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(this.listenPort, this.listenHost, () => {
				const addr = this.server!.address();
				if (addr && typeof addr === "object") {
					this.boundPort = addr.port;
				}
				resolve();
			});
		});

		if (this.reconciliationIntervalMs > 0) {
			this.reconciliationTimer = setInterval(() => {
				this.reconcileExpiredLeases();
			}, this.reconciliationIntervalMs);
		}
	}

	public async close(): Promise<void> {
		if (this.reconciliationTimer) {
			clearInterval(this.reconciliationTimer);
			this.reconciliationTimer = null;
		}
		if (this.server) {
			const s = this.server;
			this.server = null;
			await new Promise<void>((resolve) => {
				s.closeAllConnections?.();
				s.close(() => resolve());
			});
		}
	}

	private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		try {
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
			const pathname = url.pathname;
			const method = (req.method ?? "GET").toUpperCase();

			// 1. POST /api/v1/worker/enroll
			if (method === "POST" && pathname === "/api/v1/worker/enroll") {
				await this.handleEnroll(req, res);
				return;
			}

			// 2. GET /api/v1/worker/poll
			if (method === "GET" && pathname === "/api/v1/worker/poll") {
				await this.handlePoll(req, res, url);
				return;
			}

			// 3. GET /api/v1/workers
			if (method === "GET" && pathname === "/api/v1/workers") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ workers: this.listWorkers() }));
				return;
			}

			// Regex routes matching /api/v1/job/:jobId/*
			const jobMatch = pathname.match(/^\/api\/v1\/job\/([^/]+)(\/.*)?$/);
			if (jobMatch) {
				const jobId = decodeURIComponent(jobMatch[1]);
				const subpath = jobMatch[2] ?? "";

				// POST /api/v1/job/:jobId/lease
				if (method === "POST" && subpath === "/lease") {
					await this.handleJobLease(jobId, req, res);
					return;
				}

				// POST /api/v1/job/:jobId/heartbeat
				if (method === "POST" && subpath === "/heartbeat") {
					await this.handleJobHeartbeat(jobId, req, res);
					return;
				}

				// POST /api/v1/job/:jobId/artifact/chunk
				if (method === "POST" && subpath === "/artifact/chunk") {
					await this.handleArtifactChunk(jobId, req, res);
					return;
				}

				// POST /api/v1/job/:jobId/artifact/commit
				if (method === "POST" && subpath === "/artifact/commit") {
					await this.handleArtifactCommit(jobId, req, res);
					return;
				}

				// POST /api/v1/job/:jobId/settle
				if (method === "POST" && subpath === "/settle") {
					await this.handleJobSettle(jobId, req, res);
					return;
				}

				// POST /api/v1/job/:jobId/cancel
				if (method === "POST" && subpath === "/cancel") {
					await this.handleJobCancel(jobId, req, res);
					return;
				}

				// GET /api/v1/job/:jobId
				if (method === "GET" && (subpath === "" || subpath === "/")) {
					const job = this.leaseManager.getJob(jobId);
					if (!job) {
						res.writeHead(404, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "NotFound", message: `Job '${jobId}' not found` }));
						return;
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ job, result: this.leaseManager.getResult(jobId) }));
					return;
				}
			}

			// Unknown route
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "NotFound", message: `Cannot ${method} ${pathname}` }));
		} catch (err: unknown) {
			this.handleErrorResponse(err, res);
		}
	}

	private async handleEnroll(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const body = await parseJsonBody(req);
		const workerId = String(body.workerId ?? "");
		const enrollmentToken = String(body.enrollmentToken ?? body.tokenId ?? "");
		const publicKey = String(body.publicKey ?? "");
		const platform = String(body.platform ?? process.platform);

		const rawEngines = (body.supportedHostEngines ?? body.hostEngines) as unknown[];
		const supportedHostEngines: SupportedHostEngine[] = Array.isArray(rawEngines)
			? (rawEngines as SupportedHostEngine[])
			: ["process"];

		const requestedCapabilities = body.requestedCapabilities as Capability[] | undefined;
		const labels = body.labels as Record<string, string> | undefined;

		const secret =
			(typeof body.secret === "string" ? body.secret : undefined) ??
			this.tokenSecrets.get(enrollmentToken) ??
			(enrollmentToken.includes(":") ? enrollmentToken.split(":")[1] : enrollmentToken);

		const tokenId = enrollmentToken.includes(":") ? enrollmentToken.split(":")[0] : enrollmentToken;

		const worker = this.enrollmentManager.enrollWorker({
			workerId,
			tokenId,
			secret,
			publicKey,
			supportedHostEngines,
			platform,
			requestedCapabilities,
			labels,
		});

		const secretKey =
			(typeof body.secretKey === "string" ? body.secretKey : undefined) ??
			(typeof body.secret === "string" ? body.secret : undefined) ??
			secret;

		if (secretKey) {
			this.workerSecrets.set(worker.workerId, secretKey);
		} else {
			this.workerSecrets.set(worker.workerId, worker.publicKey);
		}

		const signingKey = this.workerSecrets.get(worker.workerId) ?? worker.publicKey;
		const ackEnvelope = this.envelopeManager.createEnvelope({
			controllerId: this.controllerId,
			targetWorkerId: worker.workerId,
			payload: {
				enrolled: true,
				worker,
			},
			secretOrKey: signingKey,
		});

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(ackEnvelope));
	}

	private async handlePoll(req: http.IncomingMessage, res: http.ServerResponse, _url: URL): Promise<void> {
		let workerId = req.headers["x-worker-id"] as string | undefined;
		const envelopeHeader = req.headers["x-remote-envelope"] || req.headers["x-envelope"];

		if (typeof envelopeHeader === "string") {
			try {
				const envelope = JSON.parse(envelopeHeader);
				if (!workerId && envelope?.targetWorkerId) {
					workerId = envelope.targetWorkerId;
				}
				if (workerId) {
					const secretKey = this.workerSecrets.get(workerId);
					if (secretKey) {
						this.envelopeManager.verifyEnvelope(envelope, { secretOrKey: secretKey });
					}
				}
			} catch (e) {
				if (e instanceof EnvelopeVerificationError) {
					throw e;
				}
				throw new EnvelopeVerificationError("Failed to parse or verify poll envelope");
			}
		}

		if (!workerId) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "BadRequest", message: "Missing workerId identification" }));
			return;
		}

		const worker = this.enrollmentManager.getWorker(workerId);
		if (!worker) {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Forbidden", message: `Worker '${workerId}' is not enrolled` }));
			return;
		}

		if (worker.status === "revoked") {
			res.writeHead(403, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "WorkerRevoked", message: `Worker '${workerId}' has been revoked` }));
			return;
		}

		if (worker.status === "expired") {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "WorkerExpired", message: `Worker '${workerId}' enrollment has expired` }));
			return;
		}

		if (worker.status === "draining") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(null));
			return;
		}

		// Find next queued job eligible for worker
		const jobs = this.leaseManager.listJobs();
		let matchedJob: RemoteJob | null = null;
		const workerCaps = new Set<string>(worker.maxCapabilities);

		for (const job of jobs) {
			if (job.state !== "queued") continue;
			const meta = this.jobMetadata.get(job.jobId);
			if (meta?.options?.targetWorkerId && meta.options.targetWorkerId !== workerId) {
				continue;
			}
			if (meta?.options?.requiredCapabilities) {
				const hasAll = meta.options.requiredCapabilities.every((c) => workerCaps.has(c));
				if (!hasAll) continue;
			}
			matchedJob = job;
			break;
		}

		if (!matchedJob) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(null));
			return;
		}

		const signingKey = this.workerSecrets.get(workerId) ?? worker.publicKey;
		const meta = this.jobMetadata.get(matchedJob.jobId);
		const payload = {
			jobId: matchedJob.jobId,
			taskId: matchedJob.taskId,
			attempt: matchedJob.attempt,
			contract: meta?.contract,
			options: meta?.options,
			handoff: meta?.handoff,
		};

		matchedJob.envelope = this.envelopeManager.createEnvelope({
			controllerId: this.controllerId,
			targetWorkerId: workerId,
			payload,
			secretOrKey: signingKey,
		});
		matchedJob.state = "offered";
		matchedJob.workerId = workerId;

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(matchedJob));
	}

	private async handleJobLease(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const body = await parseJsonBody(req);
		const workerId = String(body.workerId ?? req.headers["x-worker-id"] ?? "");
		const ttlMs = typeof body.ttlMs === "number" ? body.ttlMs : undefined;

		if (!workerId) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "BadRequest", message: "Missing workerId" }));
			return;
		}

		const lease = this.leaseManager.acquireLease(jobId, workerId, { ttlMs });
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				lease,
				fencingToken: lease.fencingToken,
				expiresAt: lease.expiresAt,
			}),
		);
	}

	private async handleJobHeartbeat(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const body = await parseJsonBody(req);
		const workerId = String(body.workerId ?? req.headers["x-worker-id"] ?? "");
		const fencingToken = Number(body.fencingToken ?? req.headers["x-fencing-token"] ?? 0);
		const extensionMs = typeof body.extensionMs === "number" ? body.extensionMs : 30_000;

		const job = this.leaseManager.getJob(jobId);
		if (!job) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "NotFound", message: `Job '${jobId}' not found` }));
			return;
		}

		if (job.state === "cancelled") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					cancelled: true,
					state: "cancelled",
					fencingToken: job.fencingToken,
				}),
			);
			return;
		}

		const lease = this.leaseManager.heartbeat(jobId, workerId, fencingToken, extensionMs);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				renewed: true,
				cancelled: false,
				expiresAt: lease.expiresAt,
				fencingToken: lease.fencingToken,
			}),
		);
	}

	private async handleArtifactChunk(
		jobId: string,
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): Promise<void> {
		const body = await parseJsonBody(req);
		const workerId = String(body.workerId ?? req.headers["x-worker-id"] ?? "");
		const fencingToken = Number(body.fencingToken ?? req.headers["x-fencing-token"] ?? 0);

		this.leaseManager.validateOperation(jobId, workerId, fencingToken);

		const artifactId = String(body.artifactId ?? "");
		const chunkIndex = Number(body.chunkIndex ?? 0);
		const totalChunks = Number(body.totalChunks ?? 1);
		const chunkDigest = typeof body.chunkDigest === "string" ? body.chunkDigest : undefined;
		const chunkBase64 = String(body.chunkBase64 ?? "");

		const chunkData = Buffer.from(chunkBase64, "base64");
		const declaredSize = typeof body.sizeBytes === "number" ? body.sizeBytes : totalChunks * chunkData.length;

		if (!this.artifactStore.getArtifact(artifactId)) {
			this.artifactStore.declareArtifact({
				digest: artifactId,
				sizeBytes: declaredSize,
				totalChunks,
				mediaType: typeof body.mediaType === "string" ? body.mediaType : undefined,
				filename: typeof body.filename === "string" ? body.filename : undefined,
			});
		}

		const entry = this.artifactStore.uploadChunk({
			digest: artifactId,
			chunkIndex,
			totalChunks,
			data: chunkData,
			chunkDigest,
		});

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				staged: true,
				receivedBytes: entry.receivedBytes,
				totalChunks: entry.totalChunks,
			}),
		);
	}

	private async handleArtifactCommit(
		jobId: string,
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): Promise<void> {
		const body = await parseJsonBody(req);
		const workerId = String(body.workerId ?? req.headers["x-worker-id"] ?? "");
		const fencingToken = Number(body.fencingToken ?? req.headers["x-fencing-token"] ?? 0);

		this.leaseManager.validateOperation(jobId, workerId, fencingToken);

		const artifactId = String(body.artifactId ?? "");
		const committed = this.artifactStore.verifyAndCommit(artifactId);

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				committed: true,
				digest: committed.digest,
				sizeBytes: committed.sizeBytes,
			}),
		);
	}

	private async handleJobSettle(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const body = await parseJsonBody(req);
		const result = (body.result ?? body) as RemoteResult;

		this.leaseManager.validateOperation(jobId, result.workerId, result.fencingToken);

		// Validate referenced artifacts are committed in artifactStore
		if (Array.isArray(result.artifacts)) {
			for (const artDigest of result.artifacts) {
				if (!this.artifactStore.hasArtifact(artDigest)) {
					throw new ArtifactIntegrityError(`Referenced artifact '${artDigest}' is not committed in store`);
				}
			}
		}

		this.leaseManager.settleJob(jobId, result.workerId, result.fencingToken, result);

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				settled: true,
				job: this.leaseManager.getJob(jobId),
				result,
			}),
		);
	}

	private async handleJobCancel(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const body = await parseJsonBody(req);
		const reason = typeof body.reason === "string" ? body.reason : undefined;

		const job = this.leaseManager.cancelJob(jobId, reason);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ cancelled: true, job }));
	}

	private handleErrorResponse(err: unknown, res: http.ServerResponse): void {
		if (err instanceof StaleFencingTokenError) {
			res.writeHead(409, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "StaleFencingToken", message: err.message }));
		} else if (err instanceof LeaseExpiredError) {
			res.writeHead(409, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "LeaseExpired", message: err.message }));
		} else if (err instanceof JobStateError) {
			res.writeHead(409, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "JobStateError", message: err.message }));
		} else if (err instanceof EnvelopeVerificationError) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "EnvelopeVerificationError", message: err.message }));
		} else if (err instanceof DuplicateWorkerError) {
			res.writeHead(409, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "DuplicateWorkerError", message: err.message }));
		} else if (err instanceof EnrollmentError) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "EnrollmentError", message: err.message }));
		} else if (err instanceof ArtifactIntegrityError) {
			res.writeHead(422, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "ArtifactIntegrityError", message: err.message }));
		} else if (err instanceof ArtifactQuotaExceededError) {
			res.writeHead(413, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "ArtifactQuotaExceededError", message: err.message }));
		} else {
			const msg = err instanceof Error ? err.message : String(err);
			res.writeHead(500, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "InternalError", message: msg }));
		}
	}
}
