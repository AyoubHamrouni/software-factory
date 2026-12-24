import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CapabilityGrant } from "../src/capability-policy.ts";
import { ProjectService, RevisionConflictError } from "../src/project/index.ts";
import {
	attachProjectExecutor,
	type ProjectTaskExecutionResult,
	type ProjectTaskExecutor,
	type ProjectTaskExecutorRequest,
} from "../src/project/runner.ts";
import { TaskStore } from "../src/task-store.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-runner-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "tasks.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createGrant(taskId: string): CapabilityGrant {
	return {
		taskId,
		capabilities: new Set(["filesystem.read", "process.execute"]),
		issuedBy: "external-authority",
	};
}

function createRecordingExecutor(
	result?: Partial<ProjectTaskExecutionResult>,
): ProjectTaskExecutor & { requests: ProjectTaskExecutorRequest[] } {
	const seen: ProjectTaskExecutorRequest[] = [];
	return {
		kind: "test-recording",
		requests: seen,
		async execute(request: ProjectTaskExecutorRequest): Promise<ProjectTaskExecutionResult> {
			seen.push(request);
			return {
				taskId: request.taskId,
				runId: request.runId,
				outcome: "completed",
				...result,
			};
		},
	};
}

describe("attachProjectExecutor", () => {
	it("attaches to the native task ID and propagates the live grant to the executor", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			const task = store.createTask({ objective: "Build milestone", workspaceCwd: "/workspace" });
			const grant = createGrant(task.id);
			store.recordGrant(task.id, grant);
			const executor = createRecordingExecutor();

			const attached = attachProjectExecutor({ taskStore: store, taskId: task.id, executor });
			expect(attached.taskId).toBe(task.id);
			expect(attached.executor).toBe(executor);

			const result = await attached.execute({ runId: "run-1" });
			expect(result).toMatchObject({ taskId: task.id, runId: "run-1", outcome: "completed" });
			expect(executor.requests).toHaveLength(1);
			expect(executor.requests[0].taskId).toBe(task.id);
			expect(executor.requests[0].runId).toBe("run-1");
			expect(executor.requests[0].grant).toBe(grant);
		} finally {
			store.close();
		}
	});

	it("refuses to attach to an unknown task ID", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			expect(() =>
				attachProjectExecutor({ taskStore: store, taskId: "no-such-task", executor: createRecordingExecutor() }),
			).toThrow(/unknown engineering task 'no-such-task'/);
		} finally {
			store.close();
		}
	});

	it("propagates task cancellation without invoking the executor", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			const task = store.createTask({ objective: "Build milestone", workspaceCwd: "/workspace" });
			store.recordGrant(task.id, createGrant(task.id));
			const executor = createRecordingExecutor();
			const attached = attachProjectExecutor({ taskStore: store, taskId: task.id, executor });

			store.cancelTask(task.id, "owner stopped the milestone");

			await expect(attached.execute({ runId: "run-1" })).rejects.toThrow(/cancelled/);
			expect(executor.requests).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	it("propagates a run-scoped cancellation decision without invoking the executor", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			const task = store.createTask({ objective: "Build milestone", workspaceCwd: "/workspace" });
			store.recordGrant(task.id, createGrant(task.id));
			store.recordRunDecision(task.id, {
				id: "decision-cancel-run-9",
				runId: "run-9",
				kind: "cancellation",
				decision: "cancelled",
				reason: "superseded by replan",
				source: { actor: "owner" },
			});
			const executor = createRecordingExecutor();
			const attached = attachProjectExecutor({ taskStore: store, taskId: task.id, executor });

			await expect(attached.execute({ runId: "run-9" })).rejects.toThrow(/cancelled/);
			expect(executor.requests).toHaveLength(0);

			// An unrelated run on the same active task still executes.
			const result = await attached.execute({ runId: "run-10" });
			expect(result.outcome).toBe("completed");
			expect(executor.requests).toHaveLength(1);
		} finally {
			store.close();
		}
	});

	it("refuses to execute when the caller signal is already aborted", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			const task = store.createTask({ objective: "Build milestone", workspaceCwd: "/workspace" });
			const executor = createRecordingExecutor();
			const attached = attachProjectExecutor({ taskStore: store, taskId: task.id, executor });

			const controller = new AbortController();
			controller.abort();
			await expect(attached.execute({ runId: "run-1", signal: controller.signal })).rejects.toThrow(/cancelled/);
			expect(executor.requests).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	it("rejects executor results that do not match the attached task and run", async () => {
		const store = await TaskStore.open(createDatabasePath());
		try {
			const task = store.createTask({ objective: "Build milestone", workspaceCwd: "/workspace" });
			const executor = createRecordingExecutor({ taskId: "fabricated-task" });
			const attached = attachProjectExecutor({ taskStore: store, taskId: task.id, executor });

			await expect(attached.execute({ runId: "run-1" })).rejects.toThrow(/does not match/);
		} finally {
			store.close();
		}
	});

	it("keeps the runtime dependency arrow CLI-ward: runner imports no outer CLI modules", () => {
		const source = readFileSync(join(__dirname, "..", "src", "project", "runner.ts"), "utf8");
		expect(source).not.toContain("apps/cli");
		expect(source).not.toContain("@engineering-runtime/cli");
	});
});

