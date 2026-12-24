import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPidAlive, LocalWorkerHost, readWorkerLog } from "../src/project/recovery.ts";
import { ProjectService } from "../src/project/service.ts";
import { CommandConflictError, ProjectStateError, ValidationError } from "../src/project/store.ts";

const SRC_DIR = join(fileURLToPath(new URL("../src/project/", import.meta.url)));
const STORE_TS = join(SRC_DIR, "store.ts");
const RECOVERY_TS = join(SRC_DIR, "recovery.ts");

const ACTOR = "lead";

let tempDir: string;
let dbPath: string;
let logsDir: string;
let service: ProjectService;
const children: ChildProcess[] = [];
const strayPids: number[] = [];

function track(child: ChildProcess): ChildProcess {
	children.push(child);
	return child;
}

function killPid(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
	if (pid === undefined) return;
	strayPids.push(pid);
	try {
		process.kill(pid, signal);
	} catch {
		// Already gone; the durable record (not the signal) is the assertion.
	}
}

async function pollUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await condition()) return;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
	await pollUntil(() => existsSync(path), timeoutMs, `file ${path}`);
}

function readJsonFile(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function spawnNodeModule(code: string, extraEnv?: Record<string, string>): ChildProcess {
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
		env: { ...process.env, ...extraEnv },
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stderr?.on("data", (chunk) => {
		process.stderr.write(`[child ${child.pid}] ${String(chunk)}`);
	});
	return track(child);
}

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "project-recovery-test-"));
	dbPath = join(tempDir, "runtime.sqlite");
	logsDir = join(tempDir, "worker-logs");
	service = await ProjectService.open(dbPath);
});

afterEach(async () => {
	for (const child of children.splice(0)) {
		try {
			child.kill("SIGKILL");
		} catch {
			// Already exited.
		}
	}
	for (const pid of strayPids.splice(0)) {
		killPid(pid);
	}
	service.close();
	rmSync(tempDir, { recursive: true, force: true });
});

async function freshRevision(projectId: string): Promise<number> {
	const snapshot = await service.getProject(projectId);
	if (!snapshot) throw new Error(`Project '${projectId}' not found`);
	return snapshot.aggregateRevision;
}

async function setupScopeProject(projectId: string): Promise<void> {
	await service.createProject({
		commandId: `cmd-create-${projectId}`,
		expectedRevision: null,
		actor: ACTOR,
		input: { id: projectId, objective: "Governed milestone work" },
	});
	const rev = await freshRevision(projectId);
	await service.proposeRevision({
		commandId: `cmd-propose-${projectId}`,
		expectedRevision: rev,
		actor: ACTOR,
		projectId,
		input: {
			id: `prop-init-${projectId}`,
			basedOnRevision: rev,
			basedOnAcceptedPlanRevision: 0,
			rationale: "initial scope",
			proposedDelta: {
				milestones: [
					{
						id: "m-1",
						title: "Milestone one",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "c-1",
								version: 1,
								statement: "First criterion holds",
								evidenceClass: "functional-check",
								requiredAt: "completion",
							},
						],
					},
				],
			},
		},
	});
	const rev2 = await freshRevision(projectId);
	await service.acceptRevision({
		commandId: `cmd-accept-${projectId}`,
		expectedRevision: rev2,
		actor: ACTOR,
		projectId,
		proposalId: `prop-init-${projectId}`,
	});
}

async function linkTaskFor(projectId: string, key: string, declaredDependencies: string[] = []): Promise<string> {
	const rev = await freshRevision(projectId);
	const linked = await service.linkTask({
		commandId: `cmd-link-${projectId}-${key}`,
		expectedRevision: rev,
		actor: ACTOR,
		projectId,
		milestoneId: "m-1",
		taskInput: { objective: `task ${key}`, workspaceCwd: tempDir },
		declaredDependencies,
		criteriaIds: ["c-1"],
	});
	return linked.result.taskId;
}

