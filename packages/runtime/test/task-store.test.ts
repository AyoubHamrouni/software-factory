import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../src/task-store.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-task-store-"));
	temporaryDirectories.push(directory);
	return join(directory, "tasks.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("TaskStore", () => {
	it("creates one stable task for a compatibility session and records a rebuildable snapshot", async () => {
		const databasePath = createDatabasePath();
		const store = await TaskStore.open(databasePath);
		const session = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "session-1",
			sessionPath: "/sessions/1.jsonl",
		};

		const created = store.ensureTask(session);
		store.close();
		const reopenedStore = await TaskStore.open(databasePath);
		const reopened = reopenedStore.ensureTask(session);

		expect(reopened.id).toBe(created.id);
		expect(reopenedStore.rebuildSnapshot(created.id)).toEqual(reopened);
		expect(created.status).toBe("active");
		expect(reopenedStore.getEvents(created.id).map((event) => event.type)).toEqual([
			"TaskCreated",
			"SessionAttached",
		]);
		reopenedStore.close();
	});

	it("records objective, input, and settlement events idempotently", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const task = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		});

		const afterInput = store.recordInput(task.id, "run-1", "pi-session:session-1:input:run-1", "Fix the build");
		const duplicateInput = store.recordInput(task.id, "run-1", "pi-session:session-1:input:run-1", "Fix the build");
		const afterRun = store.recordRunSettled(task.id, "run-1", "completed");
		const duplicateRun = store.recordRunSettled(task.id, "run-1", "completed");

		expect(afterInput.objective).toBe("Fix the build");
		expect(duplicateInput.version).toBe(afterInput.version);
		expect(afterRun.status).toBe("active");
		expect(afterRun.runs).toEqual({ "run-1": "completed" });
		expect(duplicateRun.version).toBe(afterRun.version);
		expect(store.getEvents(task.id).map((event) => event.type)).toEqual([
			"TaskCreated",
			"SessionAttached",
			"ObjectiveUpdated",
			"TaskInputRecorded",
			"TaskRunSettled",
		]);
		expect(store.rebuildSnapshot(task.id)).toEqual(store.getTask(task.id));
		store.close();
		store.close();
	});

	it("reconstructs task lifecycle, attachments, and artifact references after restart", async () => {
		const databasePath = createDatabasePath();
		const store = await TaskStore.open(databasePath);
		const task = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		});
		store.recordInput(task.id, "input-1", "pi-session:session-1:input:input-1", "Repair persistence");
		store.recordArtifact(task.id, "artifact-1", { digest: "sha256:abc", kind: "tool-output" });
		store.recordRunSettled(task.id, "run-1", "completed");
		const terminal = store.setStatus(task.id, "completed");
		store.close();

		const reopened = await TaskStore.open(databasePath);
		expect(reopened.getTask(task.id)).toEqual(terminal);
		expect(reopened.getTask(task.id)).toMatchObject({
			objective: "Repair persistence",
			status: "completed",
			inputs: [{ id: "input-1", ref: "pi-session:session-1:input:input-1" }],
			runs: { "run-1": "completed" },
			artifacts: { "artifact-1": { digest: "sha256:abc", kind: "tool-output" } },
			sessions: [{ kind: "compatibility-transcript", workspaceCwd: "/workspace", sessionId: "session-1" }],
		});
		expect(reopened.rebuildSnapshot(task.id)).toEqual(terminal);
		reopened.close();
	});

	it("attaches a forked compatibility session to its existing engineering task", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const task = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		});

		const forked = store.ensureTask(
			{
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "session-2",
				sessionPath: "/sessions/2.jsonl",
			},
			task.id,
		);

		expect(forked.id).toBe(task.id);
		expect(store.getEvents(task.id).map((event) => event.type)).toEqual([
			"TaskCreated",
			"SessionAttached",
			"SessionAttached",
		]);
		expect(() =>
			store.ensureTask(
				{ kind: "compatibility-transcript", workspaceCwd: "/workspace", sessionId: "session-2" },
				"different-task",
			),
		).toThrow(`compatibility session is already attached to engineering task ${task.id}`);
		store.close();
	});

	it("creates an explicit child task when forking lineage", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "parent-session",
		});
		const child = store.forkTask(parent.id, {
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "child-session",
		});

		expect(child.id).not.toBe(parent.id);
		expect(child.parentTaskId).toBe(parent.id);
		expect(store.rebuildSnapshot(child.id)).toEqual(child);
		store.close();
	});

	it("fork inherits run decisions, extension observations, and opaque continuations", async () => {
		const store = await TaskStore.open(createDatabasePath());
		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "parent-session",
		});
		store.recordRunDecision(parent.id, {
			id: "run-decision:1",
			runId: "run-1",
			kind: "retry",
			decision: "scheduled",
			source: { attempt: 1 },
		});
		store.recordExtensionObservation(parent.id, {
			id: "ext-obs:1",
			extension: "test-ext",
			scope: "context",
			content: [{ type: "text", text: "ext text" }],
			source: {},
		});
		store.recordOpaqueProviderContinuation(parent.id, {
			id: "cont:1",
			canonical: false,
			provider: "faux",
			model: "faux-1",
			capabilities: [],
			payload: "token-xyz",
			source: {},
		});

		const child = store.forkTask(parent.id, {
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "child-session",
		});

		expect(Object.keys(child.runDecisions)).toHaveLength(1);
		expect(Object.keys(child.extensionObservations)).toHaveLength(1);
		expect(Object.keys(child.opaqueContinuations)).toHaveLength(1);
		expect(store.rebuildSnapshot(child.id)).toEqual(child);
		store.close();
	});

	it("creates a native task without a compatibility session and preserves it across restarts", async () => {
		const databasePath = createDatabasePath();
		const store = await TaskStore.open(databasePath);

		const task = store.createTask({
			id: "native-task-1",
			objective: "Implement native task storage",
			workspaceCwd: "/workspace/native",
		});

		expect(task.id).toBe("native-task-1");
		expect(task.objective).toBe("Implement native task storage");
		expect(task.workspace.cwd).toBe("/workspace/native");
		expect(task.status).toBe("active");
		expect(task.sessions).toEqual([]);
		expect(task.version).toBe(2);

		const events = store.getEvents(task.id);
		expect(events.map((e) => e.type)).toEqual(["TaskCreated", "ObjectiveUpdated"]);
		expect(events[0].payload).toMatchObject({
			id: "native-task-1",
			workspaceCwd: "/workspace/native",
			status: "active",
		});

		store.close();

		const reopenedStore = await TaskStore.open(databasePath);
		const loaded = reopenedStore.getTask("native-task-1");
		expect(loaded).toBeDefined();
		expect(loaded).toEqual(task);
		expect(reopenedStore.rebuildSnapshot("native-task-1")).toEqual(task);
		reopenedStore.close();
	});

	it("allows attaching a compatibility session to a native task after creation", async () => {
		const databasePath = createDatabasePath();
		const store = await TaskStore.open(databasePath);

		const native = store.createTask({
			workspaceCwd: "/workspace/native",
			objective: "Native task for session attachment",
		});
		expect(native.sessions).toHaveLength(0);

		const session = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace/native",
			sessionId: "session-attached-later",
			sessionPath: "/sessions/later.jsonl",
		};

		const attached = store.ensureTask(session, native.id);
		expect(attached.id).toBe(native.id);
		expect(attached.sessions).toHaveLength(1);
		expect(attached.sessions[0]).toEqual(session);

		const events = store.getEvents(native.id);
		expect(events.map((e) => e.type)).toEqual(["TaskCreated", "ObjectiveUpdated", "SessionAttached"]);

		store.close();
	});

	it("migrates legacy database with NOT NULL session_id constraint so native tasks can be created", async () => {
		const databasePath = createDatabasePath();
		const { SqliteConnection } = await import("../src/storage/sqlite.ts");
		const rawConnection = await SqliteConnection.open(databasePath);

		// Manually create legacy schema where session_id is NOT NULL and UNIQUE(workspace_cwd, session_id)
		rawConnection.exec(`
			PRAGMA foreign_keys = ON;
			CREATE TABLE engineering_tasks (
				id TEXT PRIMARY KEY,
				parent_task_id TEXT REFERENCES engineering_tasks(id),
				objective TEXT,
				status TEXT NOT NULL,
				workspace_cwd TEXT NOT NULL,
				session_id TEXT NOT NULL,
				session_path TEXT,
				version INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				UNIQUE(workspace_cwd, session_id)
			);
			CREATE TABLE engineering_task_events (
				sequence INTEGER PRIMARY KEY AUTOINCREMENT,
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				type TEXT NOT NULL,
				idempotency_key TEXT NOT NULL UNIQUE,
				payload_json TEXT NOT NULL,
				occurred_at TEXT NOT NULL
			);
			CREATE TABLE engineering_task_snapshots (
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				version INTEGER NOT NULL,
				state_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY(task_id, version)
			);
			CREATE TABLE engineering_task_sessions (
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				workspace_cwd TEXT NOT NULL,
				session_id TEXT NOT NULL,
				session_path TEXT,
				attached_at TEXT NOT NULL,
				PRIMARY KEY(task_id, workspace_cwd, session_id),
				UNIQUE(workspace_cwd, session_id)
			);
			INSERT INTO engineering_tasks VALUES (
				'legacy-1', NULL, 'Legacy task', 'active', '/workspace/legacy', 'legacy-session-1', NULL, 0, '2026-09-20T00:00:00Z', '2026-09-20T00:00:00Z'
			);
			INSERT INTO engineering_task_events VALUES (
				1, 'legacy-1', 'TaskCreated', 'task-created:legacy-1', '{"id":"legacy-1","workspaceCwd":"/workspace/legacy","sessionId":"legacy-session-1"}', '2026-09-20T00:00:00Z'
			);
			INSERT INTO engineering_task_events VALUES (
				2, 'legacy-1', 'SessionAttached', 'session-attached:legacy-1', '{"workspaceCwd":"/workspace/legacy","sessionId":"legacy-session-1"}', '2026-09-20T00:00:00Z'
			);
			INSERT INTO engineering_task_sessions VALUES (
				'legacy-1', '/workspace/legacy', 'legacy-session-1', NULL, '2026-09-20T00:00:00Z'
			);
		`);
		rawConnection.close();

		// Now open with TaskStore - should run migration to make session_id nullable
		const store = await TaskStore.open(databasePath);

		// Legacy task must still exist and be loadable
		const legacyTask = store.getTask("legacy-1");
		expect(legacyTask).toBeDefined();
		expect(legacyTask?.id).toBe("legacy-1");
		expect(legacyTask?.sessions).toHaveLength(1);

		// New native task should be creatable without session_id
		const nativeTask = store.createTask({
			id: "migrated-native-1",
			workspaceCwd: "/workspace/migrated",
			objective: "Post-migration native task",
		});
		expect(nativeTask.id).toBe("migrated-native-1");
		expect(nativeTask.sessions).toEqual([]);

		store.close();
	});
});