function openServiceDatabase(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-serial-run-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "runtime.sqlite");
}

interface MilestoneFixture {
	id: string;
	dependencies?: string[];
}

async function setupAcceptedProject(
	service: ProjectService,
	projectId: string,
	milestones: MilestoneFixture[],
): Promise<void> {
	await service.createProject({
		commandId: `cmd-create-${projectId}`,
		expectedRevision: null,
		actor: "owner",
		input: { id: projectId, objective: `Objective for ${projectId}` },
	});
	await service.proposeRevision({
		commandId: `cmd-propose-${projectId}`,
		expectedRevision: 1,
		actor: "owner",
		projectId,
		input: {
			id: `prop-${projectId}`,
			basedOnRevision: 1,
			basedOnAcceptedPlanRevision: 0,
			rationale: "initial scope",
			proposedDelta: {
				milestones: milestones.map((m) => ({
					id: m.id,
					title: `Milestone ${m.id}`,
					acceptedScopeRevision: 0,
					lifecycle: "draft" as const,
					dependencies: m.dependencies ?? [],
					criteria: [],
				})),
			},
		},
	});
	await service.acceptRevision({
		commandId: `cmd-accept-${projectId}`,
		expectedRevision: 2,
		actor: "owner",
		projectId,
		proposalId: `prop-${projectId}`,
	});
}

async function linkMilestoneTask(
	service: ProjectService,
	projectId: string,
	expectedRevision: number,
	tag: string,
	milestoneId: string,
	declaredDependencies: string[],
): Promise<string> {
	const linked = await service.linkTask({
		commandId: `cmd-link-${tag}`,
		expectedRevision,
		actor: "owner",
		projectId,
		milestoneId,
		taskInput: { objective: `task ${tag}`, workspaceCwd: "/workspace" },
		declaredDependencies,
	});
	return linked.result.taskId;
}

async function currentRevision(service: ProjectService, projectId: string): Promise<number> {
	const project = await service.getProject(projectId);
	if (!project) throw new Error(`fixture project '${projectId}' missing`);
	return project.aggregateRevision;
}

