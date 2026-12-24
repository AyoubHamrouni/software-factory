import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { WriteLease } from "./types.ts";

export class LeaseManager {
	private readonly activeLocks = new Map<string, WriteLease>();
	private readonly leasesById = new Map<string, WriteLease>();

	/**
	 * Acquires a write lease for a resource path.
	 * Throws if the resource is currently leased by another task and that lease has not expired.
	 */
	acquire(taskId: string, resourcePath: string, ttlMs: number): WriteLease {
		const now = Date.now();
		const normalized = resolve(resourcePath);

		const existing = this.activeLocks.get(normalized);
		if (existing && existing.status === "active") {
			const expiresAt = new Date(existing.expiresAt).getTime();
			if (expiresAt > now) {
				if (existing.taskId !== taskId) {
					throw new Error(
						`Resource "${resourcePath}" is currently leased by task "${existing.taskId}" until ${existing.expiresAt}`,
					);
				}
				// If the same task is re-acquiring, mark previous lease as released
				existing.status = "released";
			} else {
				existing.status = "expired";
			}
		}

		const lease: WriteLease = {
			id: randomUUID(),
			taskId,
			resourcePath,
			acquiredAt: new Date(now).toISOString(),
			expiresAt: new Date(now + ttlMs).toISOString(),
			status: "active",
		};

		this.activeLocks.set(normalized, lease);
		this.leasesById.set(lease.id, lease);
		return lease;
	}

	/**
	 * Releases an active lease owned by taskId.
	 */
	release(taskId: string, leaseId: string): void {
		const lease = this.leasesById.get(leaseId);
		if (!lease) {
			throw new Error(`Lease "${leaseId}" not found`);
		}
		if (lease.taskId !== taskId) {
			throw new Error(`Task "${taskId}" does not own lease "${leaseId}" (owned by "${lease.taskId}")`);
		}

		if (lease.status === "active") {
			lease.status = "released";
		}

		const normalized = resolve(lease.resourcePath);
		if (this.activeLocks.get(normalized)?.id === lease.id) {
			this.activeLocks.delete(normalized);
		}
	}

	/**
	 * Checks if a resource has an active, non-expired lease.
	 */
	isLocked(resourcePath: string): boolean {
		const normalized = resolve(resourcePath);
		const lease = this.activeLocks.get(normalized);
		if (!lease || lease.status !== "active") {
			return false;
		}

		const expiresAt = new Date(lease.expiresAt).getTime();
		if (expiresAt <= Date.now()) {
			lease.status = "expired";
			this.activeLocks.delete(normalized);
			return false;
		}

		return true;
	}

	/**
	 * Reaps and marks all expired active leases as "expired".
	 * Returns the count of newly expired leases reaped.
	 */
	reapExpired(): number {
		const now = Date.now();
		let reaped = 0;

		for (const [normalized, lease] of Array.from(this.activeLocks.entries())) {
			if (lease.status === "active" && new Date(lease.expiresAt).getTime() <= now) {
				lease.status = "expired";
				this.activeLocks.delete(normalized);
				reaped++;
			}
		}

		return reaped;
	}

	/**
	 * Retrieves a lease by ID.
	 */
	getLease(leaseId: string): WriteLease | undefined {
		return this.leasesById.get(leaseId);
	}
}