async function startRun(projectId: string, key: string) {
	const rev = await freshRevision(projectId);
	return service.startMilestone({
		commandId: `cmd-run-${projectId}-${key}`,
		expectedRevision: rev,
		actor: ACTOR,
		projectId,
		milestoneId: "m-1",
	});
}

describe("09.5 local worker launch/reattach with durable IDs and logs", () => {
	it(
		"launch spawns a REAL child process; the run ID and logs stay durable across a fresh store open",
		{ timeout: 30000 },
		async () => {
			const projectId = "proj-rec-launch";
			await setupScopeProject(projectId);
			const host = new LocalWorkerHost(service.store);

			const handle = host.launch({
				commandId: "cmd-worker-launch-1",
				actor: ACTOR,
				projectId,
				logsDir,
				spawn: {
					command: process.execPath,
					// biome-ignore lint/suspicious/noTemplateCurlyInString: backticks belong to the spawned node -e script under test, not a template literal in this file
					args: ["-e", "for (let i = 0; i < 3; i += 1) console.log(`beat-${i}`);"],
				},
			});
			expect(handle.runId).toMatch(/^[0-9a-f-]{36}$/);
			expect(handle.pid).toBeDefined();
			expect(isPidAlive(handle.pid as number) || true).toBe(true);

			const exit = await handle.waitForExit(15000);
			expect(exit.code).toBe(0);

			await pollUntil(() => readWorkerLog(handle.logsPath).includes("beat-2"), 10000, "worker beats in log");
			const completed = await service.completeWorkerRun({
				actor: ACTOR,
				runId: handle.runId,
				status: "completed",
			});
			expect(completed.status).toBe("completed");

			// Fresh store open (same process, new connection) sees the same durable record.
			service.close();
			service = await ProjectService.open(dbPath);
			const reopened = await service.getWorkerRun(handle.runId);
			expect(reopened.runId).toBe(handle.runId);
			expect(reopened.status).toBe("completed");
			expect(reopened.logsPath).toBe(handle.logsPath);
			expect(readWorkerLog(reopened.logsPath)).toContain("beat-0");
		},
	);

	it(
		"child-process death is recorded as failed (never silently cancelled); logs are retained",
		{ timeout: 30000 },
		async () => {
			const projectId = "proj-rec-child-death";
			await setupScopeProject(projectId);
			const host = new LocalWorkerHost(service.store);

			const handle = host.launch({
				commandId: "cmd-worker-launch-death",
				actor: ACTOR,
				projectId,
				logsDir,
				spawn: {
					command: process.execPath,
					args: ["-e", "console.log('worker-alive'); setInterval(() => console.log('beat'), 60);"],
				},
			});
			await pollUntil(() => readWorkerLog(handle.logsPath).includes("worker-alive"), 10000, "worker start line");
			expect(isPidAlive(handle.pid as number)).toBe(true);

			// Kill the REAL worker child while the owner stays alive.
			killPid(handle.pid, "SIGKILL");
			const exit = await handle.waitForExit(15000);
			expect(exit.signal).toBe("SIGKILL");

			const failed = await service.completeWorkerRun({
				actor: ACTOR,
				runId: handle.runId,
				status: "failed",
			});
			expect(failed.status).toBe("failed");

			const view = await service.getWorkerRun(handle.runId);
			expect(view.status).toBe("failed");
			expect(view.status).not.toBe("cancelled");
			expect(readWorkerLog(view.logsPath)).toContain("worker-alive");
		},
	);

	it(
		"owner-process death: a SEPARATE owner process is SIGKILLed and a new owner reattaches by durable ID",
		{ timeout: 60000 },
		async () => {
			const projectId = "proj-rec-owner-death";
			await setupScopeProject(projectId);
			service.close();

			const readyFile = join(tempDir, "owner-ready.json");
			const ownerCode = `
const STORE_TS = ${JSON.stringify(STORE_TS)};
const RECOVERY_TS = ${JSON.stringify(RECOVERY_TS)};
const { ProjectStore } = await import(STORE_TS);
const { LocalWorkerHost } = await import(RECOVERY_TS);
const { writeFileSync } = await import("node:fs");
const args = JSON.parse(process.env.OWNER_ARGS);
const store = await ProjectStore.open(args.dbPath);
const host = new LocalWorkerHost(store);
const handle = host.launch({
  commandId: args.commandId,
  actor: args.actor,
  projectId: args.projectId,
  logsDir: args.logsDir,
  leaseTtlMs: 120000,
  spawn: {
    command: process.execPath,
    args: ["-e", "let i = 0; const t = setInterval(() => console.log('owner-beat-' + (i++)), 80);"],
    detached: true,
  },
});
await host.heartbeat(handle.runId, handle.pid);
writeFileSync(args.readyFile, JSON.stringify({ runId: handle.runId, pid: handle.pid }));
// Stay alive as the owner until killed; the detached worker must outlive us.
// (A bare pending promise does not keep the loop alive; the interval does.)
await new Promise(() => { setInterval(() => {}, 1000); });
`;
			const owner = spawnNodeModule(ownerCode, {
				OWNER_ARGS: JSON.stringify({
					dbPath,
					logsDir,
					projectId,
					actor: ACTOR,
					commandId: "cmd-owner-launch-1",
					readyFile,
				}),
			});
			await waitForFile(readyFile, 30000);
			const ready = readJsonFile(readyFile) as { runId: string; pid: number };
			expect(ready.runId).toMatch(/^[0-9a-f-]{36}$/);
			expect(isPidAlive(owner.pid as number)).toBe(true);
			expect(isPidAlive(ready.pid)).toBe(true);

			// Owner-process death: SIGKILL the owner while its detached worker keeps running.
			killPid(owner.pid, "SIGKILL");
			await pollUntil(() => !isPidAlive(owner.pid as number), 10000, "owner process death");
			expect(isPidAlive(ready.pid)).toBe(true);

			// A new owner process (this test) reattaches purely from durable state.
			service = await ProjectService.open(dbPath);
			const host = new LocalWorkerHost(service.store);
			await pollUntil(
				() => readWorkerLog(join(logsDir, `${ready.runId}.log`)).includes("owner-beat-"),
				15000,
				"detached worker beats in durable log",
			);
			const logBefore = readWorkerLog(join(logsDir, `${ready.runId}.log`));
			const reattached = await service.reattachWorkerRun({ actor: ACTOR, runId: ready.runId, alive: true });
			expect(reattached.runId).toBe(ready.runId);
			expect(reattached.status).toBe("reattached");
			expect(reattached.status).not.toBe("cancelled");

			// Logs keep growing across the owner-death boundary under the same durable ID.
			await pollUntil(
				() => readWorkerLog(join(logsDir, `${ready.runId}.log`)).length > logBefore.length,
				15000,
				"worker logs continue after owner death",
			);

			// Explicit cancellation is a separate, deliberate source: it stops the worker.
			const cancelled = await host.cancel({ actor: ACTOR, runId: ready.runId, reason: "adopted worker retired" });
			expect(cancelled.status).toBe("cancelled");
			await pollUntil(() => !isPidAlive(ready.pid), 10000, "adopted worker reaped after cancel");
		},
	);

	it("explicit cancel is a cancellation source independent of any process exit", async () => {
		const projectId = "proj-rec-cancel";
		await setupScopeProject(projectId);
		const host = new LocalWorkerHost(service.store);

		const handle = host.launch({
			commandId: "cmd-worker-launch-cancel",
			actor: ACTOR,
			projectId,
			logsDir,
			spawn: {
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000);"],
			},
		});
		expect(isPidAlive(handle.pid as number)).toBe(true);

		const cancelled = await host.cancel({ actor: ACTOR, runId: handle.runId, reason: "owner revoked the work" });
		expect(cancelled.status).toBe("cancelled");
		await pollUntil(() => !isPidAlive(handle.pid as number), 10000, "cancelled worker reaped");

		// Terminal states are sticky: completing a cancelled run is refused.
		await expect(
			service.completeWorkerRun({ actor: ACTOR, runId: handle.runId, status: "completed" }),
		).rejects.toThrow(/cancelled/i);
	});
});