describe("startMilestone serial dispatch", () => {
	it("persists attempt dispatch before any driver work with revision, lease, and candidate base", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-1", [{ id: "m-1" }]);
			const taskId = await linkMilestoneTask(service, "proj-run-1", 3, "run-1-a", "m-1", []);
			const rev = await currentRevision(service, "proj-run-1");

			const started = await (service as any).startMilestone({
				commandId: "cmd-run-1",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-1",
				milestoneId: "m-1",
				input: { candidateBase: "sha256:base", reservationIds: ["res-1"] },
			});

			const run = started.result;
			expect(run.milestoneId).toBe("m-1");
			expect(run.state).toBe("running");
			expect(run.acceptedRevision).toBe(1);
			expect(run.leaseOwner).toBe("owner");
			expect(run.fencingToken).toBe(1);
			expect(run.candidateBase).toBe("sha256:base");
			expect(run.reservationIds).toEqual(["res-1"]);
			expect(run.attemptIds).toHaveLength(1);

			// Dispatch is durable before any settle/driver call: reopen the view.
			const reloaded = await (service as any).getRun("proj-run-1", run.id);
			expect(reloaded.attemptIds).toHaveLength(1);
			expect(reloaded.attempts[0].taskId).toBe(taskId);
			expect(reloaded.attempts[0].fencingToken).toBe(1);
		} finally {
			service.close();
		}
	});

	it("refuses empty work with no linked tasks", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-empty", [{ id: "m-1" }]);
			const rev = await currentRevision(service, "proj-run-empty");
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-empty",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-empty",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toThrow(/empty|no .*task/i);
		} finally {
			service.close();
		}
	});

	it("refuses cyclic task dependencies", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-cycle", [{ id: "m-1" }]);
			// Pre-create native tasks so each link can declare the other as a
			// dependency, closing a real A <-> B cycle through the service.
			const nativeA = service.store.taskStore.createTask({ objective: "cycle a", workspaceCwd: "/workspace" });
			const nativeB = service.store.taskStore.createTask({ objective: "cycle b", workspaceCwd: "/workspace" });
			await service.linkTask({
				commandId: "cmd-link-cyc-a",
				expectedRevision: 3,
				actor: "owner",
				projectId: "proj-run-cycle",
				milestoneId: "m-1",
				taskId: nativeA.id,
				declaredDependencies: [nativeB.id],
			});
			await service.linkTask({
				commandId: "cmd-link-cyc-b",
				expectedRevision: 4,
				actor: "owner",
				projectId: "proj-run-cycle",
				milestoneId: "m-1",
				taskId: nativeB.id,
				declaredDependencies: [nativeA.id],
			});
			const rev = await currentRevision(service, "proj-run-cycle");
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-cycle",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-cycle",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toThrow(/cyclic|cycle/i);
		} finally {
			service.close();
		}
	});

	it("dispatches only tasks with satisfied dependencies in serial order", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-serial", [{ id: "m-1" }]);
			const taskA = await linkMilestoneTask(service, "proj-run-serial", 3, "ser-a", "m-1", []);
			const taskB = await linkMilestoneTask(service, "proj-run-serial", 4, "ser-b", "m-1", [taskA]);
			let rev = await currentRevision(service, "proj-run-serial");

			const started = await (service as any).startMilestone({
				commandId: "cmd-run-serial",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-serial",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;
			expect(run.attempts.map((a: any) => a.taskId)).toEqual([taskA]);

			// Dependent B is not dispatched until A completes.
			let view = await (service as any).getRun("proj-run-serial", run.id);
			expect(view.attempts.map((a: any) => a.taskId)).toEqual([taskA]);

			rev = await currentRevision(service, "proj-run-serial");
			await (service as any).settleAttempt({
				commandId: "cmd-settle-a",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-serial",
				runId: run.id,
				attemptId: run.attemptIds[0],
				fencingToken: 1,
				outcome: "completed",
			});

			view = await (service as any).getRun("proj-run-serial", run.id);
			expect(view.attempts.map((a: any) => a.taskId)).toEqual([taskA, taskB]);
			expect(view.state).toBe("running");
		} finally {
			service.close();
		}
	});

	it("requires the mutation envelope with actor and fresh revision", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-env", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-env", 3, "env-a", "m-1", []);
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-env",
					expectedRevision: 3,
					actor: "  ",
					projectId: "proj-run-env",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toThrow(/actor/i);
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-env-2",
					expectedRevision: 1,
					actor: "owner",
					projectId: "proj-run-env",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toBeInstanceOf(RevisionConflictError);
		} finally {
			service.close();
		}
	});

	it("refuses a second driver while the single-run lease is held", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-lease", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-lease", 3, "lease-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-lease");
			await (service as any).startMilestone({
				commandId: "cmd-run-lease-1",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-lease",
				milestoneId: "m-1",
				input: {},
			});
			rev = await currentRevision(service, "proj-run-lease");
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-lease-2",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-lease",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toThrow(/lease|already running/i);
		} finally {
			service.close();
		}
	});

	it("rejects concurrent drivers with a CAS conflict", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-cas", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-cas", 3, "cas-a", "m-1", []);
			const rev = await currentRevision(service, "proj-run-cas");
			await (service as any).startMilestone({
				commandId: "cmd-run-cas-1",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-cas",
				milestoneId: "m-1",
				input: {},
			});
			// Stale revision from before the first driver committed.
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-cas-2",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-cas",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toBeInstanceOf(RevisionConflictError);
		} finally {
			service.close();
		}
	});

	it("retries startMilestone idempotently on the same commandId", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-idem", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-idem", 3, "idem-a", "m-1", []);
			const rev = await currentRevision(service, "proj-run-idem");
			const first = await (service as any).startMilestone({
				commandId: "cmd-run-idem",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-idem",
				milestoneId: "m-1",
				input: {},
			});
			const second = await (service as any).startMilestone({
				commandId: "cmd-run-idem",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-idem",
				milestoneId: "m-1",
				input: {},
			});
			expect(second.result.id).toBe(first.result.id);
			const view = await (service as any).getRun("proj-run-idem", first.result.id);
			expect(view.attemptIds).toHaveLength(1);
		} finally {
			service.close();
		}
	});
});

