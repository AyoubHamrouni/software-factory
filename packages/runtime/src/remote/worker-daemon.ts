import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Capability } from "../capability-policy.ts";
import type { SubtaskDelegationContract } from "../task-store.ts";
import {
	CURRENT_WORKER_PROTOCOL_VERSION,
	type WorkerClient,
	type WorkerHandoffPackage,
	type WorkerResultPackage,
} from "../worker/protocol.ts";
import { chunkBuffer } from "./artifacts.ts";
import { sha256 } from "./crypto.ts";
import { RemoteEnvelopeManager } from "./envelope.ts";
import { StaleFencingTokenError } from "./lease.ts";
import type { RemoteEnvelope, RemoteJob, RemoteResult, SupportedHostEngine, WorkerIdentity } from "./types.ts";

export interface RemoteWorkerDaemonOptions {
	controllerUrl: string;
	workerId: string;
	secretKey: string;
	workspaceRoot: string;
	runner: WorkerClient;
	pollIntervalMs?: number;
	heartbeatIntervalMs?: number;
	chunkSize?: number;
	platform?: string;
	supportedHostEngines?: SupportedHostEngine[];
	envelopeManager?: RemoteEnvelopeManager;
}

export interface WorkerEnrollOptions {
	secret?: string;
	publicKey?: string;
	platform?: string;
	supportedHostEngines?: SupportedHostEngine[];
	requestedCapabilities?: Capability[];
	labels?: Record<string, string>;
}

export class RemoteWorkerDaemon {
	public readonly controllerUrl: string;
	public readonly workerId: string;
	public readonly secretKey: string;
	public readonly workspaceRoot: string;
	public readonly runner: WorkerClient;

	public readonly pollIntervalMs: number;
	public readonly heartbeatIntervalMs: number;
	public readonly chunkSize: number;
	public readonly platform: string;
	public readonly supportedHostEngines: SupportedHostEngine[];

	private readonly envelopeManager: RemoteEnvelopeManager;
	private isRunning = false;
	private loopPromise: Promise<void> | null = null;
	private activeAbortController: AbortController | null = null;
	private activeScratchDir: string | null = null;

	public jobsProcessed = 0;

	constructor(options: RemoteWorkerDaemonOptions) {
		this.controllerUrl = options.controllerUrl.replace(/\/+$/, "");
		this.workerId = options.workerId;
		this.secretKey = options.secretKey;
		this.workspaceRoot = options.workspaceRoot;
		this.runner = options.runner;

		this.pollIntervalMs = options.pollIntervalMs ?? 100;
		this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 500;
		this.chunkSize = options.chunkSize ?? 64 * 1024;
		this.platform = options.platform ?? process.platform;
		this.supportedHostEngines = options.supportedHostEngines ?? ["process"];
		this.envelopeManager = options.envelopeManager ?? new RemoteEnvelopeManager();
	}

