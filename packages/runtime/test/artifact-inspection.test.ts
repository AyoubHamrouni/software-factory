import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";

const temporaryDirectories: string[] = [];

function createStore(): ArtifactStore {
	const directory = mkdtempSync(join(tmpdir(), "artifact-inspection-test-"));
	temporaryDirectories.push(directory);
	return new ArtifactStore(directory);
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("ArtifactStore Bounded Inspection & Grep Pushdown", () => {
	it("inspects bounded line slices without loading entire file into context", async () => {
		const store = createStore();
		const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: message log payload`);
		const ref = store.putText(lines.join("\n"));

		// Inspect lines 101 to 105 (offset=101, limit=5)
		const slice = await store.inspect(ref, { offset: 101, limit: 5 });

		expect(slice.sha256).toBe(ref.sha256);
		expect(slice.totalLines).toBe(500);
		expect(slice.offset).toBe(101);
		expect(slice.limit).toBe(5);
		expect(slice.returnedLines).toBe(5);
		expect(slice.hasMore).toBe(true);
		expect(slice.lines).toEqual([
			"Line 101: message log payload",
			"Line 102: message log payload",
			"Line 103: message log payload",
			"Line 104: message log payload",
			"Line 105: message log payload",
		]);
		expect(slice.content).toBe(slice.lines.join("\n"));
	});

	it("filters lines with grep and returns match counts", async () => {
		const store = createStore();
		const log = [
			"INFO: application booted successfully",
			"DEBUG: loaded 5 modules",
			"ERROR: connection timeout to database at 10.0.0.1",
			"INFO: retrying connection...",
			"ERROR: database failed authentication",
			"INFO: shutdown initiated",
		].join("\n");

		const ref = store.putText(log);

		// Grep for ERROR
		const errorSlice = await store.inspect(ref, { grep: "ERROR" });

		expect(errorSlice.totalLines).toBe(6);
		expect(errorSlice.matchedLines).toBe(2);
		expect(errorSlice.returnedLines).toBe(2);
		expect(errorSlice.lines).toEqual([
			"ERROR: connection timeout to database at 10.0.0.1",
			"ERROR: database failed authentication",
		]);
	});

	it("supports string sha256 parameter and pagination", async () => {
		const store = createStore();
		const lines = Array.from({ length: 20 }, (_, i) => `Entry ${i + 1}`);
		const ref = store.putText(lines.join("\n"));

		// Query by string sha256 directly
		const page1 = await store.inspect(ref.sha256, { offset: 1, limit: 10 });
		expect(page1.returnedLines).toBe(10);
		expect(page1.hasMore).toBe(true);

		const page2 = await store.inspect(ref.sha256, { offset: 11, limit: 10 });
		expect(page2.returnedLines).toBe(10);
		expect(page2.hasMore).toBe(false);
		expect(page2.lines[0]).toBe("Entry 11");
		expect(page2.lines[9]).toBe("Entry 20");
	});

	it("throws helpful error when inspecting nonexistent artifact", async () => {
		const store = createStore();
		await expect(store.inspect("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")).rejects.toThrow(
			/not found/,
		);
	});
});
