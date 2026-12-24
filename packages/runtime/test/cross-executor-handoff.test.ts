import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EngineeringTaskSnapshot, SubtaskDelegationContract } from "../src/task-store.ts";
import { ExternalExecutorAdapter } from "../src/worker/external-executor.ts";
import { TaskHandoffCoordinator } from "../src/worker/handoff.ts";
import { LoopbackWorker } from "../src/worker/loopback.ts";
import type { WorkerHandoffPackage } from "../src/worker/protocol.ts";

describe("Plan 21: Cross-Executor Handoff & Durable Task Continuity", () => {
	let tempRoot: string;
	let mockCliPath: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "eng-cross-exec-"));

		// Create deterministic offline CLI fixture simulating opencode run
		mockCliPath = join(tempRoot, "mock-opencode.sh");
		const scriptContent = `#!/bin/sh
# Verify required pure mode is passed
for arg in "$@"; do
  if [ "$arg" = "--pure" ]; then
    FOUND_PURE=1
  fi
done

if [ -z "$FOUND_PURE" ]; then
  echo "Error: missing required --pure flag" >&2
  exit 1
fi

# Simulate output
echo '{"type":"message","content":"Simulated external agent run completed"}'
exit 0
`;
		writeFileSync(mockCliPath, scriptContent, { mode: 0o755 });
	});

	afterEach(() => {
		try {
			rmSync(tempRoot, { recursive: true, force: true });
		} catch {}
	});

	function createSampleHandoff(
		taskId: string,
		capabilities: ("filesystem.read" | "filesystem.write")[],
	): WorkerHandoffPackage {
		const snapshot: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: taskId,
			objective: "Implement cross-executor durable handoff",
			status: "active",
			workspace: { cwd: tempRoot },
			version: 1,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const contract: SubtaskDelegationContract = {
			objective: "Implement feature slice",
			authority: {
				capabilities,
			},
			expectedEvidence: ["test-results.json"],
		};

		return {
			protocolVersion: "1.0",
			taskId,
			snapshot,
			contract,
			artifacts: {},
		};
	}

	it("executes external executor in pure non-interactive mode and preserves task identity", async () => {
		const adapter = new ExternalExecutorAdapter({
			cliBinary: mockCliPath,
			workingDirectory: tempRoot,
		});

		const handoff = createSampleHandoff("task-ext-1", ["filesystem.read", "filesystem.write"]);
		const result = await adapter.execute(handoff);

		expect(result.subtaskId).toBe("task-ext-1");
		expect(result.status).toBe("completed");
		expect(result.artifacts.length).toBeGreaterThan(0);
		// Executor output is a claim, NOT delivery verification!
		expect(result.verifications).toEqual([]);
	});

	it("enforces timeout on external executor execution", async () => {
		// Mock CLI that hangs
		const hangCliPath = join(tempRoot, "mock-hang.sh");
		writeFileSync(hangCliPath, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });

		const adapter = new ExternalExecutorAdapter({
			cliBinary: hangCliPath,
			workingDirectory: tempRoot,
		});

		const handoff = createSampleHandoff("task-hang", ["filesystem.read"]);
		const result = await adapter.execute(handoff, { timeoutMs: 200 });

		expect(result.status).toBe("aborted");
		expect(result.reason).toContain("timed out");
	});

	it("enforces cancellation via AbortSignal", async () => {
		const slowCliPath = join(tempRoot, "mock-slow.sh");
		writeFileSync(slowCliPath, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });

		const adapter = new ExternalExecutorAdapter({
			cliBinary: slowCliPath,
			workingDirectory: tempRoot,
		});

		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);

		const handoff = createSampleHandoff("task-cancel", ["filesystem.read"]);
		const result = await adapter.execute(handoff, { signal: controller.signal });

		expect(result.status).toBe("aborted");
	});

	it("demonstrates seamless handoff from external executor to internal runtime with authority containment", async () => {
		const coordinator = new TaskHandoffCoordinator();
		const taskId = "task-cross-42";

		// 1. External executor executes Attempt 1
		const externalAdapter = new ExternalExecutorAdapter({
			cliBinary: mockCliPath,
			workingDirectory: tempRoot,
		});

		const handoff1 = createSampleHandoff(taskId, ["filesystem.read", "filesystem.write"]);
		const result1 = await coordinator.executeAttempt(handoff1, externalAdapter, "external:opencode", 1);

		expect(result1.status).toBe("completed");
		const state1 = coordinator.getAttemptState(taskId, 1);
		expect(state1?.status).toBe("completed");
		expect(state1?.executorName).toBe("external:opencode");

		// 2. Interruption or subsequent attempt continues with internal runtime LoopbackWorker (Attempt 2)
		const loopbackWorker = new LoopbackWorker(async (_handoff) => {
			return {
				status: "completed",
				artifacts: [
					{
						id: "art-final-commit",
						content: "Internal runtime verified candidate",
					},
				],
			};
		});

		// 3. Narrowed authority: next attempt only needs filesystem.read
		const narrowedContract: SubtaskDelegationContract = {
			objective: "Continue and finalize feature",
			authority: {
				capabilities: ["filesystem.read"],
			},
		};

		const result2 = await coordinator.handoffToNextExecutor({
			taskId,
			previousAttempt: 1,
			nextExecutor: loopbackWorker,
			nextExecutorName: "internal:loopback",
			contract: narrowedContract,
			handoffPackage: handoff1,
		});

		expect(result2.status).toBe("completed");
		const state2 = coordinator.getAttemptState(taskId, 2);
		expect(state2?.status).toBe("completed");
		expect(state2?.executorName).toBe("internal:loopback");
		expect(result2.artifacts[0].content).toBe("Internal runtime verified candidate");
	});

	it("forbids authority escalation during executor handoff", async () => {
		const coordinator = new TaskHandoffCoordinator();
		const taskId = "task-escalate";

		const handoff1 = createSampleHandoff(taskId, ["filesystem.read"]);

		const escalatedContract: SubtaskDelegationContract = {
			objective: "Attempt to illegally gain write capability",
			authority: {
				capabilities: ["filesystem.read", "filesystem.write"] as any,
			},
		};

		const loopbackWorker = new LoopbackWorker();

		await expect(
			coordinator.handoffToNextExecutor({
				taskId,
				previousAttempt: 1,
				nextExecutor: loopbackWorker,
				nextExecutorName: "internal:loopback",
				contract: escalatedContract,
				handoffPackage: handoff1,
			}),
		).rejects.toThrow(/Handoff authority escalation forbidden/);
	});

	it("fences old attempt and rejects stale settlement", async () => {
		const coordinator = new TaskHandoffCoordinator();
		const taskId = "task-stale";

		// Create a slow executor
		let completeSlow: () => void;
		const slowWorker: LoopbackWorker = new LoopbackWorker(() => {
			return new Promise((resolve) => {
				completeSlow = () => resolve({ status: "completed" });
			});
		});

		const handoff = createSampleHandoff(taskId, ["filesystem.read"]);

		// Start attempt 1 in background
		const attempt1Promise = coordinator.executeAttempt(handoff, slowWorker, "slow-executor", 1);

		// Immediately fence attempt 1
		coordinator.fenceAttempt(taskId, 1);

		// Now allow slow worker to finish
		completeSlow!();

		// Attempt 1 settlement must be rejected as stale
		await expect(attempt1Promise).rejects.toThrow(/Stale settlement rejected/);
	});
});
