import { randomUUID } from "node:crypto";
import type { Capability } from "../capability-policy.ts";
import { generateSecureToken, sha256 } from "./crypto.ts";
import type { EnrollmentToken, EnrollWorkerRequest, IssueEnrollmentTokenOptions, WorkerIdentity } from "./types.ts";

export class EnrollmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EnrollmentError";
	}
}

export class DuplicateWorkerError extends EnrollmentError {
	constructor(workerId: string) {
		super(`Worker ID '${workerId}' is already enrolled`);
		this.name = "DuplicateWorkerError";
	}
}

export interface IssuedTokenResult {
	token: EnrollmentToken;
	secret: string;
}

export class WorkerEnrollmentManager {
	private readonly tokens = new Map<string, EnrollmentToken>();
	private readonly workers = new Map<string, WorkerIdentity>();

	/**
	 * Creates a single-use, expiring enrollment token with bounded max capabilities.
	 * The raw secret is returned once and NEVER stored; only its sha256 hash is recorded.
	 */
	public createEnrollmentToken(options: IssueEnrollmentTokenOptions, now = Date.now()): IssuedTokenResult {
		const tokenId = options.tokenId ?? `tok-${randomUUID()}`;
		const rawSecret = options.secret ?? generateSecureToken(32);
		const secretHash = sha256(rawSecret);

		const defaultTtlMs = 60 * 60 * 1000; // 1 hour
		const expiresAt = options.expiresAt ?? new Date(now + (options.expiresInMs ?? defaultTtlMs)).toISOString();

		const token: EnrollmentToken = {
			tokenId,
			secretHash,
			maxCapabilities: [...options.maxCapabilities],
			labels: options.labels ? { ...options.labels } : undefined,
			expiresAt,
			singleUse: options.singleUse ?? true,
			used: false,
		};

		this.tokens.set(tokenId, token);
		return { token, secret: rawSecret };
	}

	/**
	 * Retrieves an enrollment token by ID.
	 */
	public getToken(tokenId: string): EnrollmentToken | undefined {
		return this.tokens.get(tokenId);
	}

	/**
	 * Enrolls a worker using an enrollment token and single-use secret.
	 * Binds worker identity, host capabilities, and prevents capability self-upgrades.
	 */
	public enrollWorker(request: EnrollWorkerRequest, now = Date.now()): WorkerIdentity {
		// 1. Check existing worker identity
		const existing = this.workers.get(request.workerId);
		if (existing) {
			if (existing.status === "revoked") {
				throw new EnrollmentError(`Worker ID '${request.workerId}' has been revoked and cannot re-enroll`);
			}
			if (existing.status === "active" || existing.status === "draining") {
				throw new DuplicateWorkerError(request.workerId);
			}
		}

		// 2. Validate token
		const token = this.tokens.get(request.tokenId);
		if (!token) {
			throw new EnrollmentError(`Invalid enrollment token '${request.tokenId}'`);
		}

		if (token.singleUse && token.used) {
			throw new EnrollmentError(`Enrollment token '${request.tokenId}' has already been used`);
		}

		const tokenExpiresAt = new Date(token.expiresAt).getTime();
		if (tokenExpiresAt <= now) {
			throw new EnrollmentError(`Enrollment token '${request.tokenId}' has expired`);
		}

		// 3. Verify secret
		const secretHash = sha256(request.secret);
		if (secretHash !== token.secretHash) {
			throw new EnrollmentError("Invalid enrollment secret");
		}

		// 4. Validate host engines
		if (!request.supportedHostEngines || request.supportedHostEngines.length === 0) {
			throw new EnrollmentError("Worker must support at least one host engine");
		}
		for (const engine of request.supportedHostEngines) {
			if (engine !== "bwrap" && engine !== "process") {
				throw new EnrollmentError(`Unsupported host engine '${engine}'`);
			}
		}

		// 5. Prevent capability self-upgrades
		const allowedCapsSet = new Set<Capability>(token.maxCapabilities);
		let finalCapabilities: Capability[];

		if (request.requestedCapabilities) {
			for (const cap of request.requestedCapabilities) {
				if (!allowedCapsSet.has(cap)) {
					throw new EnrollmentError(
						`Worker cannot claim capabilities beyond enrollment token grant: unauthorized capability '${cap}'`,
					);
				}
			}
			finalCapabilities = [...request.requestedCapabilities];
		} else {
			finalCapabilities = [...token.maxCapabilities];
		}

		// 6. Merge labels: token-defined labels cannot be overridden by worker
		const mergedLabels: Record<string, string> = {
			...(request.labels ?? {}),
			...(token.labels ?? {}),
		};

		// 7. Mark token as used
		token.used = true;

		// 8. Record worker validity
		const defaultWorkerLifetimeMs = 30 * 24 * 60 * 60 * 1000; // 30 days
		const workerExpiresAt = new Date(now + (request.expiresInMs ?? defaultWorkerLifetimeMs)).toISOString();

		const identity: WorkerIdentity = {
			workerId: request.workerId,
			publicKey: request.publicKey,
			supportedHostEngines: [...request.supportedHostEngines],
			platform: request.platform,
			labels: mergedLabels,
			maxCapabilities: finalCapabilities,
			enrolledAt: new Date(now).toISOString(),
			expiresAt: workerExpiresAt,
			status: "active",
		};

		this.workers.set(request.workerId, identity);
		return identity;
	}

