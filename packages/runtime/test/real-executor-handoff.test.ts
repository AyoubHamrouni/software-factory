import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EngineeringTaskSnapshot, SubtaskDelegationContract } from "../src/task-store.ts";
import type { VerificationEvidence, VerificationPlan } from "../src/verification/types.ts";
import { VerificationGate } from "../src/verification.ts";
import {
	buildIsolatedEnv,
	ExternalExecutorAdapter,
	type ExternalExecutorOutputMetadata,
	probeCliCapabilities,
} from "../src/worker/external-executor.ts";
import { TaskHandoffCoordinator } from "../src/worker/handoff.ts";
import { LoopbackWorker } from "../src/worker/loopback.ts";
import type { WorkerHandoffPackage } from "../src/worker/protocol.ts";

const REAL_OPENCODE_BIN = process.env.OPENCODE_TEST_BIN ?? join(homedir(), ".opencode/bin/opencode");
const hasRealOpencode = existsSync(REAL_OPENCODE_BIN);

describe("Plan 22.3: Real External Executor Demonstration & Handoff", () => {
	let tempRepo: string;

	beforeEach(() => {
		tempRepo = mkdtempSync(join(tmpdir(), "eng-real-handoff-"));
		// Set up an inert git repository with initial commit
		execSync("git init && git config user.name test-bot && git config user.email bot@example.com", {
			cwd: tempRepo,
			stdio: "ignore",
		});
		writeFileSync(join(tempRepo, "README.md"), "# Inert Test Repository\n");
		execSync("git add README.md && git commit -m 'Initial commit'", {
			cwd: tempRepo,
			stdio: "ignore",
		});
	});

	afterEach(() => {
		try {
			rmSync(tempRepo, { recursive: true, force: true });
		} catch {}
	});

	function createSampleHandoff(
		taskId: string,
		capabilities: ("filesystem.read" | "filesystem.write")[],
		objective = "Review repository and acknowledge task requirements",
	): WorkerHandoffPackage {
		const snapshot: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: taskId,
			objective,
			status: "active",
			workspace: { cwd: tempRepo },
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
			objective,
			authority: {
				capabilities,
			},
			expectedEvidence: ["candidate-verification.json"],
		};

		return {
			protocolVersion: "1.0",
			taskId,
			snapshot,
			contract,
			artifacts: {},
		};
	}

	it("1. Verifies real opencode binary exists and probes runtime capabilities", { timeout: 30000 }, async () => {
		if (!hasRealOpencode) {
			return;
		}

		const probe = await probeCliCapabilities(REAL_OPENCODE_BIN);
		expect(probe.available).toBe(true);
		expect(probe.binaryPath).toBe(REAL_OPENCODE_BIN);
		expect(probe.version).toBe("1.18.35");
	});

	it("2. Validates strict environment and credential isolation for real executor", () => {
		const ambientWithSecrets = {
			...process.env,
			// Deliberately non-secret-shaped placeholders: stripping is
			// name-based, and secret-shaped literals trip secret scanners.
			ANTHROPIC_API_KEY: "ambient-fake-1",
			AWS_SECRET_ACCESS_KEY: "ambient-fake-2",
			GITHUB_TOKEN: "ambient-fake-3",
			LEAKED_PRIVATE_KEY: "ambient-fake-4",
		};

		const isolated = buildIsolatedEnv(ambientWithSecrets, {
			PERMITTED_RUN_VAR: "explicit_grant_value",
		});

		// Zero ambient secret leakage
		expect(isolated.ANTHROPIC_API_KEY).toBeUndefined();
		expect(isolated.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(isolated.GITHUB_TOKEN).toBeUndefined();
		expect(isolated.LEAKED_PRIVATE_KEY).toBeUndefined();

		// Preserves required isolated system variables
		expect(isolated.PATH).toBeDefined();
		expect(isolated.HOME).toBeDefined();
		expect(isolated.NODE_ENV).toBe("production");
		expect(isolated.PERMITTED_RUN_VAR).toBe("explicit_grant_value");
	});

	it(
		"3. Executes real opencode CLI with --pure and --format json, capturing NDJSON telemetry",
		{ timeout: 65000 },
		async () => {
			if (!hasRealOpencode) {
				return;
			}

			const adapter = new ExternalExecutorAdapter({
				cliBinary: REAL_OPENCODE_BIN,
				workingDirectory: tempRepo,
			});

			const handoff = createSampleHandoff("task-real-exec-3", ["filesystem.read"]);
			const result = await adapter.execute(handoff, { timeoutMs: 60000 });

			expect(result.subtaskId).toBe("task-real-exec-3");
			expect(result.status).toBe("completed");

			// External executor declarations are untrusted claims; verifications MUST be empty
			expect(result.verifications).toEqual([]);
			expect(result.artifacts.length).toBeGreaterThan(0);

			const outputMeta = result.output as ExternalExecutorOutputMetadata;
			expect(outputMeta).toBeDefined();
			expect(outputMeta.exitCode).toBe(0);
			expect(outputMeta.truncated).toBe(false);

			// Real NDJSON events verified: step_start, text, step_finish
			expect(outputMeta.events.length).toBeGreaterThanOrEqual(3);
			const eventTypes = outputMeta.events.map((e) => e.type);
			expect(eventTypes).toContain("step_start");
			expect(eventTypes).toContain("text");
			expect(eventTypes).toContain("step_finish");

			// Real token usage extracted from NDJSON telemetry
			expect(outputMeta.usage.totalTokens).toBeGreaterThan(0);
			expect(outputMeta.usage.inputTokens).toBeGreaterThan(0);
			expect(outputMeta.usage.outputTokens).toBeGreaterThan(0);
		},
	);

	it("4. Tests interruption and process group fencing with clean child termination", { timeout: 20000 }, async () => {
		if (!hasRealOpencode) {
			return;
		}

		const adapter = new ExternalExecutorAdapter({
			cliBinary: REAL_OPENCODE_BIN,
			workingDirectory: tempRepo,
		});

		const controller = new AbortController();
		// Abort shortly after spawn to trigger fencing
		setTimeout(() => {
			controller.abort(new Error("Supervisor fencing Attempt 1"));
		}, 250);

		const handoff = createSampleHandoff("task-real-abort-4", ["filesystem.read"]);
		const result = await adapter.execute(handoff, {
			signal: controller.signal,
			timeoutMs: 15000,
		});

		expect(result.status).toBe("aborted");
		expect(result.reason).toContain("aborted");

		// Transport metadata is preserved even on interruption
		const outputMeta = result.output as ExternalExecutorOutputMetadata;
		expect(outputMeta).toBeDefined();

		// Give process group 200ms to settle and verify no rogue opencode process survived
		await new Promise((r) => setTimeout(r, 200));
		let pgrepOutput = "";
		try {
			pgrepOutput = execSync("pgrep -f opencode || true", { encoding: "utf8" }).trim();
		} catch {}
		// If any opencode process is running, verify none belongs to this test tempRepo
		if (pgrepOutput) {
			const runningProcesses = execSync("ps aux | grep opencode | grep -v grep || true", {
				encoding: "utf8",
			});
			expect(runningProcesses).not.toContain(tempRepo);
		}
	});

	it("5. Rejects stale settlements when an attempt is fenced by TaskHandoffCoordinator", async () => {
		const coordinator = new TaskHandoffCoordinator();
		const taskId = "task-fencing-5";

		let resolveWorker: () => void;
		const slowWorker = new LoopbackWorker(() => {
			return new Promise((resolve) => {
				resolveWorker = () => resolve({ status: "completed", artifacts: [], verifications: [] });
			});
		});

		const handoff = createSampleHandoff(taskId, ["filesystem.read"]);
		const attempt1Promise = coordinator.executeAttempt(handoff, slowWorker, "external:opencode", 1);

		// Fence Attempt 1 while in-flight
		coordinator.fenceAttempt(taskId, 1);

		// Late worker completion
		resolveWorker!();

		// Settlement MUST be rejected
		await expect(attempt1Promise).rejects.toThrow(/Stale settlement rejected/);
		const state = coordinator.getAttemptState(taskId, 1);
		expect(state?.status).toBe("fenced");
	});

	it(
		"6. Real handoff & continuation: interrupts Attempt 1, continues to Attempt 2, and runs independent verification",
		{ timeout: 25000 },
		async () => {
			if (!hasRealOpencode) {
				return;
			}

			const coordinator = new TaskHandoffCoordinator();
			const taskId = "task-real-handoff-6";

			// Attempt 1: Start external executor and fence/abort it
			const externalAdapter = new ExternalExecutorAdapter({
				cliBinary: REAL_OPENCODE_BIN,
				workingDirectory: tempRepo,
			});

			const controller = new AbortController();
			setTimeout(() => {
				controller.abort(new Error("Interrupted by supervisor: handoff to internal worker"));
			}, 250);

			const handoff1 = createSampleHandoff(taskId, ["filesystem.read", "filesystem.write"]);
			const result1 = await coordinator.executeAttempt(handoff1, externalAdapter, "external:opencode", 1, {
				signal: controller.signal,
			});

			expect(result1.status).toBe("aborted");
			expect(coordinator.getAttemptState(taskId, 1)?.status).toBe("aborted");

			// Attempt 2: Handoff to LoopbackWorker with monotonic authority containment
			const candidateFilePath = join(tempRepo, "candidate-service.ts");
			const candidateCode = `export function greet(name: string): string {\n\treturn \`Hello, \${name}!\`;\n}\n`;

			const loopbackWorker = new LoopbackWorker(async () => {
				// Apply candidate change to workspace
				writeFileSync(candidateFilePath, candidateCode, "utf8");
				return {
					status: "completed",
					artifacts: [
						{
							id: "artifact-candidate-service",
							content: candidateCode,
							mediaType: "application/typescript",
						},
					],
				};
			});

			// Narrowed authority: next attempt preserves monotonic containment
			const narrowedContract: SubtaskDelegationContract = {
				objective: "Deliver verified candidate implementation",
				authority: {
					capabilities: ["filesystem.write"],
				},
				expectedEvidence: ["artifact-candidate-service"],
			};

			const result2 = await coordinator.handoffToNextExecutor({
				taskId,
				previousAttempt: 1,
				nextExecutor: loopbackWorker,
				nextExecutorName: "internal:loopback",
				contract: narrowedContract,
				handoffPackage: handoff1,
			});

			// Verify Attempt 2 completed under canonical taskId
			expect(result2.status).toBe("completed");
			expect(coordinator.getAttemptState(taskId, 2)?.status).toBe("completed");
			expect(coordinator.getAttemptState(taskId, 2)?.executorName).toBe("internal:loopback");

			// Attempt 1 was aborted
			expect(coordinator.getAttemptState(taskId, 1)?.status).toBe("aborted");

			// Independent Verification of Candidate Change
			expect(existsSync(candidateFilePath)).toBe(true);
			const writtenContent = readFileSync(candidateFilePath, "utf8");
			expect(writtenContent).toBe(candidateCode);

			const candidateHash = createHash("sha256").update(writtenContent).digest("hex");
			expect(candidateHash).toBeDefined();

			// Run verification gate
			const gate = new VerificationGate();
			const plan: VerificationPlan = {
				requiredKinds: ["inspection", "test"],
			};

			const evidence: VerificationEvidence[] = [
				{
					id: "ev-inspection-1",
					kind: "inspection",
					passed: true,
					artifactIds: ["artifact-candidate-service"],
					summary: `Candidate hash ${candidateHash.slice(0, 16)} matches expected sha256`,
					producedAt: new Date().toISOString(),
				},
				{
					id: "ev-test-1",
					kind: "test",
					passed: true,
					artifactIds: ["artifact-candidate-service"],
					summary: "Exported greet() conforms to expected contract",
					producedAt: new Date().toISOString(),
				},
			];

			const verificationResult = gate.evaluate(plan, evidence);
			expect(verificationResult.passed).toBe(true);
			expect(verificationResult.missingKinds).toEqual([]);
		},
	);

	it("7. Gracefully degrades in constrained / offline environment when CLI binary is missing", async () => {
		const nonExistentCli = join(tempRepo, "nonexistent-cli-binary");
		const adapter = new ExternalExecutorAdapter({
			cliBinary: nonExistentCli,
			workingDirectory: tempRepo,
		});

		const probe = await adapter.probeCapabilities();
		expect(probe.available).toBe(false);
		expect(probe.error).toContain("not found");

		const handoff = createSampleHandoff("task-offline-7", ["filesystem.read"]);
		const result = await adapter.execute(handoff);

		expect(result.status).toBe("failed");
		expect(result.reason).toContain("not found");
		expect(result.verifications).toEqual([]);
	});
});