describe("serial run fencing and settle", () => {
	it("rejects a stale lease holder settling after a fencing rotation", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-fence", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-fence", 3, "fence-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-fence");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-fence",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-fence",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-fence");
			await (service as any).pauseRun({
				commandId: "cmd-fence-pause",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-fence",
				runId: run.id,
			});
			rev = await currentRevision(service, "proj-run-fence");
			const resumed = await (service as any).resumeRun({
				commandId: "cmd-fence-resume",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-fence",
				runId: run.id,
			});
			expect(resumed.result.fencingToken).toBe(2);

			rev = await currentRevision(service, "proj-run-fence");
			await expect(
				(service as any).settleAttempt({
					commandId: "cmd-fence-stale",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-fence",
					runId: run.id,
					attemptId: run.attemptIds[0],
					fencingToken: 1,
					outcome: "completed",
				}),
			).rejects.toThrow(/fenc|stale|lease/i);
		} finally {
			service.close();
		}
	});

	it("rejects settling a superseded attempt after a retry dispatch", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-sup", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-sup", 3, "sup-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-sup");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-sup",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-sup",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-sup");
			await (service as any).settleAttempt({
				commandId: "cmd-sup-fail",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-sup",
				runId: run.id,
				attemptId: run.attemptIds[0],
				fencingToken: 1,
				outcome: "failed",
				reason: "flaky check",
			});

			const view = await (service as any).getRun("proj-run-sup", run.id);
			expect(view.attemptIds).toHaveLength(2);

			rev = await currentRevision(service, "proj-run-sup");
			await expect(
				(service as any).settleAttempt({
					commandId: "cmd-sup-stale",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-sup",
					runId: run.id,
					attemptId: run.attemptIds[0],
					fencingToken: 1,
					outcome: "completed",
				}),
			).rejects.toThrow(/superseded|newer|stale/i);
		} finally {
			service.close();
		}
	});

	it("bounds retries: the third failure fails the run without a fourth attempt", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-retry", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-retry", 3, "retry-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-retry");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-retry",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-retry",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			for (let i = 0; i < 3; i++) {
				const view = await (service as any).getRun("proj-run-retry", run.id);
				const latest = view.attemptIds[view.attemptIds.length - 1];
				rev = await currentRevision(service, "proj-run-retry");
				await (service as any).settleAttempt({
					commandId: `cmd-retry-fail-${i}`,
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-retry",
					runId: run.id,
					attemptId: latest,
					fencingToken: 1,
					outcome: "failed",
					reason: `failure ${i}`,
				});
			}

			const final = await (service as any).getRun("proj-run-retry", run.id);
			expect(final.state).toBe("failed");
			expect(final.attemptIds).toHaveLength(3);
			const workspaces = final.attempts.map((a: any) => a.workspacePath);
			expect(new Set(workspaces).size).toBe(3);
		} finally {
			service.close();
		}
	});

	it("suspends only eligible dependents of a blocker with a useful reason", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-block", [{ id: "m-1" }]);
			const taskA = await linkMilestoneTask(service, "proj-run-block", 3, "block-a", "m-1", []);
			const taskB = await linkMilestoneTask(service, "proj-run-block", 4, "block-b", "m-1", [taskA]);
			const taskC = await linkMilestoneTask(service, "proj-run-block", 5, "block-c", "m-1", []);
			let rev = await currentRevision(service, "proj-run-block");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-block",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-block",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-block");
			await (service as any).settleAttempt({
				commandId: "cmd-block-a",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-block",
				runId: run.id,
				attemptId: run.attemptIds[0],
				fencingToken: 1,
				outcome: "blocked",
				reason: "waiting on vendor API",
			});

			const view = await (service as any).getRun("proj-run-block", run.id);
			expect(view.suspendedTasks.map((s: any) => s.taskId)).toEqual([taskB]);
			expect(view.suspendedTasks[0].reason).toMatch(/waiting on vendor API/);
			expect(view.suspendedTasks[0].reason).toMatch(/block/);
			// Independent task C is dispatched next; blocked dependent B never
			// is, and no in-flight work is ever re-dispatched.
			expect(view.attempts.map((a: any) => a.taskId)).toEqual([taskA, taskC]);
			expect(view.state).toBe("running");
		} finally {
			service.close();
		}
	});

	it("completes the run without accepting the milestone", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-done", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-done", 3, "done-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-done");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-done",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-done",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-done");
			await (service as any).settleAttempt({
				commandId: "cmd-done-settle",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-done",
				runId: run.id,
				attemptId: run.attemptIds[0],
				fencingToken: 1,
				outcome: "completed",
			});

			const view = await (service as any).getRun("proj-run-done", run.id);
			expect(view.state).toBe("completed");

			const project = await service.getProject("proj-run-done");
			expect(project?.milestones["m-1"].lifecycle).not.toBe("accepted");
		} finally {
			service.close();
		}
	});
});