	/**
	 * Retrieves worker identity, updating status to 'expired' if expired.
	 */
	public getWorker(workerId: string, now = Date.now()): WorkerIdentity | undefined {
		const worker = this.workers.get(workerId);
		if (!worker) return undefined;

		if (worker.status === "active" && new Date(worker.expiresAt).getTime() <= now) {
			worker.status = "expired";
		}
		return worker;
	}

	/**
	 * Checks if a worker is currently active and unexpired.
	 */
	public isWorkerActive(workerId: string, now = Date.now()): boolean {
		const worker = this.getWorker(workerId, now);
		return worker !== undefined && worker.status === "active";
	}

	/**
	 * Revokes a worker identity. Revoked workers cannot run jobs or re-enroll.
	 */
	public revokeWorker(workerId: string): void {
		const worker = this.workers.get(workerId);
		if (!worker) {
			throw new EnrollmentError(`Worker '${workerId}' not found`);
		}
		worker.status = "revoked";
	}

	/**
	 * Sets worker to draining status (finishes current tasks, accepts no new jobs).
	 */
	public drainWorker(workerId: string): void {
		const worker = this.workers.get(workerId);
		if (!worker) {
			throw new EnrollmentError(`Worker '${workerId}' not found`);
		}
		if (worker.status === "revoked") {
			throw new EnrollmentError(`Cannot drain revoked worker '${workerId}'`);
		}
		worker.status = "draining";
	}

	/**
	 * Rotates public key for an active worker.
	 */
	public rotateWorkerKey(workerId: string, newPublicKey: string, now = Date.now()): void {
		const worker = this.getWorker(workerId, now);
		if (!worker) {
			throw new EnrollmentError(`Worker '${workerId}' not found`);
		}
		if (worker.status !== "active") {
			throw new EnrollmentError(`Cannot rotate key for worker in status '${worker.status}'`);
		}
		if (!newPublicKey || typeof newPublicKey !== "string") {
			throw new EnrollmentError("Invalid public key");
		}
		worker.publicKey = newPublicKey;
	}

	/**
	 * Lists all enrolled workers with their current status.
	 */
	public listWorkers(now = Date.now()): WorkerIdentity[] {
		const result: WorkerIdentity[] = [];
		for (const id of this.workers.keys()) {
			const worker = this.getWorker(id, now);
			if (worker) {
				result.push({ ...worker });
			}
		}
		return result;
	}
}
