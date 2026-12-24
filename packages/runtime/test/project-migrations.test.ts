import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_PROJECT_SCHEMA_VERSION, ProjectStore, UnsupportedSchemaVersionError } from "../src/project/index.ts";
import { SqliteConnection } from "../src/storage/sqlite.ts";
import { TaskStore } from "../src/task-store.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(name = "runtime.sqlite"): string {
	const directory = mkdtempSync(join(tmpdir(), "project-migration-test-"));
	temporaryDirectories.push(directory);
	return join(directory, name);
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("Project schema migrations and compatibility", () => {
	it("initializes new database with current schema version", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		const pragmaRow = store.connection.prepare("PRAGMA user_version").get() as { user_version: number };
		expect(pragmaRow.user_version).toBe(CURRENT_PROJECT_SCHEMA_VERSION);

		const versionRow = store.connection
			.prepare("SELECT MAX(version) as max_version FROM project_schema_versions")
			.get() as { max_version: number };
		expect(versionRow.max_version).toBe(CURRENT_PROJECT_SCHEMA_VERSION);

		const indexRow = store.connection
			.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_project_events_project_sequence'")
			.get() as { name: string } | undefined;
		expect(indexRow?.name).toBe("idx_project_events_project_sequence");

		store.close();
	});

	it("fails clearly when opening a database with an unsupported newer schema version", async () => {
		const dbPath = createDatabasePath();

		// Simulate a future database version (e.g. version 999)
		const connection = await SqliteConnection.open(dbPath);
		connection.exec("PRAGMA user_version = 999;");
		connection.close();

		await expect(ProjectStore.open(dbPath)).rejects.toThrow(UnsupportedSchemaVersionError);
		await expect(ProjectStore.open(dbPath)).rejects.toThrow(
			/Unsupported newer schema version: database has version 999, but this runtime only supports up to version 1/,
		);
	});

	it("fails clearly when project_schema_versions table records a newer version", async () => {
		const dbPath = createDatabasePath();

		const connection = await SqliteConnection.open(dbPath);
		connection.exec(`
			CREATE TABLE project_schema_versions (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
			INSERT INTO project_schema_versions (version, applied_at) VALUES (42, '2030-01-01T00:00:00Z');
		`);
		connection.close();

		await expect(ProjectStore.open(dbPath)).rejects.toThrow(UnsupportedSchemaVersionError);
		await expect(ProjectStore.open(dbPath)).rejects.toThrow(
			/Unsupported newer schema version: database has version 42, but this runtime only supports up to version 1/,
		);
	});

	it("reopens legacy task database preserving tasks, sessions, and events without data loss", async () => {
		const dbPath = createDatabasePath("legacy-tasks.sqlite");
		const backupPath = createDatabasePath("legacy-tasks.backup.sqlite");

		// 1. Create older database using TaskStore alone (pre-project schema)
		const taskStore = await TaskStore.open(dbPath);
		const task1 = taskStore.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace/project-alpha",
			sessionId: "session-100",
			sessionPath: "/sessions/100.jsonl",
		});
		taskStore.recordInput(task1.id, "input-1", "ref:input:1", "Initial task requirement");
		taskStore.recordArtifact(task1.id, "art-1", { digest: "sha256:abc", kind: "diff" });
		taskStore.recordRunSettled(task1.id, "run-1", "completed");

		const task2 = taskStore.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace/project-beta",
			sessionId: "session-200",
		});
		taskStore.setStatus(task2.id, "completed");

		const initialTask1Snapshot = taskStore.getTask(task1.id);
		const initialTask2Snapshot = taskStore.getTask(task2.id);
		const initialTask1Events = taskStore.getEvents(task1.id);
		taskStore.close();

		// 2. Create backup copy to test backup/restore
		copyFileSync(dbPath, backupPath);

		// 3. Open the legacy database with ProjectStore (triggers migration)
		const projectStore = await ProjectStore.open(dbPath);

		// Verify schema version is now CURRENT_PROJECT_SCHEMA_VERSION
		const pragmaRow = projectStore.connection.prepare("PRAGMA user_version").get() as { user_version: number };
		expect(pragmaRow.user_version).toBe(CURRENT_PROJECT_SCHEMA_VERSION);

		// 4. Verify original tasks, sessions, events, and snapshots are 100% preserved
		const migratedTask1 = projectStore.taskStore.getTask(task1.id);
		const migratedTask2 = projectStore.taskStore.getTask(task2.id);
		expect(migratedTask1).toEqual(initialTask1Snapshot);
		expect(migratedTask2).toEqual(initialTask2Snapshot);
		expect(projectStore.taskStore.getEvents(task1.id)).toEqual(initialTask1Events);
		expect(projectStore.taskStore.rebuildSnapshot(task1.id)).toEqual(initialTask1Snapshot);

		// 5. Create a project and link an existing legacy task in the migrated database
		projectStore.createProject({
			commandId: "cmd-migrated-proj",
			actor: "bob",
			input: {
				id: "migrated-project",
				ownerReference: "bob",
				objective: "Project over migrated legacy tasks",
				repositoryIdentity: "git@github.com:org/migrated.git",
			},
		});

		projectStore.linkTask({
			projectId: "migrated-project",
			taskId: task1.id,
			taskRevision: task1.version,
			declaredDependencies: [],
			criteriaIds: [],
			disposition: "active",
		});

		expect(projectStore.getTaskLink("migrated-project", task1.id)).toBeDefined();
		projectStore.close();

		// 6. Verify standalone TaskStore can still reopen the migrated DB and operate cleanly
		const reopenedTaskStore = await TaskStore.open(dbPath);
		expect(reopenedTaskStore.getTask(task1.id)).toEqual(initialTask1Snapshot);
		// Add a new task in reopened store
		const task3 = reopenedTaskStore.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace/project-gamma",
			sessionId: "session-300",
		});
		expect(reopenedTaskStore.getTask(task3.id)?.status).toBe("active");
		reopenedTaskStore.close();

		// 7. Verify backup copy was untouched and can be reopened as pre-migration database
		const backupTaskStore = await TaskStore.open(backupPath);
		expect(backupTaskStore.getTask(task1.id)).toEqual(initialTask1Snapshot);
		backupTaskStore.close();
	});
});
