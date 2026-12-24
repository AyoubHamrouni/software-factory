/**
 * Plan 09 (slice 09.3) serial dependency runner kernel.
 *
 * Pure types and dependency-ordering helpers for durable milestone runs.
 * Persistence lives in ProjectStore (project_runs / project_run_attempts
 * tables); orchestration lives in ProjectService. This module stays free of
 * storage imports so the ordering rules are unit-testable without SQLite.
 *
 * Per-attempt repetition policy belongs to this slice (09.1 left an explicit
 * carve-out for it): each task gets a bounded number of attempts, each with
 * an isolated candidate workspace path. Completion of a run never implies
 * owner acceptance of the milestone; acceptance is a separate gate.
 */

/** Durable states for a serial milestone run. */
export type ProjectRunState =
	| "queued"
	| "running"
	| "paused"
	| "verifying"
	| "completed"
	| "failed"
	| "cancelled"
	| "needs-reconciliation";

/** Durable states for a single dispatched attempt. */
export type RunAttemptState = "queued" | "running" | "completed" | "failed" | "blocked" | "suspended" | "cancelled";

/** Outcomes a driver can settle an attempt with. */
export type RunAttemptOutcome = "completed" | "failed" | "blocked";

/**
 * Bounded retry policy: at most this many attempts per task (the initial
 * dispatch plus retries). The driver never creates a further attempt once a
 * task has reached this count; the run fails instead.
 */
export const MAX_RUN_ATTEMPTS_PER_TASK = 3;

export interface RunPendingEffect {
	operation: string;
	operationDigest: string;
	status: "pending" | "approved" | "denied";
	approvedBy?: string;
}

export interface RunSuspendedTask {
	taskId: string;
	reason: string;
}

export interface RunAttemptView {
	id: string;
	taskId: string;
	attemptNumber: number;
	retryCount: number;
	state: RunAttemptState;
	workspacePath: string;
	fencingToken: number;
	/** Authorized grant captured live at dispatch; null when none was recorded. */
	grant: unknown;
	reservationId?: string;
	outcome?: RunAttemptOutcome;
	reason?: string;
	createdAt: string;
	updatedAt: string;
}

export interface ProjectRunView {
	id: string;
	projectId: string;
	milestoneId: string;
	state: ProjectRunState;
	acceptedRevision: number;
	candidateBase: string | null;
	leaseOwner: string;
	fencingToken: number;
	attemptIds: string[];
	reservationIds: string[];
	pendingEffects: RunPendingEffect[];
	verificationRefs: string[];
	suspendedTasks: RunSuspendedTask[];
	attempts: RunAttemptView[];
	createdAt: string;
	updatedAt: string;
}

export interface TaskDependencyNode {
	taskId: string;
	declaredDependencies: string[];
}

/**
 * Derives an isolated candidate workspace path for an attempt. The path is a
 * record only (09.4 creates the workspace); distinct attempt numbers always
 * yield distinct paths so retries never share candidate state.
 */
export function attemptWorkspacePath(
	candidateBase: string | null,
	runId: string,
	taskId: string,
	attemptNumber: number,
): string {
	const base = candidateBase?.trim() ? candidateBase.trim() : "candidate";
	return `${base}:runs/${runId}/${taskId}/attempt-${attemptNumber}`;
}

/**
 * Throws when the task dependency graph contains a cycle (including a
 * self-dependency). Dependencies on unknown task IDs are ignored here;
 * dispatch treats an unsatisfiable dependency as never-ready rather than a
 * cycle.
 */
export function detectTaskDependencyCycle(nodes: TaskDependencyNode[]): void {
	const adjacency = new Map<string, string[]>();
	for (const node of nodes) {
		adjacency.set(node.taskId, [...node.declaredDependencies]);
	}
	const UNVISITED = 0;
	const VISITING = 1;
	const VISITED = 2;
	const states = new Map<string, number>();
	for (const node of nodes) {
		states.set(node.taskId, UNVISITED);
	}

	function visit(taskId: string, path: string[]): void {
		states.set(taskId, VISITING);
		path.push(taskId);
		for (const dep of adjacency.get(taskId) ?? []) {
			if (!adjacency.has(dep)) continue;
			const depState = states.get(dep);
			if (depState === VISITING) {
				const cycleStart = path.indexOf(dep);
				throw new Error(`Task dependency cycle detected: ${[...path.slice(cycleStart), dep].join(" -> ")}`);
			}
			if (depState === UNVISITED) {
				visit(dep, path);
			}
		}
		path.pop();
		states.set(taskId, VISITED);
	}

	for (const node of nodes) {
		if (states.get(node.taskId) === UNVISITED) {
			visit(node.taskId, []);
		}
	}
}

/**
 * Returns the tasks that are ready to dispatch, in input order: every
 * declared dependency is completed, and the task itself is neither settled
 * (completed/failed/blocked) nor suspended. Unknown dependencies are never
 * satisfied, so tasks that depend on them stay undispatched.
 */
export function computeReadyTasks(
	nodes: TaskDependencyNode[],
	completedTaskIds: ReadonlySet<string>,
	settledTaskIds: ReadonlySet<string>,
	suspendedTaskIds: ReadonlySet<string>,
): string[] {
	const ready: string[] = [];
	for (const node of nodes) {
		if (settledTaskIds.has(node.taskId) || suspendedTaskIds.has(node.taskId)) continue;
		let satisfied = true;
		for (const dep of node.declaredDependencies) {
			if (!completedTaskIds.has(dep)) {
				satisfied = false;
				break;
			}
		}
		if (satisfied) ready.push(node.taskId);
	}
	return ready;
}

/**
 * Returns the transitive dependents of a task (direct and indirect), in input
 * order, excluding tasks that already settled. Used to suspend only the work
 * a blocker actually makes unreachable.
 */
export function computeTransitiveDependents(nodes: TaskDependencyNode[], taskId: string): string[] {
	const dependents = new Map<string, string[]>();
	for (const node of nodes) {
		for (const dep of node.declaredDependencies) {
			const list = dependents.get(dep) ?? [];
			list.push(node.taskId);
			dependents.set(dep, list);
		}
	}
	const result: string[] = [];
	const seen = new Set<string>([taskId]);
	const queue = [...(dependents.get(taskId) ?? [])];
	while (queue.length > 0) {
		const current = queue.shift() as string;
		if (seen.has(current)) continue;
		seen.add(current);
		result.push(current);
		for (const next of dependents.get(current) ?? []) {
			if (!seen.has(next)) queue.push(next);
		}
	}
	return result;
}
