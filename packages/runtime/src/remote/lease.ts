import { randomUUID } from "node:crypto";
import type { CreateRemoteJobOptions, JobState, RemoteJob, RemoteLease, RemoteResult } from "./types.ts";

export class StaleFencingTokenError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StaleFencingTokenError";
	}
}

export class LeaseExpiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LeaseExpiredError";
	}
}

export class JobStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JobStateError";
	}
}

export class RemoteLeaseManager {
	private readonly jobs = new Map<string, RemoteJob>();
	private readonly leases = new Map<string, RemoteLease>();
	private readonly results = new Map<string, RemoteResult>();

	/**
	 * Creates and registers a new remote job.
	 */
	public createJob(options: CreateRemoteJobOptions, now = Date.now()): RemoteJob {
		if (this.jobs.has(options.jobId)) {
			throw new JobStateError(`Job '${options.jobId}' already exists`);
		}

		const job: RemoteJob = {
			jobId: options.jobId,
			taskId: options.taskId,
			attempt: options.attempt ?? 1,
			leaseToken: null,
			fencingToken: 0,
			state: "queued",
			controllerId: options.controllerId,
			workerId: null,
			envelope: options.envelope ?? null,
			expiresAt: options.expiresAt ?? null,
			createdAt: new Date(now).toISOString(),
		};

		this.jobs.set(job.jobId, job);
		return job;
	}

	/**
	 * Claims a job for a worker, issuing a new lease and incrementing the monotonic fencing token.
	 */
	public acquireLease(jobId: string, workerId: string, options?: { ttlMs?: number }, now = Date.now()): RemoteLease {
		const job = this.jobs.get(jobId);
		if (!job) {
			throw new JobStateError(`Job '${jobId}' not found`);
		}

		// Check terminal states
		if (job.state === "settled" || job.state === "cancelled" || job.state === "rejected") {
			throw new JobStateError(`Cannot lease job '${jobId}' in terminal state '${job.state}'`);
		}

		// If currently leased or running, check whether current lease has expired
		const currentLease = this.leases.get(jobId);
		if (currentLease) {
			const isExpired = new Date(currentLease.expiresAt).getTime() <= now;
			if (!isExpired && currentLease.workerId !== workerId) {
				throw new JobStateError(
					`Job '${jobId}' is currently leased by worker '${currentLease.workerId}' until ${currentLease.expiresAt}`,
				);
			}
		}

		const ttlMs = options?.ttlMs ?? 30_000;
		const leasedAt = new Date(now).toISOString();
		const expiresAt = new Date(now + ttlMs).toISOString();

		// Monotonic fencing token increment
		job.fencingToken += 1;
		const leaseId = `lease-${randomUUID()}`;

		const newLease: RemoteLease = {
			leaseId,
			jobId,
			workerId,
			fencingToken: job.fencingToken,
			leasedAt,
			expiresAt,
			heartbeatAt: leasedAt,
		};

		job.workerId = workerId;
		job.leaseToken = leaseId;
		job.state = "leased";
		job.expiresAt = expiresAt;

		this.leases.set(jobId, newLease);
		return newLease;
	}

	/**
	 * Extends lease expiration through worker heartbeat.
	 * Fails with StaleFencingTokenError if token is stale, or LeaseExpiredError if lease has expired.
	 */
	public heartbeat(
		jobId: string,
		workerId: string,
		fencingToken: number,
		extensionMs = 30_000,
		now = Date.now(),
	): RemoteLease {
		const lease = this.leases.get(jobId);
		if (!lease) {
			throw new LeaseExpiredError(`No active lease found for job '${jobId}'`);
		}

		if (lease.workerId !== workerId) {
			throw new StaleFencingTokenError(
				`Worker '${workerId}' does not hold current lease for job '${jobId}' (held by '${lease.workerId}')`,
			);
		}

		if (fencingToken !== lease.fencingToken) {
			throw new StaleFencingTokenError(
				`Stale fencing token for job '${jobId}': expected ${lease.fencingToken}, got ${fencingToken}`,
			);
		}

		if (new Date(lease.expiresAt).getTime() <= now) {
			// Mark job as needs-reconciliation on expired heartbeat
			const job = this.jobs.get(jobId);
			if (job && job.state !== "settled" && job.state !== "cancelled") {
				job.state = "needs-reconciliation";
			}
			throw new LeaseExpiredError(`Lease for job '${jobId}' has expired`);
		}

		lease.expiresAt = new Date(now + extensionMs).toISOString();
		lease.heartbeatAt = new Date(now).toISOString();

		const job = this.jobs.get(jobId);
		if (job) {
			job.expiresAt = lease.expiresAt;
		}

		return lease;
	}

