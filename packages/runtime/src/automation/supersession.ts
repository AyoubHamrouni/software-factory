import type { TaskStore } from "../task-store.ts";

export interface InFlightAttempt {
	taskId: string;
	repository: string;
	branch?: string;
	prNumber?: number;
	commitSha?: string;
	leaseId?: string;
	fenced: boolean;
	createdAt: string;
}

export interface SupersededAttempt {
	supersededTaskId: string;
	leaseId?: string;
	oldCommit?: string;
	newCommit: string;
	fenced: boolean;
	reason: string;
}

export class SupersessionManager {
	private readonly inFlightAttempts = new Map<string, InFlightAttempt>();
	private readonly fencedLeaseIds = new Set<string>();
	private readonly fencedTaskIds = new Set<string>();

	/**
	 * Registers an active in-flight task attempt for tracking.
	 */
	registerInFlight(
		attempt: Omit<InFlightAttempt, "fenced" | "createdAt"> & { fenced?: boolean; createdAt?: string },
	): void {
		const fullAttempt: InFlightAttempt = {
			...attempt,
			fenced: attempt.fenced ?? false,
			createdAt: attempt.createdAt ?? new Date().toISOString(),
		};
		this.inFlightAttempts.set(attempt.taskId, fullAttempt);
	}

	/**
	 * Checks if a lease or task has been fenced by supersession.
	 */
	isFenced(leaseIdOrTaskId: string): boolean {
		return this.fencedLeaseIds.has(leaseIdOrTaskId) || this.fencedTaskIds.has(leaseIdOrTaskId);
	}

	/**
	 * Fences an attempt and its associated lease.
	 */
	fenceAttempt(taskId: string): void {
		this.fencedTaskIds.add(taskId);
		const attempt = this.inFlightAttempts.get(taskId);
		if (attempt) {
			attempt.fenced = true;
			if (attempt.leaseId) {
				this.fencedLeaseIds.add(attempt.leaseId);
			}
		}
	}

	/**
	 * Detects when a new event supersedes an active in-flight task attempt on the same branch or PR.
	 * Fences the superseded attempt and cancels the task in the TaskStore.
	 */
	checkAndSupersede(params: {
		repository: string;
		branch?: string;
		prNumber?: number;
		newCommitSha: string;
		taskStore?: TaskStore;
	}): SupersededAttempt[] {
		const superseded: SupersededAttempt[] = [];

		for (const [taskId, attempt] of this.inFlightAttempts.entries()) {
			if (attempt.fenced) {
				continue;
			}

			if (attempt.repository !== params.repository) {
				continue;
			}

			// Match branch or PR
			const isBranchMatch = params.branch && attempt.branch && attempt.branch === params.branch;
			const isPrMatch =
				params.prNumber !== undefined && attempt.prNumber !== undefined && attempt.prNumber === params.prNumber;

			if (!isBranchMatch && !isPrMatch) {
				continue;
			}

			// Check commit SHA change
			if (attempt.commitSha && attempt.commitSha !== params.newCommitSha) {
				this.fenceAttempt(taskId);

				const reason = `Superseded by newer commit ${params.newCommitSha} on ${params.branch ?? `PR #${params.prNumber}`}`;

				if (params.taskStore) {
					try {
						params.taskStore.cancelTask(taskId, reason);
					} catch (_err: unknown) {
						// Task may have already finished or aborted
					}
				}

				superseded.push({
					supersededTaskId: taskId,
					...(attempt.leaseId ? { leaseId: attempt.leaseId } : {}),
					...(attempt.commitSha ? { oldCommit: attempt.commitSha } : {}),
					newCommit: params.newCommitSha,
					fenced: true,
					reason,
				});
			}
		}

		return superseded;
	}

	getActiveAttempts(): InFlightAttempt[] {
		return Array.from(this.inFlightAttempts.values()).filter((a) => !a.fenced);
	}

	getAttempt(taskId: string): InFlightAttempt | undefined {
		return this.inFlightAttempts.get(taskId);
	}

	completeAttempt(taskId: string): void {
		this.inFlightAttempts.delete(taskId);
	}
}
