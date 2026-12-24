/**
 * Plan 09 (slice 09.5) local worker lifecycle and process recovery.
 *
 * This module owns the process seam for locally launched workers; the
 * durable record lives in ProjectStore (`project_worker_runs`, created by
 * `migrations.ts`). Placement: the worker run is project-owned durable
 * state (pinned to the accepted revision, fenced by the revision-change
 * handoff in `store.acceptRevision`), so it belongs in `project/` next to
 * `runs.ts` rather than in `worker/` (which owns the trust protocol and
 * the in-process loopback driver, not process supervision or revision
 * pinning).
 *
 * Durability contract (shared with plain-JS owner scripts in tests):
 * - One row per launched worker keyed by a durable run ID (UUID). The row
 *   survives child-process death and owner-process death; nothing about a
 *   live process is needed to reattach.
 * - One append-only log file per run (`<logsDir>/<runId>.log`). The worker
 *   writes stdout/stderr there; the file outlives every process involved.
 * - One heartbeat lease per run (`lease_expires_at`). A new owner tells a
 *   live worker from an orphan by PID liveness plus lease expiry, and an
 *   expired lease forces reconciliation before any replay.
 *
 * Cancellation sources (parent UI exit is only one of them, and the
 * weakest): explicit `cancel` (kills a live worker and records
 * `cancelled`), worker death (recorded `completed`/`failed` with logs
 * retained), and lease-driven reconciliation (`needs-reconciliation` then
 * `reconciled`). An owner dying without cancelling never cancels the row;
 * the next owner reattaches and reconciles explicitly.
 *
 * The runtime never imports CLI modules. No live provider calls; worker
 * output in tests is scripted model output (plain node scripts).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectStore } from "./store.ts";
import { ValidationError } from "./store.ts";

/** Durable states for a locally launched worker run. */
export type WorkerRunStatus =
	| "running"
	| "reattached"
	| "completed"
	| "failed"
	| "cancelled"
	| "needs-reconciliation"
	| "reconciled";

/** Rows that still represent live (or adopted-live) work. */
export const ACTIVE_WORKER_RUN_STATES: readonly WorkerRunStatus[] = ["running", "reattached"];

/** Rows that are historical and never execute again. */
export const TERMINAL_WORKER_RUN_STATES: readonly WorkerRunStatus[] = [
	"completed",
	"failed",
	"cancelled",
	"reconciled",
];

/** Default heartbeat lease granted at launch/replay, in milliseconds. */
export const DEFAULT_WORKER_LEASE_TTL_MS = 60_000;

export interface WorkerRunView {
	runId: string;
	commandId: string;
	projectId: string;
	milestoneId: string | null;
	taskId: string | null;
	attemptId: string | null;
	/** Accepted plan revision the work is pinned to; late results on a stale pin are refused. */
	acceptedRevision: number;
	status: WorkerRunStatus;
	/** Last known OS PID; null when never observed (durable ID never depends on it). */
	pid: number | null;
	/** Actor that launched the run (owner identity supplied by local adapters). */
	owner: string;
	logsPath: string;
	leaseTtlMs: number | null;
	leaseExpiresAt: string | null;
	heartbeatAt: string | null;
	result: unknown;
	createdAt: string;
	updatedAt: string;
}

export interface WorkerSpawnSpec {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	/** Detached workers survive owner-process death (separate process group). */
	detached?: boolean;
}

export interface LaunchLocalWorkerInput {
	commandId: string;
	actor: string;
	projectId: string;
	milestoneId?: string;
	taskId?: string;
	attemptId?: string;
	logsDir: string;
	/** Durable ID; generated when omitted so the caller can derive the log path up front. */
	runId?: string;
	leaseTtlMs?: number;
	spawn: WorkerSpawnSpec;
}

export interface WorkerExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

export interface LocalWorkerHandle {
	runId: string;
	pid: number | undefined;
	logsPath: string;
	kill(signal?: NodeJS.Signals): boolean;
	waitForExit(timeoutMs?: number): Promise<WorkerExitInfo>;
	view(): Promise<WorkerRunView>;
}

function requireNonEmpty(value: string | undefined, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new ValidationError(`${field} is required and must be a non-empty string`);
	}
	return value.trim();
}