describe("serial run pause/resume/cancel", () => {
	it("pauses a running run, resumes it, and cancels it", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-prc", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-prc", 3, "prc-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-prc");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-prc",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-prc",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-prc");
			const paused = await (service as any).pauseRun({
				commandId: "cmd-prc-pause",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-prc",
				runId: run.id,
			});
			expect(paused.result.state).toBe("paused");

			rev = await currentRevision(service, "proj-run-prc");
			const resumed = await (service as any).resumeRun({
				commandId: "cmd-prc-resume",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-prc",
				runId: run.id,
			});
			expect(resumed.result.state).toBe("running");

			rev = await currentRevision(service, "proj-run-prc");
			const cancelled = await (service as any).cancelRun({
				commandId: "cmd-prc-cancel",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-prc",
				runId: run.id,
				input: { reason: "owner stopped the milestone" },
			});
			expect(cancelled.result.state).toBe("cancelled");
		} finally {
			service.close();
		}
	});

	it("rejects invalid pause/resume transitions", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-trans", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-trans", 3, "trans-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-trans");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-trans",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-trans",
				milestoneId: "m-1",
				input: {},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-trans");
			await expect(
				(service as any).resumeRun({
					commandId: "cmd-trans-resume-running",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-trans",
					runId: run.id,
				}),
			).rejects.toThrow(/resume.*running|not paused/i);

			rev = await currentRevision(service, "proj-run-trans");
			await (service as any).cancelRun({
				commandId: "cmd-trans-cancel",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-trans",
				runId: run.id,
				input: {},
			});
			rev = await currentRevision(service, "proj-run-trans");
			await expect(
				(service as any).pauseRun({
					commandId: "cmd-trans-pause-cancelled",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-trans",
					runId: run.id,
				}),
			).rejects.toThrow(/paus.*cancelled|cannot pause/i);
		} finally {
			service.close();
		}
	});
});