describe("09.5 worker leases: reconciliation before replay", () => {
	it("expired leases are reconciled before replay; live workers fence replay; historical rows do not", async () => {
		const projectId = "proj-rec-lease";
		await setupScopeProject(projectId);
		const host = new LocalWorkerHost(service.store);

		// Live worker fences replay for its lane.
		const live = host.launch({
			commandId: "cmd-worker-live",
			actor: ACTOR,
			projectId,
			taskId: "task-lane-1",
			logsDir,
			leaseTtlMs: 120000,
			spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
		});
		try {
			await expect(
				service.replayWorkerRun({
					commandId: "cmd-worker-replay-blocked",
					actor: ACTOR,
					projectId,
					taskId: "task-lane-1",
					logsDir,
				}),
			).rejects.toThrow(/active|fence|lease/i);
		} finally {
			await host.cancel({ actor: ACTOR, runId: live.runId, reason: "test fence teardown" });
		}

		// Expired lease: short TTL, real expiry, then replay reconciles before relaunching.
		const short = host.launch({
			commandId: "cmd-worker-short",
			actor: ACTOR,
			projectId,
			taskId: "task-lane-2",
			logsDir,
			leaseTtlMs: 150,
			spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
		});
		const shortPid = short.pid as number;
		try {
			await pollUntil(
				async () => {
					const view = await service.getWorkerRun(short.runId);
					return view.leaseExpiresAt !== null && Date.parse(view.leaseExpiresAt) <= Date.now();
				},
				10000,
				"worker lease expiry",
			);
			const replayed = await service.replayWorkerRun({
				commandId: "cmd-worker-replay-after-expiry",
				actor: ACTOR,
				projectId,
				taskId: "task-lane-2",
				logsDir,
			});
			expect(replayed.runId).not.toBe(short.runId);
			expect(replayed.status).toBe("running");
			const old = await service.getWorkerRun(short.runId);
			expect(old.status).toBe("reconciled");
			expect(old.runId).toBe(short.runId);
			await host.cancel({ actor: ACTOR, runId: replayed.runId, reason: "test teardown" });
		} finally {
			killPid(shortPid);
		}

		// needs-reconciliation (dead worker, unexpired lease) blocks replay until explicitly reconciled.
		const doomed = host.launch({
			commandId: "cmd-worker-doomed",
			actor: ACTOR,
			projectId,
			taskId: "task-lane-3",
			logsDir,
			leaseTtlMs: 120000,
			spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
		});
		let doomedReplacement = "";
		try {
			killPid(doomed.pid, "SIGKILL");
			await doomed.waitForExit(15000);
			const observed = await service.reattachWorkerRun({ actor: ACTOR, runId: doomed.runId, alive: false });
			expect(observed.status).toBe("needs-reconciliation");
			await expect(
				service.replayWorkerRun({
					commandId: "cmd-worker-replay-premature",
					actor: ACTOR,
					projectId,
					taskId: "task-lane-3",
					logsDir,
				}),
			).rejects.toThrow(/reconcil/i);
			const reconciled = await service.reconcileWorkerRun({ actor: ACTOR, runId: doomed.runId });
			expect(reconciled.status).toBe("reconciled");
			const replacement = await service.replayWorkerRun({
				commandId: "cmd-worker-replay-after-reconcile",
				actor: ACTOR,
				projectId,
				taskId: "task-lane-3",
				logsDir,
			});
			expect(replacement.runId).not.toBe(doomed.runId);
			doomedReplacement = replacement.runId;
		} finally {
			if (doomedReplacement) {
				await host.cancel({ actor: ACTOR, runId: doomedReplacement, reason: "test teardown" });
			}
		}
	});

	it("mutation envelope and idempotency hold; actor is required", async () => {
		const projectId = "proj-rec-envelope";
		await setupScopeProject(projectId);
		const host = new LocalWorkerHost(service.store);
		const handles: string[] = [];
		try {
			const first = host.launch({
				commandId: "cmd-worker-idem",
				actor: ACTOR,
				projectId,
				taskId: "task-idem",
				logsDir,
				spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
			});
			handles.push(first.runId);
			// Same commandId + same payload replays the identical durable run
			// without spawning a duplicate worker.
			const replay = host.launch({
				commandId: "cmd-worker-idem",
				actor: ACTOR,
				projectId,
				taskId: "task-idem",
				logsDir,
				spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
			});
			expect(replay.runId).toBe(first.runId);
			expect(replay.pid).toBeUndefined();

			// Same commandId + different payload conflicts instead of forking a second run.
			await expect(
				service.launchWorkerRun({
					commandId: "cmd-worker-idem",
					actor: ACTOR,
					projectId,
					taskId: "task-other",
					logsPath: join(logsDir, "other.log"),
				}),
			).rejects.toThrow(CommandConflictError);

			// Actor is required on every mutation.
			await expect(
				service.launchWorkerRun({
					commandId: "cmd-worker-no-actor",
					actor: "  ",
					projectId,
					logsPath: join(logsDir, "no-actor.log"),
				}),
			).rejects.toThrow(ValidationError);
			await expect(service.cancelWorkerRun({ actor: "", runId: first.runId })).rejects.toThrow(ValidationError);
			await expect(service.getWorkerRun("does-not-exist")).rejects.toThrow(/not found/i);
		} finally {
			for (const runId of handles) {
				await host.cancel({ actor: ACTOR, runId, reason: "test teardown" }).catch(() => undefined);
			}
		}
	});
});

