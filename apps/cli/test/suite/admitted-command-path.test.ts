import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CapabilityGrant,
	CapabilityPolicy,
	EngineeringRuntimeSession,
	ExecutionGateway,
} from "@engineering-runtime/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { executeAdmittedBash, executeBashWithOperations } from "../../src/core/bash-executor.ts";
import { createLocalBashOperations } from "../../src/core/tools/bash.ts";

describe("Admitted Command Path", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup failures
			}
		}
	});

	it("admits ls inside the workspace and denies commands attempting path escape via .. outside the workspace root", async () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "admitted-cmd-test1-"));
		tempDirs.push(workspaceRoot);
		writeFileSync(join(workspaceRoot, "sample.txt"), "hello world");

		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-test-1",
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
			filesystemScope: {
				workspaceRoot,
			},
			processScope: {
				allowedCommands: ["ls", "cd", "cat"],
			},
		};
		const gateway = new ExecutionGateway(policy, grant);
		const operations = createLocalBashOperations();

		// 1. Admits ls inside the workspace
		const admittedResult = await executeAdmittedBash("ls", workspaceRoot, operations, {
			gateway,
			workspaceRoot,
		});
		expect(admittedResult.exitCode).toBe(0);
		expect(admittedResult.cancelled).toBe(false);
		expect(admittedResult.output).toContain("sample.txt");

		// 2. Denies command with .. escaping workspace root
		await expect(
			executeAdmittedBash("ls ..", workspaceRoot, operations, {
				gateway,
				workspaceRoot,
			}),
		).rejects.toThrow(/escapes workspace root/i);

		// 3. Denies cd .. escaping workspace root
		await expect(
			executeAdmittedBash("cd ..", workspaceRoot, operations, {
				gateway,
				workspaceRoot,
			}),
		).rejects.toThrow(/escapes workspace root/i);

		// 4. Denies command targeting outside paths with .. traversal
		await expect(
			executeAdmittedBash("cat ../outside.txt", workspaceRoot, operations, {
				gateway,
				workspaceRoot,
			}),
		).rejects.toThrow(/escapes workspace root/i);

		// 5. Denies execution if working directory is outside workspace root
		await expect(
			executeAdmittedBash("ls", tmpdir(), operations, {
				gateway,
				workspaceRoot,
			}),
		).rejects.toThrow(/outside workspace root/i);
	});

	it("kills a runaway command at the time limit (e.g. sleep 10 with 200ms timeout) and records cancellation / timeout in the runtime task store (TaskRunDecision)", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "admitted-cmd-test2-"));
		tempDirs.push(tempDir);

		const runtimeSession = await EngineeringRuntimeSession.open({
			databasePath: join(tempDir, "tasks.sqlite"),
			artifactDirectory: join(tempDir, "artifacts"),
			journalPath: join(tempDir, "pending.jsonl"),
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: tempDir,
				sessionId: "session-timeout-test",
			},
		});

		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: runtimeSession.taskId,
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
			filesystemScope: {
				workspaceRoot: tempDir,
			},
			processScope: {
				allowedCommands: ["sleep"],
			},
		};
		const gateway = new ExecutionGateway(policy, grant);
		const operations = createLocalBashOperations();

		const start = Date.now();
		const result = await executeAdmittedBash("sleep 10", tempDir, operations, {
			gateway,
			workspaceRoot: tempDir,
			timeoutMs: 200,
			runtimeSession,
			taskId: runtimeSession.taskId,
			runId: "run-sleep-timeout",
		});
		const elapsed = Date.now() - start;

		// Process tree was terminated at timeoutMs limit (well before 10s)
		expect(elapsed).toBeLessThan(5000);
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();

		// TaskRunDecision is durably recorded in the runtime task store
		const snapshot = runtimeSession.snapshot();
		const decisions = Object.values(snapshot.runDecisions);
		expect(decisions.length).toBeGreaterThanOrEqual(1);

		const timeoutDecision = decisions.find((d) => d.runId === "run-sleep-timeout");
		expect(timeoutDecision).toBeDefined();
		expect(timeoutDecision?.kind).toBe("cancellation");
		expect(timeoutDecision?.decision).toBe("cancelled");
		expect(timeoutDecision?.reason).toContain("timed out after 200ms");

		runtimeSession.close();
	});

	it("falls back safely to normal execution when no gateway is provided", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "admitted-cmd-test3-"));
		tempDirs.push(tempDir);
		const operations = createLocalBashOperations();

		// 1. Calling executeAdmittedBash with no gateway falls back to normal execution
		const result1 = await executeAdmittedBash("echo 'fallback test 1'", tempDir, operations);
		expect(result1.exitCode).toBe(0);
		expect(result1.cancelled).toBe(false);
		expect(result1.output.trim()).toBe("fallback test 1");

		// 2. Calling executeBashWithOperations with no gateway or options
		const result2 = await executeBashWithOperations("echo 'fallback test 2'", tempDir, operations);
		expect(result2.exitCode).toBe(0);
		expect(result2.cancelled).toBe(false);
		expect(result2.output.trim()).toBe("fallback test 2");

		// 3. Calling with options object without gateway falls back safely
		const result3 = await executeBashWithOperations("echo 'fallback test 3'", tempDir, operations, {
			workspaceRoot: tempDir,
		});
		expect(result3.exitCode).toBe(0);
		expect(result3.cancelled).toBe(false);
		expect(result3.output.trim()).toBe("fallback test 3");
	});
});
