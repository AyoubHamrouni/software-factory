import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CapabilityGrant } from "../src/capability-policy.ts";
import { type SubtaskDelegationContract, TaskStore } from "../src/task-store.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "subtask-contracts-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "tasks.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("Subtask Contracts and Lineage", () => {
	it("records a subtask with parent objective, budget, context contract, and expected evidence", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-root",
		});
		store.recordInput(parent.id, "input-root", "ref-root", "Review architecture and implement security scanner");

		const contract: SubtaskDelegationContract = {
			objective: "Scan dependencies for known vulnerabilities",
			authority: {
				capabilities: ["filesystem.read", "process.execute"],
				filesystemScope: {
					workspaceRoot: "/workspace",
					allowedReadRoots: ["/workspace/packages"],
				},
				processScope: {
					allowedCommands: ["npm", "cargo"],
				},
			},
			budget: {
				maxTokens: 32000,
				reservedOutputTokens: 2000,
			},
			contextContract: {
				purposes: ["interactive-turn", "verification"],
				maxItems: 8,
			},
			expectedEvidence: ["vuln-report.json", "sbom.spdx"],
		};

		const child = store.delegateTask(parent.id, contract);

		expect(child.parentTaskId).toBe(parent.id);
		expect(child.status).toBe("active");
		expect(child.objective).toBe(contract.objective);
		expect(child.subtaskContract).toEqual(contract);

		const updatedParent = store.getTask(parent.id);
		expect(updatedParent).toBeDefined();
		expect(updatedParent?.delegatedSubtasks?.[child.id]).toEqual(contract);

		store.close();
	});

	it("rejects a child grant exceeding the parent grant", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const root = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-root",
		});

		// 1. Parent subtask has bounded authority: only filesystem.read and filesystem.write
		const parentContract: SubtaskDelegationContract = {
			objective: "Code formatting worker",
			authority: {
				capabilities: ["filesystem.read", "filesystem.write"],
				filesystemScope: {
					workspaceRoot: "/workspace",
				},
			},
		};
		const parentSubtask = store.delegateTask(root.id, parentContract);

		// Child attempts to request network.request which parent lacks
		const childContractExceeding: SubtaskDelegationContract = {
			objective: "Child worker attempting network access",
			authority: {
				capabilities: ["filesystem.read", "network.request"],
			},
		};

		expect(() => store.delegateTask(parentSubtask.id, childContractExceeding)).toThrow(/network\.request/);

		// 2. Also verify with explicit grant recorded on task
		const explicitTask = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace-isolated",
			sessionId: "session-isolated",
		});
		const grant: CapabilityGrant = {
			taskId: explicitTask.id,
			capabilities: new Set(["filesystem.read", "filesystem.write"]),
			issuedBy: "external-authority",
		};
		store.recordGrant(explicitTask.id, grant);

		expect(() => store.delegateTask(explicitTask.id, childContractExceeding)).toThrow(/network\.request/);

		store.close();
	});

	it("cancelling the parent cancels outstanding subtasks with lineage intact", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-parent",
		});

		const contract1: SubtaskDelegationContract = {
			objective: "Active subtask 1",
			authority: { capabilities: ["filesystem.read"] },
		};
		const child1 = store.delegateTask(parent.id, contract1);

		const contract2: SubtaskDelegationContract = {
			objective: "Completed subtask 2",
			authority: { capabilities: ["filesystem.read"] },
		};
		const child2 = store.delegateTask(parent.id, contract2);
		// Settle child2 as completed before parent cancellation
		store.setStatus(child2.id, "completed");

		const contract3: SubtaskDelegationContract = {
			objective: "Active subtask 3 with nested child",
			authority: { capabilities: ["filesystem.read"] },
		};
		const child3 = store.delegateTask(parent.id, contract3);

		const grandchildContract: SubtaskDelegationContract = {
			objective: "Grandchild subtask",
			authority: { capabilities: ["filesystem.read"] },
		};
		const grandchild = store.delegateTask(child3.id, grandchildContract);

		// Cancel parent
		const cancelledParent = store.cancelTask(parent.id, "Pipeline aborted by supervisor");

		expect(cancelledParent.status).toBe("aborted");

		// Child 1 was active -> should now be aborted with lineage intact
		const updatedChild1 = store.getTask(child1.id)!;
		expect(updatedChild1.status).toBe("aborted");
		expect(updatedChild1.parentTaskId).toBe(parent.id);
		expect(updatedChild1.subtaskContract).toEqual(contract1);
		const child1Decisions = Object.values(updatedChild1.runDecisions);
		expect(child1Decisions.some((d) => d.kind === "cancellation" && d.decision === "cancelled")).toBe(true);

		// Child 2 was completed -> should remain completed!
		const updatedChild2 = store.getTask(child2.id)!;
		expect(updatedChild2.status).toBe("completed");
		expect(updatedChild2.parentTaskId).toBe(parent.id);

		// Child 3 was active -> should be aborted
		const updatedChild3 = store.getTask(child3.id)!;
		expect(updatedChild3.status).toBe("aborted");
		expect(updatedChild3.parentTaskId).toBe(parent.id);

		// Grandchild was active -> should also be recursively cancelled
		const updatedGrandchild = store.getTask(grandchild.id)!;
		expect(updatedGrandchild.status).toBe("aborted");
		expect(updatedGrandchild.parentTaskId).toBe(child3.id);
		expect(updatedGrandchild.subtaskContract).toEqual(grandchildContract);

		// Check parent events include SubtaskCancelled for cancelled subtasks
		const parentEvents = store.getEvents(parent.id);
		expect(parentEvents.some((e) => e.type === "SubtaskCancelled")).toBe(true);

		// Also check that setting status to "failed" on a parent cancels active subtasks
		const failingParent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace-fail",
			sessionId: "session-fail",
		});
		const failChild = store.delegateTask(failingParent.id, {
			objective: "Child of failing task",
			authority: { capabilities: ["filesystem.read"] },
		});
		store.setStatus(failingParent.id, "failed");
		expect(store.getTask(failingParent.id)!.status).toBe("failed");
		expect(store.getTask(failChild.id)!.status).toBe("aborted");
		expect(store.getTask(failChild.id)!.parentTaskId).toBe(failingParent.id);

		store.close();
	});

	it("store.getTask(child.id) deeply equals store.rebuildSnapshot(child.id) (snapshot == reduce(events) invariant)", async () => {
		const databasePath = createDatabasePath();
		const store = await TaskStore.open(databasePath);
		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-p",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Verify reducer snapshot equality",
			authority: {
				capabilities: ["filesystem.read", "filesystem.write"],
				filesystemScope: { workspaceRoot: "/workspace" },
			},
			budget: { maxTokens: 16000 },
			contextContract: { purposes: ["interactive-turn"] },
			expectedEvidence: ["evidence-1"],
		};

		const child = store.delegateTask(parent.id, contract);

		// Verify invariant right after delegation
		expect(store.getTask(child.id)).toEqual(store.rebuildSnapshot(child.id));
		expect(store.getTask(parent.id)).toEqual(store.rebuildSnapshot(parent.id));

		// Reopen store from disk and re-verify
		store.close();
		const reopenedStore = await TaskStore.open(databasePath);

		expect(reopenedStore.getTask(child.id)).toEqual(reopenedStore.rebuildSnapshot(child.id));
		expect(reopenedStore.getTask(parent.id)).toEqual(reopenedStore.rebuildSnapshot(parent.id));

		// Cancel parent and re-verify invariant holds on child and parent
		reopenedStore.cancelTask(parent.id, "Cancel test");

		expect(reopenedStore.getTask(child.id)).toEqual(reopenedStore.rebuildSnapshot(child.id));
		expect(reopenedStore.getTask(parent.id)).toEqual(reopenedStore.rebuildSnapshot(parent.id));

		reopenedStore.close();
	});
});