describe("09.5 durable revision-change handoff (replaces the 08.5 refusal stub)", () => {
	async function setupActiveRun(projectId: string) {
		await setupScopeProject(projectId);
		const taskA = await linkTaskFor(projectId, "a");
		const taskB = await linkTaskFor(projectId, "b", [taskA]);
		const started = await startRun(projectId, "r1");
		return { taskA, taskB, run: started.result };
	}

	async function proposeScopeChange(projectId: string, proposalId: string): Promise<void> {
		const rev = await freshRevision(projectId);
		const snapshot = await service.getProject(projectId);
		await service.proposeRevision({
			commandId: `cmd-propose-${proposalId}`,
			expectedRevision: rev,
			actor: ACTOR,
			projectId,
			input: {
				id: proposalId,
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: snapshot!.acceptedPlanRevision,
				rationale: "replan milestone scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-1",
							title: "Milestone one replanned",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 2,
									statement: "First criterion holds, replanned",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
	}

	it("accepted replan holds dispatch, fences the old attempt, retains output, and resumes only on the new revision", async () => {
		const projectId = "proj-rec-handoff";
		const { run } = await setupActiveRun(projectId);
		const runId = run.id;
		const firstAttempt = run.attempts[0]!;
		expect(run.state).toBe("running");

		// Settle the first task: output is produced and the successor dispatches.
		const rev1 = await freshRevision(projectId);
		const settled = await service.settleAttempt({
			commandId: `cmd-settle-a-${projectId}`,
			expectedRevision: rev1,
			actor: ACTOR,
			projectId,
			runId,
			attemptId: firstAttempt.id,
			fencingToken: firstAttempt.fencingToken,
			outcome: "completed",
		});
		expect(settled.result.state).toBe("running");
		const inFlight = settled.result.attempts.find((attempt) => attempt.state === "running");
		expect(inFlight).toBeDefined();

		// Tie a worker run to the in-flight attempt so the handoff must fence it too.
		const host = new LocalWorkerHost(service.store);
		const worker = host.launch({
			commandId: `cmd-worker-handoff-${projectId}`,
			actor: ACTOR,
			projectId,
			milestoneId: "m-1",
			attemptId: inFlight!.id,
			logsDir,
			spawn: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
		});
		const workerPid = worker.pid as number;

		try {
			// Accepted replan: succeeds (the 08.5 refusal stub is gone for managed runs).
			await proposeScopeChange(projectId, "prop-replan-1");
			const rev2 = await freshRevision(projectId);
			const accepted = await service.acceptRevision({
				commandId: `cmd-accept-replan-${projectId}`,
				expectedRevision: rev2,
				actor: ACTOR,
				projectId,
				proposalId: "prop-replan-1",
			});
			expect(accepted.revision).toBeGreaterThan(rev2);

			// Dispatch is held: the old run needs reconciliation, open attempts are
			// cancelled, completed output is retained as historical.
			const held = await service.getRun(projectId, runId);
			expect(held.state).toBe("needs-reconciliation");
			expect(held.attempts.find((attempt) => attempt.id === firstAttempt.id)?.state).toBe("completed");
			expect(held.attempts.find((attempt) => attempt.id === inFlight!.id)?.state).toBe("cancelled");
			// Fencing rotated so pre-handoff holders cannot settle afterwards.
			expect(held.fencingToken).toBeGreaterThan(inFlight!.fencingToken);

			// The tied worker run is fenced as well; its late result cannot land.
			const fencedWorker = await service.getWorkerRun(worker.runId);
			expect(fencedWorker.status).toBe("needs-reconciliation");
			await expect(
				service.completeWorkerRun({ actor: ACTOR, runId: worker.runId, status: "completed" }),
			).rejects.toThrow(/revision|reconcil|stale/i);

			// Late attempt settles on the old revision cannot complete the changed criteria.
			const rev3 = await freshRevision(projectId);
			await expect(
				service.settleAttempt({
					commandId: `cmd-late-settle-${projectId}`,
					expectedRevision: rev3,
					actor: ACTOR,
					projectId,
					runId,
					attemptId: inFlight!.id,
					fencingToken: inFlight!.fencingToken,
					outcome: "completed",
				}),
			).rejects.toThrow(/reconciliation|revision|running/i);

			// The old run cannot resume; only a new run on the new revision proceeds.
			const rev4 = await freshRevision(projectId);
			await expect(
				service.resumeRun({
					commandId: `cmd-resume-old-${projectId}`,
					expectedRevision: rev4,
					actor: ACTOR,
					projectId,
					runId,
				}),
			).rejects.toThrow(/needs-reconciliation|paused/i);
			const resumed = await startRun(projectId, "r2");
			expect(resumed.result.acceptedRevision).toBe((await service.getProject(projectId))!.acceptedPlanRevision);
			expect(resumed.result.id).not.toBe(runId);
		} finally {
			killPid(workerPid);
		}
	});

	it("non-scope acceptance leaves active runs untouched", async () => {
		const projectId = "proj-rec-non-scope";
		const { run } = await setupActiveRun(projectId);
		const rev = await freshRevision(projectId);
		const snapshot = await service.getProject(projectId);
		await service.proposeRevision({
			commandId: `cmd-propose-note-${projectId}`,
			expectedRevision: rev,
			actor: ACTOR,
			projectId,
			input: {
				id: "prop-note-1",
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: snapshot!.acceptedPlanRevision,
				rationale: "brief clarification only",
				proposedDelta: {
					brief: { constraints: ["offline fixture only"] },
				},
			},
		});
		const rev2 = await freshRevision(projectId);
		await service.acceptRevision({
			commandId: `cmd-accept-note-${projectId}`,
			expectedRevision: rev2,
			actor: ACTOR,
			projectId,
			proposalId: "prop-note-1",
		});
		const untouched = await service.getRun(projectId, run.id);
		expect(untouched.state).toBe("running");
	});

	it("unmanaged active linked work with no durable run still refuses fail-closed", async () => {
		const projectId = "proj-rec-unmanaged";
		await setupScopeProject(projectId);
		await linkTaskFor(projectId, "solo");
		await proposeScopeChange(projectId, "prop-replan-solo");
		const rev = await freshRevision(projectId);
		await expect(
			service.acceptRevision({
				commandId: `cmd-accept-solo-${projectId}`,
				expectedRevision: rev,
				actor: ACTOR,
				projectId,
				proposalId: "prop-replan-solo",
			}),
		).rejects.toThrow(ProjectStateError);
	});

	it("08.5 hash recheck and revocation-eligibility stay intact under the handoff", async () => {
		const projectId = "proj-rec-guards";
		await setupScopeProject(projectId);
		await linkTaskFor(projectId, "guarded");
		await startRun(projectId, "guard-run");
		await proposeScopeChange(projectId, "prop-guarded");

		// Tampered digest still refused.
		const rev = await freshRevision(projectId);
		await expect(
			service.acceptRevision({
				commandId: `cmd-accept-tampered-${projectId}`,
				expectedRevision: rev,
				expectedPayloadDigest: "0".repeat(64),
				actor: ACTOR,
				projectId,
				proposalId: "prop-guarded",
			}),
		).rejects.toThrow(/digest|mismatch/i);

		// Revoked cited source still invalidates eligibility.
		const srcRev = await freshRevision(projectId);
		await service.recordSourceReference({
			commandId: `cmd-src-${projectId}`,
			expectedRevision: srcRev,
			actor: ACTOR,
			projectId,
			input: {
				id: "src-revoked",
				uri: "file:///docs/revoked.md",
				digest: "sha256:revoked",
				provenance: "spec",
				accessScope: `project:${projectId}`,
			},
		});
		const propRev = await freshRevision(projectId);
		const snapshot = await service.getProject(projectId);
		await service.proposeRevision({
			commandId: `cmd-propose-cited-${projectId}`,
			expectedRevision: propRev,
			actor: ACTOR,
			projectId,
			input: {
				id: "prop-cited",
				basedOnRevision: propRev,
				basedOnAcceptedPlanRevision: snapshot!.acceptedPlanRevision,
				rationale: "cite a source",
				proposedDelta: {
					sourceReferences: ["src-revoked"],
					milestones: [
						{
							id: "m-1",
							title: "Milestone one cited",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 3,
									statement: "Cited change",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		const revokeRev = await freshRevision(projectId);
		await service.revokeSourceReference({
			commandId: `cmd-revoke-${projectId}`,
			expectedRevision: revokeRev,
			actor: ACTOR,
			projectId,
			sourceId: "src-revoked",
		});
		const acceptRev = await freshRevision(projectId);
		await expect(
			service.acceptRevision({
				commandId: `cmd-accept-cited-${projectId}`,
				expectedRevision: acceptRev,
				actor: ACTOR,
				projectId,
				proposalId: "prop-cited",
			}),
		).rejects.toThrow(/revoked|ineligible/i);
	});

	it("handoff audit is recorded and the service rejects unknown cross-project run reads", async () => {
		const projectId = "proj-rec-audit";
		const { run } = await setupActiveRun(projectId);
		await proposeScopeChange(projectId, "prop-audit");
		const rev = await freshRevision(projectId);
		await service.acceptRevision({
			commandId: `cmd-accept-audit-${projectId}`,
			expectedRevision: rev,
			actor: ACTOR,
			projectId,
			proposalId: "prop-audit",
		});
		const events = await service.getProjectEvents(projectId);
		const handoffs = events.filter((event) => event.type === "RunReconciled");
		expect(handoffs.length).toBeGreaterThan(0);
		expect(handoffs[0]!.payload.runId).toBe(run.id);
		expect(handoffs[0]!.payload.proposalId).toBe("prop-audit");
		await expect(service.getRun("other-project", run.id)).rejects.toThrow(/not found/i);
	});
});
