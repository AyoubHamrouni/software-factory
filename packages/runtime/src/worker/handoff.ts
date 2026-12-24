import type { SubtaskDelegationContract } from "../task-store.ts";
import type { WorkerClient, WorkerExecutionOptions, WorkerHandoffPackage, WorkerResultPackage } from "./protocol.ts";

export interface TaskAttemptState {
	taskId: string;
	attempt: number;
	executorName: string;
	status: "in-flight" | "completed" | "failed" | "aborted" | "fenced";
	result?: WorkerResultPackage;
	startedAt: string;
	completedAt?: string;
}

export interface ContinuationRequest {
	taskId: string;
	previousAttempt: number;
	nextExecutor: WorkerClient;
	nextExecutorName: string;
	contract: SubtaskDelegationContract;
	handoffPackage: WorkerHandoffPackage;
	options?: WorkerExecutionOptions;
}

export class TaskHandoffCoordinator {
	private attempts = new Map<string, TaskAttemptState>();
	private fencedAttempts = new Set<string>();

	private makeKey(taskId: string, attempt: number): string {
		return `${taskId}:attempt-${attempt}`;
	}

	async executeAttempt(
		handoff: WorkerHandoffPackage,
		executor: WorkerClient,
		executorName: string,
		attempt: number,
		options?: WorkerExecutionOptions,
	): Promise<WorkerResultPackage> {
		const key = this.makeKey(handoff.taskId, attempt);
		const state: TaskAttemptState = {
			taskId: handoff.taskId,
			attempt,
			executorName,
			status: "in-flight",
			startedAt: new Date().toISOString(),
		};
		this.attempts.set(key, state);

		try {
			const result = await executor.execute(handoff, options);

			// Check if this attempt was fenced while in-flight
			if (this.fencedAttempts.has(key)) {
				state.status = "fenced";
				state.completedAt = new Date().toISOString();
				throw new Error(
					`Stale settlement rejected: attempt ${attempt} for task ${handoff.taskId} was fenced before completion`,
				);
			}

			state.status = result.status;
			state.result = result;
			state.completedAt = new Date().toISOString();
			return result;
		} catch (err) {
			if (this.fencedAttempts.has(key)) {
				state.status = "fenced";
			} else {
				state.status = "failed";
			}
			state.completedAt = new Date().toISOString();
			throw err;
		}
	}

	fenceAttempt(taskId: string, attempt: number): void {
		const key = this.makeKey(taskId, attempt);
		this.fencedAttempts.add(key);
		const state = this.attempts.get(key);
		if (state && state.status === "in-flight") {
			state.status = "fenced";
			state.completedAt = new Date().toISOString();
		}
	}

	async handoffToNextExecutor(req: ContinuationRequest): Promise<WorkerResultPackage> {
		// 1. Fence previous attempt so it can never settle this task
		this.fenceAttempt(req.taskId, req.previousAttempt);

		const nextAttemptNumber = req.previousAttempt + 1;

		// 2. Monotonic authority check: new authority cannot exceed parent/previous authority
		const prevHandoff = req.handoffPackage;
		if (prevHandoff.contract.authority && req.contract.authority) {
			const prevCaps = new Set(prevHandoff.contract.authority.capabilities);
			const nextCaps = req.contract.authority.capabilities;
			const escalated = nextCaps.filter((c) => !prevCaps.has(c));
			if (escalated.length > 0) {
				throw new Error(
					`Handoff authority escalation forbidden: next executor requested [${escalated.join(
						", ",
					)}] which exceeds previous authority [${Array.from(prevCaps).join(", ")}]`,
				);
			}
		}

		// 3. Compile fresh handoff package preserving taskId
		const freshHandoff: WorkerHandoffPackage = {
			...req.handoffPackage,
			taskId: req.taskId,
			contract: req.contract,
		};

		// 4. Dispatch next attempt through new executor
		return this.executeAttempt(freshHandoff, req.nextExecutor, req.nextExecutorName, nextAttemptNumber, req.options);
	}

	getAttemptState(taskId: string, attempt: number): TaskAttemptState | undefined {
		return this.attempts.get(this.makeKey(taskId, attempt));
	}
}
