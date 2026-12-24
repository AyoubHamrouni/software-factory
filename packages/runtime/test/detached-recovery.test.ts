import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SubtaskDelegationContract, TaskStore } from "../src/index.ts";

const temporaryDirectories: string[] = [];

function createTempDir(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("Local Detached Subtask Recovery", () => {
	it("a detached subtask survives parent process exit and reattaches cleanly with active status, parentTaskId lineage, and worktree metadata preserved", async () => {
		const dbDir = createTempDir("db-detached-");
		const dbPath = join(dbDir, "tasks.sqlite");
		const parentWorkspace = createTempDir("workspace-");

		// Open first process TaskStore
		const store1 = await TaskStore.open(dbPath);

		const parent = store1.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-parent-1",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Run long static analysis detached",
			authority: {
				capabilities: ["filesystem.read", "filesystem.write"],
				filesystemScope: { workspaceRoot: parentWorkspace },
			},
			expectedEvidence: ["analysis-report"],
		};

		const subtask = store1.delegateTask(parent.id, contract);
		expect(subtask.status).toBe("active");
		expect(subtask.parentTaskId).toBe(parent.id);

		// Detach subtask
		const runId = "run-detached-001";
		const isolatedWorktree = join(parentWorkspace, ".worktrees", subtask.id);
		const leaseId = "lease-det-1";

		const detached = store1.detachSubtask(subtask.id, runId, {
			worktreePath: isolatedWorktree,
			leaseId,
		});

		expect(detached.status).toBe("active");
		expect(detached.parentTaskId).toBe(parent.id);
		expect(detached.detachedExecution).toBeDefined();
		expect(detached.detachedExecution?.status).toBe("detached");
		expect(detached.detachedExecution?.runId).toBe(runId);
		expect(detached.detachedExecution?.worktreePath).toBe(isolatedWorktree);
		expect(detached.detachedExecution?.leaseId).toBe(leaseId);
		expect(detached.detachedExecution?.detachedAt).toBeDefined();

		// Simulate process exit by closing the store
		store1.close();

		// Reopen fresh TaskStore on the same database file (simulating new process invocation)
		const store2 = await TaskStore.open(dbPath);

		const loaded = store2.getTask(subtask.id);
		expect(loaded).toBeDefined();
		expect(loaded?.status).toBe("active");
		expect(loaded?.parentTaskId).toBe(parent.id);
		expect(loaded?.detachedExecution?.status).toBe("detached");
		expect(loaded?.detachedExecution?.runId).toBe(runId);
		expect(loaded?.detachedExecution?.worktreePath).toBe(isolatedWorktree);
		expect(loaded?.detachedExecution?.leaseId).toBe(leaseId);

		// Reattach subtask in the new process
		const reattached = store2.reattachSubtask(subtask.id);
		expect(reattached.status).toBe("active");
		expect(reattached.parentTaskId).toBe(parent.id);
		expect(reattached.detachedExecution?.status).toBe("reattached");
		expect(reattached.detachedExecution?.runId).toBe(runId);
		expect(reattached.detachedExecution?.worktreePath).toBe(isolatedWorktree);
		expect(reattached.detachedExecution?.leaseId).toBe(leaseId);

		// Verify snapshot reduction equality invariant
		expect(store2.rebuildSnapshot(subtask.id)).toEqual(reattached);

		store2.close();
	});

	it("resuming a detached task with already completed executions suppresses duplicate execution", async () => {
		const dbDir = createTempDir("db-resume-");
		const dbPath = join(dbDir, "tasks.sqlite");
		const parentWorkspace = createTempDir("workspace-");

		const store1 = await TaskStore.open(dbPath);

		const parent = store1.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-parent-2",
		});

		const subtask = store1.delegateTask(parent.id, {
			objective: "Multi-step build task",
			authority: {
				capabilities: ["filesystem.write", "process.execute"],
			},
		});

		const runId = "run-detached-002";
		const worktreePath = join(parentWorkspace, ".worktrees", subtask.id);
		store1.detachSubtask(subtask.id, runId, { worktreePath });

		// During detached run, step 1 finishes and its execution is persisted
		const step1Execution = {
			tool: "compiler",
			command: "tsc --noEmit",
			exitCode: 0,
			cached: false,
		};
		store1.recordExecution(subtask.id, "tool-call-step-1", step1Execution);

		// Parent process terminates / crashes
		store1.close();

		// New process starts and reopens task store
		const store2 = await TaskStore.open(dbPath);
		const reattached = store2.reattachSubtask(subtask.id);
		expect(reattached.status).toBe("active");

		// The resumed task has two planned tool calls: step 1 and step 2
		const plannedToolCalls = [
			{ id: "tool-call-step-1", tool: "compiler", command: "tsc --noEmit" },
			{ id: "tool-call-step-2", tool: "linter", command: "eslint ." },
		];

		const toolExecutorMock = vi.fn(async (toolCall: { id: string; tool: string; command: string }) => {
			return { tool: toolCall.tool, command: toolCall.command, exitCode: 0, cached: false };
		});

		// Resumption loop: inspect reattached snapshot executions to suppress duplicates
		for (const toolCall of plannedToolCalls) {
			if (reattached.executions[toolCall.id]) {
				// Already executed prior to detachment / exit - suppress duplicate execution
				continue;
			}
			const result = await toolExecutorMock(toolCall);
			store2.recordExecution(subtask.id, toolCall.id, result);
		}

		// step-1 must NOT have been executed again
		expect(toolExecutorMock).not.toHaveBeenCalledWith(expect.objectContaining({ id: "tool-call-step-1" }));
		// only step-2 must have been executed
		expect(toolExecutorMock).toHaveBeenCalledTimes(1);
		expect(toolExecutorMock).toHaveBeenCalledWith(expect.objectContaining({ id: "tool-call-step-2" }));

		// Verify snapshot state contains both executions
		const finalSnapshot = store2.getTask(subtask.id)!;
		expect(finalSnapshot.executions["tool-call-step-1"]).toEqual(step1Execution);
		expect(finalSnapshot.executions["tool-call-step-2"]).toEqual({
			tool: "linter",
			command: "eslint .",
			exitCode: 0,
			cached: false,
		});
		expect(store2.rebuildSnapshot(subtask.id)).toEqual(finalSnapshot);

		store2.close();
	});

	it("throws when detaching a non-active task or reattaching a non-detached task", async () => {
		const dbDir = createTempDir("db-err-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/tmp/cwd",
			sessionId: "session-p",
		});

		const subtask = store.delegateTask(parent.id, {
			objective: "Subtask to abort",
			authority: { capabilities: ["filesystem.read"] },
		});

		// Cannot reattach before detaching
		expect(() => store.reattachSubtask(subtask.id)).toThrow(/not in detached state/);

		// Abort the task
		store.cancelTask(subtask.id, "abort test");

		// Cannot detach aborted task
		expect(() => store.detachSubtask(subtask.id, "run-err", { worktreePath: "/tmp/wt" })).toThrow(
			/Cannot detach non-active task/,
		);

		store.close();
	});
});