describe("serial run approveOperation and getRun", () => {
	it("approves a pending effect only with a bound durable approval for the same actor", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-appr", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-appr", 3, "appr-a", "m-1", []);
			let rev = await currentRevision(service, "proj-run-appr");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-appr",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-appr",
				milestoneId: "m-1",
				input: {
					pendingEffects: [{ operation: "filesystem.write", operationDigest: "sha256:effect-1" }],
				},
			});
			const run = started.result;

			rev = await currentRevision(service, "proj-run-appr");
			await expect(
				(service as any).approveOperation({
					commandId: "cmd-appr-missing",
					expectedRevision: rev,
					actor: "owner",
					projectId: "proj-run-appr",
					runId: run.id,
					operation: "filesystem.write",
				}),
			).rejects.toThrow(/approval/i);

			rev = await currentRevision(service, "proj-run-appr");
			await service.recordApproval({
				commandId: "cmd-appr-record",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-appr",
				input: {
					operationDigest: "sha256:effect-1",
					planRevision: 1,
					operations: ["filesystem.write"],
					approved: true,
					reason: "owner authorized the write",
				},
			});

			rev = await currentRevision(service, "proj-run-appr");
			await expect(
				(service as any).approveOperation({
					commandId: "cmd-appr-cross",
					expectedRevision: rev,
					actor: "intruder",
					projectId: "proj-run-appr",
					runId: run.id,
					operation: "filesystem.write",
				}),
			).rejects.toThrow(/actor|authorized|denied/i);

			rev = await currentRevision(service, "proj-run-appr");
			const approved = await (service as any).approveOperation({
				commandId: "cmd-appr-ok",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-appr",
				runId: run.id,
				operation: "filesystem.write",
			});
			expect(approved.result.pendingEffects.find((e: any) => e.operation === "filesystem.write")?.status).toBe(
				"approved",
			);
		} finally {
			service.close();
		}
	});

	it("scopes getRun to the owning project", async () => {
		const service = await ProjectService.open(openServiceDatabase());
		try {
			await setupAcceptedProject(service, "proj-run-scope", [{ id: "m-1" }]);
			await linkMilestoneTask(service, "proj-run-scope", 3, "scope-a", "m-1", []);
			const rev = await currentRevision(service, "proj-run-scope");
			const started = await (service as any).startMilestone({
				commandId: "cmd-run-scope",
				expectedRevision: rev,
				actor: "owner",
				projectId: "proj-run-scope",
				milestoneId: "m-1",
				input: {},
			});
			await expect((service as any).getRun("proj-run-other", started.result.id)).rejects.toThrow(/not found/i);
			await expect(
				(service as any).startMilestone({
					commandId: "cmd-run-scope-bad",
					expectedRevision: rev,
					actor: "",
					projectId: "proj-run-scope",
					milestoneId: "m-1",
					input: {},
				}),
			).rejects.toThrow(/actor/i);
		} finally {
			service.close();
		}
	});
});
