import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	acceptWorkerResult,
	CURRENT_WORKER_PROTOCOL_VERSION,
	LoopbackWorker,
	type SubtaskDelegationContract,
	TaskStore,
	validateHandoffPackage,
	validateWorkerResult,
	validateWorkerTrust,
	verifyWorkerResultEvidence,
	type WorkerHandoffPackage,
	type WorkerResultPackage,
	WorktreeManager,
} from "../src/index.ts";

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

describe("Worker Protocol and Trust Model with Loopback Conformance", () => {
	it("serializes and deserializes handoff packages and executes clean loopback task", async () => {
		const dbDir = createTempDir("db-worker-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/tmp/workspace",
			sessionId: "session-p-1",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Run automated tests",
			authority: {
				capabilities: ["filesystem.read", "process.execute"],
			},
			expectedEvidence: ["test-results.json", "vitest-run"],
		};

		const subtask = store.delegateTask(parent.id, contract);

		const handoff: WorkerHandoffPackage = {
			protocolVersion: CURRENT_WORKER_PROTOCOL_VERSION,
			taskId: subtask.id,
			parentTaskId: parent.id,
			snapshot: subtask,
			contract,
			artifacts: {
				"config.json": { timeout: 3000 },
			},
		};

		// 1. Serialize handoff package
		const serialized = JSON.stringify(handoff);
		expect(typeof serialized).toBe("string");

		// 2. Deserialize and validate structure
		const deserialized = JSON.parse(serialized) as unknown;
		const validatedHandoff = validateHandoffPackage(deserialized);
		expect(validatedHandoff.taskId).toBe(subtask.id);
		expect(validatedHandoff.protocolVersion).toBe(CURRENT_WORKER_PROTOCOL_VERSION);
		expect(validatedHandoff.contract.expectedEvidence).toEqual(["test-results.json", "vitest-run"]);

		// 3. Execute with LoopbackWorker default handler (auto-fulfills expected evidence)
		const worker = new LoopbackWorker();
		const result = await worker.execute(validatedHandoff);

		expect(result.subtaskId).toBe(subtask.id);
		expect(result.status).toBe("completed");
		expect(result.artifacts.some((a) => a.id === "test-results.json")).toBe(true);
		expect(result.verifications.some((v) => v.evidenceId === "vitest-run" && v.passed)).toBe(true);

		store.close();
	});

	it("parent validates worker result and accepts only when expected evidence is satisfied", async () => {
		const dbDir = createTempDir("db-evidence-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/tmp/workspace",
			sessionId: "session-p-2",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Refactor core module and verify with unit tests",
			authority: { capabilities: ["filesystem.write"] },
			expectedEvidence: ["diff-artifact", "unit-test-evidence"],
		};

		const subtask = store.delegateTask(parent.id, contract);

		const handoff: WorkerHandoffPackage = {
			protocolVersion: "1.0",
			taskId: subtask.id,
			parentTaskId: parent.id,
			snapshot: subtask,
			contract,
			artifacts: {},
		};

		// Case A: Missing required evidence (diff-artifact missing)
		const missingEvidenceResult: WorkerResultPackage = {
			subtaskId: subtask.id,
			status: "completed",
			artifacts: [],
			verifications: [{ evidenceId: "unit-test-evidence", passed: true }],
		};
		const directVerification = verifyWorkerResultEvidence(contract, missingEvidenceResult);
		expect(directVerification.valid).toBe(false);
		expect(directVerification.missingEvidence).toEqual(["diff-artifact"]);

		const missingAcceptance = acceptWorkerResult(handoff, missingEvidenceResult);
		expect(missingAcceptance.accepted).toBe(false);
		expect(missingAcceptance.reason).toContain("Missing expected evidence: [diff-artifact]");

		// Case B: Required verification evidence failed
		const failedVerificationResult: WorkerResultPackage = {
			subtaskId: subtask.id,
			status: "completed",
			artifacts: [{ id: "diff-artifact", content: "+function refactored() {}" }],
			verifications: [{ evidenceId: "unit-test-evidence", passed: false }],
		};
		const failedAcceptance = acceptWorkerResult(handoff, failedVerificationResult);
		expect(failedAcceptance.accepted).toBe(false);
		expect(failedAcceptance.reason).toContain("Failed verification evidence: [unit-test-evidence]");

		// Case C: Worker reported failed status even if artifacts exist
		const workerFailedResult: WorkerResultPackage = {
			subtaskId: subtask.id,
			status: "failed",
			artifacts: [{ id: "diff-artifact", content: "+function refactored() {}" }],
			verifications: [{ evidenceId: "unit-test-evidence", passed: true }],
			reason: "Syntax error encountered during compile",
		};
		const workerFailedAcceptance = acceptWorkerResult(handoff, workerFailedResult);
		expect(workerFailedAcceptance.accepted).toBe(false);
		expect(workerFailedAcceptance.reason).toContain("Worker result status is 'failed'");

		// Case D: All expected evidence satisfied with passed verification -> ACCEPTED
		const validResult: WorkerResultPackage = {
			subtaskId: subtask.id,
			status: "completed",
			artifacts: [{ id: "diff-artifact", content: "+function refactored() {}", mediaType: "text/x-diff" }],
			verifications: [{ evidenceId: "unit-test-evidence", passed: true, details: { passedTests: 12 } }],
		};
		const validatedDirectly = validateWorkerResult(validResult);
		expect(validatedDirectly.subtaskId).toBe(subtask.id);

		const validAcceptance = acceptWorkerResult(handoff, validResult, { store });
		expect(validAcceptance.accepted).toBe(true);

		// Verify that artifacts and verifications were recorded in the parent's store for the subtask
		const subtaskSnapshot = store.getTask(subtask.id)!;
		expect(subtaskSnapshot.artifacts["diff-artifact"]).toBeDefined();
		expect(subtaskSnapshot.verifications["unit-test-evidence"]).toBeDefined();
		expect(subtaskSnapshot.verifications["unit-test-evidence"].passed).toBe(true);

		store.close();
	});

	it("lost worker / timeout failure mode propagates cancellation", async () => {
		const dbDir = createTempDir("db-timeout-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/tmp/workspace",
			sessionId: "session-p-3",
		});

		const subtask = store.delegateTask(parent.id, {
			objective: "Long-running simulation",
			authority: { capabilities: ["process.execute"] },
			expectedEvidence: ["simulation-report"],
		});

		const handoff: WorkerHandoffPackage = {
			protocolVersion: "1.0",
			taskId: subtask.id,
			parentTaskId: parent.id,
			snapshot: subtask,
			contract: subtask.subtaskContract!,
			artifacts: {},
		};

		let handlerAborted = false;
		// Worker with a slow/hanging handler
		const hangingWorker = new LoopbackWorker(async (_h, signal) => {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(resolve, 1000);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					handlerAborted = true;
					reject(new Error("Aborted by signal"));
				});
			});
			return undefined;
		});

		// 1. Execute with timeoutMs
		const result = await hangingWorker.execute(handoff, { timeoutMs: 30 });

		// Assert timeout caught, status set to aborted, and cancellation propagated to handler
		expect(result.status).toBe("aborted");
		expect(result.reason).toContain("Worker execution timed out after 30ms");
		expect(handlerAborted).toBe(true);

		// 2. Parent propagates cancellation to TaskStore
		store.cancelTask(subtask.id, result.reason);
		const abortedTask = store.getTask(subtask.id)!;
		expect(abortedTask.status).toBe("aborted");

		// 3. Test explicit parent cancellation via AbortSignal
		let parentSignalAborted = false;
		const cancellableWorker = new LoopbackWorker(async (_h, signal) => {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(resolve, 1000);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					parentSignalAborted = true;
					reject(new Error("Aborted by parent signal"));
				});
			});
			return undefined;
		});

		const parentController = new AbortController();
		const executionPromise = cancellableWorker.execute(handoff, { signal: parentController.signal });

		// Abort from parent
		parentController.abort(new Error("Parent task was interrupted by user"));
		const cancelResult = await executionPromise;

		expect(cancelResult.status).toBe("aborted");
		expect(parentSignalAborted).toBe(true);

		store.close();
	});

	it("rejects version skew, invalid handoff packages, and hostile capability escalation", async () => {
		const dbDir = createTempDir("db-skew-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/tmp/workspace",
			sessionId: "session-p-4",
		});

		const subtask = store.delegateTask(parent.id, {
			objective: "Safe readonly inspection",
			authority: { capabilities: ["filesystem.read"] },
		});

		const validHandoff: WorkerHandoffPackage = {
			protocolVersion: "1.0",
			taskId: subtask.id,
			parentTaskId: parent.id,
			snapshot: subtask,
			contract: subtask.subtaskContract!,
			artifacts: {},
		};

		const worker = new LoopbackWorker();

		// 1. Version skew: major version mismatch "2.0"
		const skewedHandoff = { ...validHandoff, protocolVersion: "2.0" };
		expect(() => validateHandoffPackage(skewedHandoff)).toThrow(/Protocol version skew/);
		await expect(worker.execute(skewedHandoff as unknown as WorkerHandoffPackage)).rejects.toThrow(
			/Protocol version skew/,
		);

		// 2. Invalid handoff packages: missing required properties
		expect(() => validateHandoffPackage(null)).toThrow(/expected an object/);
		expect(() => validateHandoffPackage({ protocolVersion: "1.0", taskId: "" })).toThrow(/missing or empty taskId/);
		expect(() => validateHandoffPackage({ protocolVersion: "1.0", taskId: "task-1", snapshot: {} })).toThrow(
			/invalid snapshot schema/,
		);
		expect(() =>
			validateHandoffPackage({
				protocolVersion: "1.0",
				taskId: "task-1",
				snapshot: subtask,
				contract: {},
			}),
		).toThrow(/contract missing authority capabilities/);

		// 3. Hostile worker: monotonic capability grant violation
		// Parent only granted ["filesystem.read"]. Subtask requests ["filesystem.read", "network.request"].
		const hostileHandoff: WorkerHandoffPackage = {
			...validHandoff,
			contract: {
				...validHandoff.contract,
				authority: {
					capabilities: ["filesystem.read", "network.request"],
				},
			},
		};

		expect(() => validateWorkerTrust(hostileHandoff, new Set(["filesystem.read"]))).toThrow(
			/monotonic grant containment failure/,
		);

		store.close();
	});

	it("worker result verifications are untrusted claims and rejected when trusted verification is required for merge", async () => {
		const dbDir = createTempDir("db-worker-trust-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));
		const parentWorkspace = createTempDir("ws-parent-");
		writeFileSync(join(parentWorkspace, "file.txt"), "original", "utf8");

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-trust-1",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Implement change with verification",
			authority: { capabilities: ["filesystem.write"] },
			expectedEvidence: ["diff-art", "test-ver"],
		};
		const subtask = store.delegateTask(parent.id, contract);
		const handoff: WorkerHandoffPackage = {
			protocolVersion: "1.0",
			taskId: subtask.id,
			parentTaskId: parent.id,
			snapshot: subtask,
			contract,
			artifacts: {},
		};

		const workerResult: WorkerResultPackage = {
			subtaskId: subtask.id,
			status: "completed",
			artifacts: [{ id: "diff-art", content: "+updated" }],
			verifications: [{ evidenceId: "test-ver", passed: true }],
		};

		// Accept worker result
		const accept = acceptWorkerResult(handoff, workerResult, { store });
		expect(accept.accepted).toBe(true);

		// Verification in store is marked as untrusted worker-claim
		const recorded = store.getTask(subtask.id)!.verifications["test-ver"];
		expect(recorded).toBeDefined();
		expect(recorded.trusted).toBe(false);
		expect(recorded.source).toBe("worker-claim");

		// Worktree setup
		const worktreeManager = new WorktreeManager();
		const worktreePath = await worktreeManager.createIsolatedWorkspace(parentWorkspace, subtask.id);
		temporaryDirectories.push(worktreePath);
		writeFileSync(join(worktreePath, "file.txt"), "updated", "utf8");

		// Merge with requireTrustedVerification: true must be rejected
		const mergeReq = {
			subtaskId: subtask.id,
			parentTaskId: parent.id,
			worktreePath,
			parentWorkspacePath: parentWorkspace,
			diffArtifactId: "diff-art",
			verificationEvidenceId: "test-ver",
			requireTrustedVerification: true,
		};
		const rejected = await worktreeManager.mergeSubtask(mergeReq, store);
		expect(rejected.approved).toBe(false);
		expect(rejected.merged).toBe(false);
		expect(rejected.reason).toContain("Worker-returned booleans are claims, not trusted verification evidence");

		// But when trusted verification is provided, merge succeeds
		store.recordVerification(subtask.id, "trusted-ver", {
			passed: true,
			trusted: true,
			source: "verification-runner",
		});
		const approved = await worktreeManager.mergeSubtask(
			{ ...mergeReq, verificationEvidenceId: "trusted-ver" },
			store,
		);
		expect(approved.approved).toBe(true);
		expect(approved.merged).toBe(true);

		store.close();
	});
});
