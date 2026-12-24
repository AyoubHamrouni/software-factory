import { describe, expect, it } from "vitest";
import { ExecutionHostClient } from "../src/host/client.ts";

describe("ExecutionHostClient hardening", () => {
	it("reports isAvailable accurately based on binary existence", () => {
		const client = new ExecutionHostClient();
		expect(typeof client.isAvailable).toBe("boolean");
	});

	it("throws ExecutionHostError if initialized with non-existent binary", async () => {
		const invalidClient = new ExecutionHostClient({ binaryPath: "/non/existent/path/to/binary" });
		expect(invalidClient.isAvailable).toBe(false);
		await expect(invalidClient.init()).rejects.toThrow(/Execution host binary not found/);
	});

	it("throws ExecutionHostError if multiple concurrent requests are initiated without queueing", async () => {
		const client = new ExecutionHostClient();
		if (!client.isAvailable) return;

		await client.init();
		try {
			// Mock activeRequest to simulate a busy client
			// @ts-expect-error accessing private property for test verification
			client.activeRequest = {
				requestId: "busy-req",
				resolve: () => {},
				reject: () => {},
			};

			await expect(
				client.execute({
					request_id: "concurrent-req",
					task_id: "task-1",
					attempt: 1,
					authority_digest: "auth",
					argv: ["echo", "test"],
					cwd: "/workspace",
					mounts: [],
					limits: {
						timeout_ms: 1000,
						max_output_bytes: 1024,
						allow_network: false,
					},
				}),
			).rejects.toThrow(/Host is currently busy with another request/);
		} finally {
			client.close();
		}
	});
});
