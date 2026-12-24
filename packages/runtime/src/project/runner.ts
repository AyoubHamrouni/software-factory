import type { CapabilityGrant } from "../capability-policy.ts";
import type { TaskStore } from "../task-store.ts";

/**
 * Plan 09 (slice 09.1) executor seam.
 *
 * The runtime orchestrates injected executors and never imports outer CLI or
 * UI modules; the dependency arrow is CLI -> runtime, never reversed. This
 * module owns only the interface plus the attachment helper that binds an
 * executor to the native task ID created by Plan 06 (`linkTask` task IDs).
 *
 * Later slices build on this seam without changing it: budgets (09.2), the
 * serial runner (09.3), integration (09.4), lifecycle (09.5), outcomes (09.6).
 * This slice adds no project mutations and no provider transport.
 */

export interface ProjectTaskExecuteOptions {
	runId: string;
	signal?: AbortSignal;
}

/** Live authority and identity handed to the injected executor per execution. */
export interface ProjectTaskExecutorRequest extends ProjectTaskExecuteOptions {
	/** Native 06 task ID this execution is attached to. Never fabricated. */
	taskId: string;
	/** Real grant resolved live from the TaskStore. Undefined when none was recorded. */
	grant: CapabilityGrant | undefined;
}

export type ProjectTaskExecutionOutcome = "completed" | "failed" | "aborted";

export interface ProjectTaskExecutionResult {
	taskId: string;
	runId: string;
	outcome: ProjectTaskExecutionOutcome;
	reason?: string;
}

/**
 * Injected execution backend. Implemented outside the runtime package
 * (first implementation: the CLI-side project executor module).
 */
export interface ProjectTaskExecutor {
	readonly kind: string;
	execute(request: ProjectTaskExecutorRequest): Promise<ProjectTaskExecutionResult>;
}

export interface AttachedProjectTaskExecutor {
	readonly taskId: string;
	readonly executor: ProjectTaskExecutor;
	execute(options: ProjectTaskExecuteOptions): Promise<ProjectTaskExecutionResult>;
}

export function attachProjectExecutor(options: {
	taskStore: TaskStore;
	taskId: string;
	executor: ProjectTaskExecutor;
}): AttachedProjectTaskExecutor {
	const { taskStore, taskId, executor } = options;
	if (!taskStore.getTask(taskId)) {
		throw new Error(`Cannot attach project executor: unknown engineering task '${taskId}'`);
	}
	return {
		taskId,
		executor,
		async execute(execOptions: ProjectTaskExecuteOptions): Promise<ProjectTaskExecutionResult> {
			const current = taskStore.getTask(taskId);
			if (!current) {
				throw new Error(`Cannot execute project task '${taskId}': task record is gone`);
			}
			if (execOptions.signal?.aborted) {
				throw new Error(`Project task '${taskId}' run '${execOptions.runId}' was cancelled before execution`);
			}
			if (current.status !== "active") {
				if (current.status === "aborted") {
					throw new Error(
						`Project task '${taskId}' was cancelled (status 'aborted'); refusing execution for run '${execOptions.runId}'`,
					);
				}
				throw new Error(`Cannot execute project task '${taskId}': task status is '${current.status}'`);
			}
			const cancellation = Object.values(current.runDecisions).find(
				(decision) =>
					decision.runId === execOptions.runId &&
					decision.kind === "cancellation" &&
					decision.decision === "cancelled",
			);
			if (cancellation) {
				throw new Error(
					`Project task '${taskId}' run '${execOptions.runId}' was cancelled` +
						(cancellation.reason ? `: ${cancellation.reason}` : ""),
				);
			}
			const result = await executor.execute({
				taskId,
				runId: execOptions.runId,
				...(execOptions.signal !== undefined ? { signal: execOptions.signal } : {}),
				grant: taskStore.getGrant(taskId),
			});
			if (result.taskId !== taskId || result.runId !== execOptions.runId) {
				throw new Error(
					`Project executor result does not match the attached task and run ` +
						`(expected '${taskId}/${execOptions.runId}', got '${result.taskId}/${result.runId}')`,
				);
			}
			return result;
		},
	};
}