	public async enroll(enrollmentToken: string, options?: WorkerEnrollOptions): Promise<WorkerIdentity> {
		const res = await fetch(`${this.controllerUrl}/api/v1/worker/enroll`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				workerId: this.workerId,
				enrollmentToken,
				secret: options?.secret ?? this.secretKey,
				secretKey: this.secretKey,
				publicKey: options?.publicKey ?? `${this.workerId}-pubkey`,
				platform: options?.platform ?? this.platform,
				hostEngines: options?.supportedHostEngines ?? this.supportedHostEngines,
				supportedHostEngines: options?.supportedHostEngines ?? this.supportedHostEngines,
				requestedCapabilities: options?.requestedCapabilities,
				labels: options?.labels,
			}),
		});

		if (!res.ok) {
			const errBody = await res.json().catch(() => ({}));
			throw new Error(`Enrollment failed (${res.status}): ${JSON.stringify(errBody)}`);
		}

		const envelope = (await res.json()) as RemoteEnvelope<{ enrolled: boolean; worker: WorkerIdentity }>;
		const verified = this.envelopeManager.verifyEnvelope<{ enrolled: boolean; worker: WorkerIdentity }>(envelope, {
			secretOrKey: this.secretKey,
			expectedTargetWorkerId: this.workerId,
		});

		return verified.worker;
	}

	public start(): void {
		if (this.isRunning) return;
		this.isRunning = true;
		this.loopPromise = this.runPollLoop();
	}

	public async stop(): Promise<void> {
		this.isRunning = false;
		if (this.activeAbortController) {
			this.activeAbortController.abort(new Error("Worker daemon stopped"));
		}
		if (this.loopPromise) {
			await this.loopPromise;
			this.loopPromise = null;
		}
		if (this.activeScratchDir) {
			await fs.promises.rm(this.activeScratchDir, { recursive: true, force: true }).catch(() => {});
			this.activeScratchDir = null;
		}
	}

	private async runPollLoop(): Promise<void> {
		while (this.isRunning) {
			try {
				await this.pollAndExecute();
			} catch {
				// Prevent loop from crashing on intermittent errors
			}
			if (!this.isRunning) break;
			await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
		}
	}

	public async pollAndExecute(): Promise<boolean> {
		const pollEnvelope = this.envelopeManager.createEnvelope({
			controllerId: "controller",
			targetWorkerId: this.workerId,
			payload: { action: "poll", workerId: this.workerId, timestamp: Date.now() },
			secretOrKey: this.secretKey,
		});

		const res = await fetch(`${this.controllerUrl}/api/v1/worker/poll`, {
			method: "GET",
			headers: {
				"x-worker-id": this.workerId,
				"x-remote-envelope": JSON.stringify(pollEnvelope),
			},
		});

		if (res.status === 403) {
			const body = await res.json().catch(() => ({}));
			throw new Error(`Poll rejected (forbidden): ${JSON.stringify(body)}`);
		}

		if (!res.ok) {
			return false;
		}

		const data = (await res.json()) as Record<string, unknown> | null;
		if (!data) return false;

		const job = (data.job !== undefined ? data.job : data) as RemoteJob;
		if (!job || !job.jobId) return false;

		await this.processJob(job);
		this.jobsProcessed += 1;
		return true;
	}

	private async processJob(job: RemoteJob): Promise<void> {
		let contract: SubtaskDelegationContract | undefined;
		let taskId = job.taskId;
		let handoff: WorkerHandoffPackage | undefined;

		if (job.envelope) {
			const verifiedPayload = this.envelopeManager.verifyEnvelope(job.envelope, {
				secretOrKey: this.secretKey,
				expectedTargetWorkerId: this.workerId,
			}) as {
				jobId?: string;
				taskId?: string;
				attempt?: number;
				contract?: SubtaskDelegationContract;
				handoff?: WorkerHandoffPackage;
			};
			taskId = verifiedPayload.taskId ?? job.taskId;
			contract = verifiedPayload.contract;
			handoff = verifiedPayload.handoff;
		}

		// Acquire lease if job is not yet leased or has 0 fencing token
		let currentFencingToken = job.fencingToken;
		if (job.state !== "leased" || currentFencingToken === 0) {
			const leaseRes = await fetch(`${this.controllerUrl}/api/v1/job/${job.jobId}/lease`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-worker-id": this.workerId },
				body: JSON.stringify({ workerId: this.workerId }),
			});
			if (!leaseRes.ok) {
				const errBody = await leaseRes.json().catch(() => ({}));
				throw new Error(`Failed to acquire lease for job '${job.jobId}': ${JSON.stringify(errBody)}`);
			}
			const leaseData = (await leaseRes.json()) as { fencingToken: number };
			currentFencingToken = leaseData.fencingToken;
		}

		const abortController = new AbortController();
		this.activeAbortController = abortController;

		let heartbeatTimer: NodeJS.Timeout | null = null;
		const runHeartbeat = async () => {
			try {
				const hbRes = await fetch(`${this.controllerUrl}/api/v1/job/${job.jobId}/heartbeat`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-worker-id": this.workerId,
						"x-fencing-token": String(currentFencingToken),
					},
					body: JSON.stringify({
						workerId: this.workerId,
						fencingToken: currentFencingToken,
					}),
				});
				const hbData = (await hbRes.json().catch(() => ({}))) as { cancelled?: boolean };
				if (hbData?.cancelled) {
					abortController.abort(new Error("Job cancelled by controller"));
					if (heartbeatTimer) clearInterval(heartbeatTimer);
				}
			} catch {
				// Transport failure
			}
		};

		heartbeatTimer = setInterval(runHeartbeat, this.heartbeatIntervalMs);

		const scratchDir = path.join(this.workspaceRoot, `scratch-${job.jobId}-${randomUUID().slice(0, 8)}`);
		this.activeScratchDir = scratchDir;
		await fs.promises.mkdir(scratchDir, { recursive: true });

		try {
			const handoffPackage: WorkerHandoffPackage = handoff ?? {
				protocolVersion: CURRENT_WORKER_PROTOCOL_VERSION,
				taskId,
				snapshot: {
					schemaVersion: 2,
					id: taskId,
					objective: taskId,
					status: "active",
					workspace: { cwd: scratchDir },
					version: 1,
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					sessions: [],
					inputs: [],
					runs: {},
					artifacts: {},
					executions: {},
					verifications: {},
					context: [],
					observations: [],
					compactions: {},
					runDecisions: {},
					extensionObservations: {},
					opaqueContinuations: {},
				},
				contract: contract ?? {
					objective: taskId,
					authority: { capabilities: ["filesystem.read", "filesystem.write", "process.execute"] },
					expectedEvidence: [],
				},
				artifacts: {},
			};

			let resultPackage: WorkerResultPackage;
			try {
				resultPackage = await this.runner.execute(handoffPackage, {
					signal: abortController.signal,
				});
			} catch (err: unknown) {
				if (abortController.signal.aborted) {
					return;
				}
				const errMsg = err instanceof Error ? err.message : String(err);
				resultPackage = {
					subtaskId: taskId,
					status: "failed",
					artifacts: [],
					verifications: [],
					reason: errMsg,
				};
			}

			if (abortController.signal.aborted) {
				return;
			}

			// Upload candidate artifacts in chunks to controller
			const uploadedDigests: string[] = [];
			for (const art of resultPackage.artifacts ?? []) {
				if (abortController.signal.aborted) return;
				const data = Buffer.from(art.content, "utf-8");
				const digest = sha256(data);
				const chunks = chunkBuffer(data, this.chunkSize);

				for (const chunk of chunks) {
					if (abortController.signal.aborted) return;
					const chunkRes = await fetch(`${this.controllerUrl}/api/v1/job/${job.jobId}/artifact/chunk`, {
						method: "POST",
						headers: { "Content-Type": "application/json", "x-worker-id": this.workerId },
						body: JSON.stringify({
							workerId: this.workerId,
							fencingToken: currentFencingToken,
							artifactId: digest,
							chunkIndex: chunk.chunkIndex,
							totalChunks: chunk.totalChunks,
							chunkDigest: chunk.chunkDigest,
							chunkBase64: chunk.data.toString("base64"),
							sizeBytes: data.length,
							mediaType: art.mediaType ?? "text/plain",
							filename: art.id,
						}),
					});
					if (!chunkRes.ok) {
						const errText = await chunkRes.text();
						throw new Error(`Failed to upload chunk ${chunk.chunkIndex} for ${digest}: ${errText}`);
					}
				}

				// Commit artifact
				const commitRes = await fetch(`${this.controllerUrl}/api/v1/job/${job.jobId}/artifact/commit`, {
					method: "POST",
					headers: { "Content-Type": "application/json", "x-worker-id": this.workerId },
					body: JSON.stringify({
						workerId: this.workerId,
						fencingToken: currentFencingToken,
						artifactId: digest,
					}),
				});
				if (!commitRes.ok) {
					const errText = await commitRes.text();
					throw new Error(`Failed to commit artifact ${digest}: ${errText}`);
				}

				uploadedDigests.push(digest);
			}

			if (abortController.signal.aborted) return;

			const candidateDigest = sha256(
				resultPackage.output ? JSON.stringify(resultPackage.output) : `candidate-${job.jobId}-${taskId}`,
			);

			const remoteResult: RemoteResult = {
				jobId: job.jobId,
				workerId: this.workerId,
				fencingToken: currentFencingToken,
				status: resultPackage.status,
				candidateDigest,
				artifacts: uploadedDigests,
				executionUsage: {
					inputTokens: null,
					outputTokens: null,
					cost: null,
					durationMs: 100,
				},
				reason: resultPackage.reason,
			};

			const settleRes = await fetch(`${this.controllerUrl}/api/v1/job/${job.jobId}/settle`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-worker-id": this.workerId },
				body: JSON.stringify(remoteResult),
			});

			if (!settleRes.ok) {
				const errJson = (await settleRes.json().catch(() => ({}))) as Record<string, unknown>;
				if (settleRes.status === 409 && errJson?.error === "StaleFencingToken") {
					throw new StaleFencingTokenError(String(errJson.message ?? "Stale fencing token"));
				}
				throw new Error(`Settlement failed (${settleRes.status}): ${JSON.stringify(errJson)}`);
			}
		} finally {
			if (heartbeatTimer) {
				clearInterval(heartbeatTimer);
			}
			this.activeAbortController = null;
			await fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
			this.activeScratchDir = null;
		}
	}
}