	/**
	 * Validates that an operation (observation append, artifact upload, settlement)
	 * comes from the current lease holder with a valid non-stale fencing token.
	 */
	public validateOperation(jobId: string, workerId: string, fencingToken: number, now = Date.now()): void {
		const job = this.jobs.get(jobId);
		if (!job) {
			throw new JobStateError(`Job '${jobId}' not found`);
		}

		const lease = this.leases.get(jobId);
		if (!lease) {
			throw new StaleFencingTokenError(`No active lease found for job '${jobId}'`);
		}

		if (lease.workerId !== workerId) {
			throw new StaleFencingTokenError(
				`Worker mismatch: '${workerId}' does not hold lease for job '${jobId}' (held by '${lease.workerId}')`,
			);
		}

		if (fencingToken !== lease.fencingToken) {
			throw new StaleFencingTokenError(`Stale fencing token: expected ${lease.fencingToken}, got ${fencingToken}`);
		}

		if (new Date(lease.expiresAt).getTime() <= now) {
			if (job.state !== "settled" && job.state !== "cancelled") {
				job.state = "needs-reconciliation";
			}
			throw new LeaseExpiredError(`Lease for job '${jobId}' has expired at ${lease.expiresAt}`);
		}
	}

	/**
	 * Progresses the state of a job under an active lease.
	 */
	public transitionJobState(
		jobId: string,
		workerId: string,
		fencingToken: number,
		newState: JobState,
		now = Date.now(),
	): RemoteJob {
		this.validateOperation(jobId, workerId, fencingToken, now);
		const job = this.jobs.get(jobId)!;

		job.state = newState;
		return job;
	}

	/**
	 * Settles a job with final result, verifying the fencing token.
	 */
	public settleJob(
		jobId: string,
		workerId: string,
		fencingToken: number,
		result: RemoteResult,
		now = Date.now(),
	): RemoteJob {
		this.validateOperation(jobId, workerId, fencingToken, now);

		if (result.jobId !== jobId || result.workerId !== workerId || result.fencingToken !== fencingToken) {
			throw new StaleFencingTokenError("Result identity parameters do not match current lease");
		}

		const job = this.jobs.get(jobId)!;
		job.state = "settled";
		this.results.set(jobId, result);
		return job;
	}

	/**
	 * Cancels a job from controller side, immediately fencing out any active worker.
	 */
	public cancelJob(jobId: string, _reason?: string): RemoteJob {
		const job = this.jobs.get(jobId);
		if (!job) {
			throw new JobStateError(`Job '${jobId}' not found`);
		}

		job.state = "cancelled";
		// Revoke the active lease so future worker operations are fenced out
		this.leases.delete(jobId);
		return job;
	}

	/**
	 * Scans for expired leases, fencing out stale holders and marking jobs as 'needs-reconciliation'.
	 */
	public checkAndReconcileExpiredLeases(now = Date.now()): string[] {
		const reconciledJobIds: string[] = [];

		for (const [jobId, lease] of this.leases.entries()) {
			if (new Date(lease.expiresAt).getTime() <= now) {
				const job = this.jobs.get(jobId);
				if (job && (job.state === "leased" || job.state === "running" || job.state === "uploading")) {
					job.state = "needs-reconciliation";
					reconciledJobIds.push(jobId);
				}
				// Remove the expired lease so stale holder cannot heartbeat or settle
				this.leases.delete(jobId);
			}
		}

		return reconciledJobIds;
	}

	public getJob(jobId: string): RemoteJob | undefined {
		return this.jobs.get(jobId);
	}

	public getLease(jobId: string): RemoteLease | undefined {
		return this.leases.get(jobId);
	}

	public getResult(jobId: string): RemoteResult | undefined {
		return this.results.get(jobId);
	}

	public listJobs(): RemoteJob[] {
		return Array.from(this.jobs.values());
	}
}