/** Returns true when a PID currently exists (ESRCH/EPERM-safe probe). */
export function isPidAlive(pid: number | undefined | null): boolean {
	if (pid === undefined || pid === null || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Appends one line to a worker log file, creating parent directories. */
export function appendWorkerLog(logsPath: string, line: string): void {
	const path = requireNonEmpty(logsPath, "logsPath");
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${line}\n`, "utf8");
}

/** Reads a worker log file; missing files read as empty (never throws for recovery reads). */
export function readWorkerLog(logsPath: string): string {
	const path = requireNonEmpty(logsPath, "logsPath");
	if (!existsSync(path)) return "";
	return readFileSync(path, "utf8");
}

/**
 * Process seam over the durable worker-run record. State transitions go
 * through ProjectStore (mutation envelope + actor); this class only adds
 * process supervision (spawn, liveness, kill) and log wiring.
 */
export class LocalWorkerHost {
	private readonly store: ProjectStore;

	constructor(store: ProjectStore) {
		if (!store) throw new ValidationError("store is required");
		this.store = store;
	}

	/**
	 * Records the durable run row first, then spawns the REAL child process
	 * with stdout/stderr redirected to the durable log file. A spawn failure
	 * records the run as failed (logs retained) and rethrows.
	 */
	launch(input: LaunchLocalWorkerInput): LocalWorkerHandle {
		if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
		const commandId = requireNonEmpty(input.commandId, "commandId");
		const actor = requireNonEmpty(input.actor, "actor");
		const projectId = requireNonEmpty(input.projectId, "projectId");
		const logsDir = requireNonEmpty(input.logsDir, "logsDir");
		if (!input.spawn || typeof input.spawn !== "object" || !input.spawn.command?.trim()) {
			throw new ValidationError("spawn.command is required and must be a non-empty string");
		}
		const runId = input.runId?.trim() || randomUUID();
		const logsPath = join(logsDir, `${runId}.log`);
		mkdirSync(logsDir, { recursive: true });

		// Idempotent replay: the same command returns the existing durable
		// run WITHOUT spawning a duplicate worker. The returned handle is
		// supervisory only (no owned child); adopt via reattach for control.
		const replayed = this.store.getWorkerRunByCommand(commandId);
		if (replayed) {
			const store = this.store;
			const replayedRunId = replayed.runId;
			const replayedLogsPath = replayed.logsPath;
			return {
				runId: replayedRunId,
				pid: undefined,
				logsPath: replayedLogsPath,
				kill(): boolean {
					return false;
				},
				async waitForExit(timeoutMs = 15000): Promise<WorkerExitInfo> {
					const deadline = Date.now() + timeoutMs;
					for (;;) {
						const current = store.getWorkerRun(replayedRunId);
						if (!isPidAlive(current.pid)) return { code: null, signal: null };
						if (Date.now() > deadline) {
							throw new Error(
								`Timed out after ${timeoutMs}ms waiting for worker run '${replayedRunId}' to exit`,
							);
						}
						await new Promise((resolve) => setTimeout(resolve, 50));
					}
				},
				async view(): Promise<WorkerRunView> {
					return store.getWorkerRun(replayedRunId);
				},
			};
		}

		const view = this.store.launchWorkerRun({
			commandId,
			actor,
			projectId,
			...(input.milestoneId !== undefined ? { milestoneId: input.milestoneId } : {}),
			...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
			...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
			runId,
			logsPath,
			...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
		});
		appendWorkerLog(logsPath, `worker run ${view.runId} launched by ${actor} for project ${projectId}`);

		let child: ChildProcess | undefined;
		try {
			const fd = openSync(logsPath, "a");
			try {
				child = spawn(input.spawn.command.trim(), input.spawn.args ?? [], {
					env: { ...process.env, ...input.spawn.env },
					detached: input.spawn.detached === true,
					stdio: ["ignore", fd, fd],
				});
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			appendWorkerLog(logsPath, `worker run ${view.runId} failed to spawn: ${reason}`);
			this.store.completeWorkerRun({
				actor,
				runId: view.runId,
				status: "failed",
				result: {
					subtaskId: view.taskId ?? view.runId,
					status: "failed",
					artifacts: [],
					verifications: [],
					reason: `spawn failed: ${reason}`,
				},
			});
			throw error;
		}
		const spawned = child;
		if (spawned.pid === undefined) {
			throw new ValidationError(`Worker spawn produced no PID for run '${view.runId}'`);
		}
		if (input.spawn.detached === true) {
			spawned.unref();
		}
		appendWorkerLog(logsPath, `worker run ${view.runId} spawned pid ${spawned.pid}`);
		this.store.recordWorkerHeartbeat({ runId: view.runId, pid: spawned.pid });

		const store = this.store;
		return {
			runId: view.runId,
			pid: spawned.pid,
			logsPath,
			kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
				try {
					if (spawned.exitCode === null && spawned.signalCode === null) {
						return spawned.kill(signal);
					}
				} catch {
					// Fall through to PID-based kill.
				}
				try {
					process.kill(spawned.pid as number, signal);
					return true;
				} catch {
					return false;
				}
			},
			waitForExit(timeoutMs = 15000): Promise<WorkerExitInfo> {
				return new Promise((resolve, reject) => {
					if (spawned.exitCode !== null || spawned.signalCode !== null) {
						resolve({ code: spawned.exitCode, signal: spawned.signalCode });
						return;
					}
					const timer = setTimeout(() => {
						spawned.removeAllListeners("exit");
						spawned.removeAllListeners("error");
						reject(new Error(`Timed out after ${timeoutMs}ms waiting for worker run '${view.runId}' to exit`));
					}, timeoutMs);
					spawned.once("exit", (code, signal) => {
						clearTimeout(timer);
						resolve({ code, signal });
					});
					spawned.once("error", (error) => {
						clearTimeout(timer);
						reject(error);
					});
				});
			},
			async view(): Promise<WorkerRunView> {
				return store.getWorkerRun(view.runId);
			},
		};
	}

	/**
	 * Reattaches to a durable run from a (possibly new) owner process. PID
	 * liveness is probed here at the process seam; the store records the
	 * outcome (`reattached` when alive, `needs-reconciliation` when dead).
	 */
	async reattach(input: { actor: string; runId: string }): Promise<WorkerRunView> {
		if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
		const actor = requireNonEmpty(input.actor, "actor");
		const runId = requireNonEmpty(input.runId, "runId");
		const current = this.store.getWorkerRun(runId);
		return this.store.reattachWorkerRun({ actor, runId, alive: isPidAlive(current.pid) });
	}

	async heartbeat(runId: string, pid?: number): Promise<WorkerRunView> {
		return this.store.recordWorkerHeartbeat({
			runId: requireNonEmpty(runId, "runId"),
			...(pid !== undefined ? { pid } : {}),
		});
	}

	/**
	 * Explicit cancellation: kills the live worker (graceful SIGTERM with a
	 * SIGKILL fallback) and records `cancelled`. Deaths never cancel; only
	 * this path (or the store call it delegates to) records cancellation.
	 */
	async cancel(input: { actor: string; runId: string; reason?: string }): Promise<WorkerRunView> {
		if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
		const actor = requireNonEmpty(input.actor, "actor");
		const runId = requireNonEmpty(input.runId, "runId");
		const current = this.store.getWorkerRun(runId);
		if (current.pid !== null && isPidAlive(current.pid)) {
			try {
				process.kill(current.pid, "SIGTERM");
			} catch {
				// Already gone; the store transition below still applies.
			}
			const deadline = Date.now() + 3000;
			while (isPidAlive(current.pid) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			if (isPidAlive(current.pid)) {
				try {
					process.kill(current.pid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}
		return this.store.cancelWorkerRun({
			actor,
			runId,
			...(input.reason !== undefined ? { reason: input.reason } : {}),
		});
	}

	async reconcile(input: { actor: string; runId: string }): Promise<WorkerRunView> {
		if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
		return this.store.reconcileWorkerRun({
			actor: requireNonEmpty(input.actor, "actor"),
			runId: requireNonEmpty(input.runId, "runId"),
		});
	}

	async reconcileExpired(input: { actor: string; projectId: string }): Promise<WorkerRunView[]> {
		if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
		return this.store.reconcileExpiredWorkerLeases({
			actor: requireNonEmpty(input.actor, "actor"),
			projectId: requireNonEmpty(input.projectId, "projectId"),
		});
	}
}
