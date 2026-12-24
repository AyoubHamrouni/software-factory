import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { TaskIngestionJournal } from "../src/task-ingestion-journal.ts";
import { TaskStore } from "../src/task-store.ts";

const temporaryDirectories: string[] = [];

function createStore(): ArtifactStore {
	const directory = mkdtempSync(join(tmpdir(), "pi-artifact-store-"));
	temporaryDirectories.push(directory);
	return new ArtifactStore(directory);
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("ArtifactStore", () => {
	it("deduplicates content and returns an immutable reference", () => {
		const store = createStore();
		const first = store.putText("verification output");
		const second = store.putText("verification output");

		expect(second).toEqual(first);
		expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(store.readText(first)).toBe("verification output");
	});

	it("reconciles deferred Pi inputs and large tool output idempotently", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-artifact-journal-"));
		temporaryDirectories.push(directory);
		const artifactStore = new ArtifactStore(join(directory, "artifacts"));
		const taskStore = await TaskStore.open(join(directory, "tasks.sqlite"));
		const task = taskStore.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		});
		const journal = new TaskIngestionJournal(join(directory, "pending-ingestion.jsonl"));
		const largeBody = "tool output\n".repeat(100_000);
		journal.append({
			type: "input",
			taskId: task.id,
			source: { system: "compatibility-session", sessionId: "session-1", entryId: "user-1", kind: "user-message" },
			text: "repair the task store",
		});
		journal.append({
			type: "artifact",
			taskId: task.id,
			source: { system: "compatibility-session", sessionId: "session-1", entryId: "tool-1", kind: "tool-result" },
			artifactId: "tool-1",
			body: largeBody,
			mediaType: "text/plain; charset=utf-8",
			artifact: { toolCallId: "call-1", outcome: "failed" },
		});
		journal.append({
			type: "artifact",
			taskId: task.id,
			source: { system: "compatibility-session", sessionId: "session-1", entryId: "tool-2", kind: "tool-result" },
			artifactId: "tool-2",
			body: "cancelled tool output",
			mediaType: "text/plain; charset=utf-8",
			artifact: { toolCallId: "call-2", outcome: "aborted" },
		});

		expect(journal.reconcile(taskStore, artifactStore)).toBe(3);
		expect(journal.reconcile(taskStore, artifactStore)).toBe(0);
		const state = taskStore.getTask(task.id)!;
		expect(state.objective).toBe("repair the task store");
		expect(Object.values(state.artifacts)).toContainEqual(
			expect.objectContaining({ sizeBytes: Buffer.byteLength(largeBody), outcome: "failed" }),
		);
		expect(Object.values(state.artifacts)).toContainEqual(expect.objectContaining({ outcome: "aborted" }));
		taskStore.close();
	});
});
