import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EngineeringRuntimeSession } from "../src/engineering-runtime-session.ts";
import { ProjectStore } from "../src/project/store.ts";
import { assessMilestone } from "../src/verification/assessment.ts";

const temporaryDirectories: string[] = [];

function paths() {
	const root = mkdtempSync(join(tmpdir(), "engineering-runtime-session-"));
	temporaryDirectories.push(root);
	return {
		databasePath: join(root, "tasks.sqlite"),
		artifactDirectory: join(root, "artifacts"),
		journalPath: join(root, "pending.jsonl"),
	};
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("EngineeringRuntimeSession", () => {
	it("keeps task identity stable across a live close and reopen", async () => {
		const storage = paths();
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		};
		const first = await EngineeringRuntimeSession.open({ ...storage, attachment });
		const taskId = first.taskId;
		first.close();

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment });
		expect(resumed.taskId).toBe(taskId);
		expect(resumed.snapshot().sessions).toEqual([attachment]);
		resumed.close();
	});

	it("reconciles compatibility writes that fail after the transcript was persisted", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "session-1",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();
		runtime.recordCompatibilityInput(
			{ system: "compatibility-session", sessionId: "session-1", entryId: "input-1", kind: "user-message" },
			"repair restart",
		);
		runtime.recordCompatibilityAssistant(
			{
				system: "compatibility-session",
				sessionId: "session-1",
				entryId: "assistant-1",
				kind: "assistant-message",
				runId: "run-1",
			},
			"I repaired the restart path.",
		);
		runtime.recordCompatibilityToolResult(
			{
				system: "compatibility-session",
				sessionId: "session-1",
				entryId: "tool-1",
				kind: "tool-result",
				runId: "run-1",
				toolCallId: "call-1",
				toolName: "bash",
			},
			"large output\n".repeat(10_000),
			{ outcome: "failed" },
		);
		runtime.recordCompatibilityToolResult(
			{
				system: "compatibility-session",
				sessionId: "session-1",
				entryId: "tool-2",
				kind: "tool-result",
				runId: "run-1",
				toolCallId: "call-2",
				toolName: "bash",
			},
			"cancelled output",
			{ outcome: "aborted" },
		);
		runtime.recordCompatibilityRunSettlement("run-1", "failed", {
			system: "compatibility-session",
			sessionId: "session-1",
			entryId: "run:run-1",
			kind: "run-settlement",
		});

		expect(warnings).toEqual(["input", "context-observation", "artifact", "artifact", "run-settlement"]);
		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		const snapshot = resumed.snapshot();
		expect(snapshot.objective).toBe("repair restart");
		expect(snapshot.context.map(({ role, text }) => ({ role, text }))).toEqual([
			{ role: "user", text: "repair restart" },
			{ role: "assistant", text: "I repaired the restart path." },
		]);
		expect(snapshot.runs).toEqual({ "run-1": "failed" });
		expect(Object.values(snapshot.artifacts)).toContainEqual(
			expect.objectContaining({
				outcome: "failed",
				source: expect.objectContaining({ toolCallId: "call-1" }),
			}),
		);
		expect(Object.values(snapshot.artifacts)).toContainEqual(
			expect.objectContaining({
				outcome: "aborted",
				source: expect.objectContaining({ toolCallId: "call-2" }),
			}),
		);
		resumed.close();
	});

	it("creates explicit task lineage for a forked runtime", async () => {
		const storage = paths();
		const parent = await EngineeringRuntimeSession.open({
			...storage,
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "parent-session",
			},
		});
		const child = await EngineeringRuntimeSession.open({
			...storage,
			parentTaskId: parent.taskId,
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "child-session",
			},
		});

		expect(child.taskId).not.toBe(parent.taskId);
		expect(child.snapshot().parentTaskId).toBe(parent.taskId);
		parent.recordCompatibilityInput(
			{ system: "compatibility-session", sessionId: "parent-session", entryId: "input-1", kind: "user-message" },
			"repair the runtime",
		);
		const continued = await EngineeringRuntimeSession.open({
			...storage,
			parentTaskId: parent.taskId,
			attachment: { kind: "compatibility-transcript", workspaceCwd: "/workspace", sessionId: "child-with-context" },
		});
		expect(continued.snapshot().observations).toContainEqual(
			expect.objectContaining({ id: "input-1", kind: "user-input" }),
		);
		expect(continued.snapshot().context).toEqual([]);
		continued.close();
		child.close();
		parent.close();
	});

	it("reconciles execution evidence without changing the settled tool result", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "execution-session",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();

		expect(() =>
			runtime.recordExecution("call-1", {
				runId: "run-1",
				toolName: "bash",
				capability: "process.execute",
				status: "completed",
			}),
		).not.toThrow();
		expect(warnings).toEqual(["execution"]);

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		expect(resumed.snapshot().executions).toEqual({
			"call-1": expect.objectContaining({ status: "completed", runId: "run-1" }),
		});
		resumed.close();
	});

	it("lets machine-verifiable evidence decide terminal task state", async () => {
		const runtime = await EngineeringRuntimeSession.open({
			...paths(),
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "verification-session",
			},
		});
		const evidence = {
			id: "test-run-1",
			kind: "test" as const,
			passed: true,
			artifactIds: ["test-log"],
			summary: "unit tests passed",
			producedAt: new Date(0).toISOString(),
		};

		expect(runtime.verifyAndSettle({ requiredKinds: ["test"] }, [evidence]).passed).toBe(true);
		expect(runtime.snapshot()).toMatchObject({
			status: "completed",
			verifications: { "test-run-1": evidence },
		});
		runtime.close();
	});

	it("defers a compaction record when the store is unavailable", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "compaction-session",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();
		expect(() =>
			runtime.recordCompaction({
				id: "compaction:entry-1",
				summary: "s",
				inputObservationIds: ["obs-1"],
				producer: "cli-agent-session",
				producerVersion: "0.0.3",
				source: { system: "compatibility-session", sessionId: "s", entryId: "entry-1", kind: "compaction" },
			}),
		).not.toThrow();
		expect(warnings).toEqual(["compaction"]);

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		expect(resumed.snapshot().compactions["compaction:entry-1"]).toMatchObject({
			summary: "s",
			inputObservationIds: ["obs-1"],
		});
		resumed.close();
	});

	it("defers a run decision record when the store is unavailable", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "run-decision-session",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();
		expect(() =>
			runtime.recordRunDecision({
				id: "run-decision:run-1:retry",
				runId: "run-1",
				kind: "retry",
				decision: "scheduled",
				source: { system: "compatibility-session", sessionId: "s", entryId: "run:run-1", kind: "run-decision" },
			}),
		).not.toThrow();
		expect(warnings).toEqual(["run-decision"]);

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		expect(resumed.snapshot().runDecisions["run-decision:run-1:retry"]).toMatchObject({
			runId: "run-1",
			kind: "retry",
			decision: "scheduled",
		});
		resumed.close();
	});

	it("defers an extension observation record when the store is unavailable", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "extension-session",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();
		expect(() =>
			runtime.recordExtensionObservation({
				id: "ext-obs-1",
				extension: "test-extension",
				scope: "context",
				content: [{ type: "text", text: "extension context" }],
				source: {
					system: "compatibility-session",
					sessionId: "s",
					entryId: "ext-1",
					kind: "extension-observation",
				},
			}),
		).not.toThrow();
		expect(warnings).toEqual(["extension-observation"]);

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		expect(resumed.snapshot().extensionObservations["ext-obs-1"]).toMatchObject({
			extension: "test-extension",
			scope: "context",
		});
		resumed.close();
	});

	it("defers an opaque provider continuation record when the store is unavailable", async () => {
		const storage = paths();
		const warnings: string[] = [];
		const attachment = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "continuation-session",
		};
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment,
			onReconciliationRequired: (record) => warnings.push(record.type),
		});
		const taskId = runtime.taskId;
		runtime.close();
		expect(() =>
			runtime.recordOpaqueProviderContinuation({
				id: "provider-continuation-1",
				provider: "test-provider",
				model: "test-model",
				capabilities: ["tools"],
				payload: { opaque: true },
				source: {
					system: "compatibility-session",
					sessionId: "s",
					entryId: "cont-1",
					kind: "provider-continuation",
				},
				canonical: false,
			}),
		).not.toThrow();
		expect(warnings).toEqual(["provider-continuation"]);

		const resumed = await EngineeringRuntimeSession.open({ ...storage, attachment, taskId });
		expect(resumed.snapshot().opaqueContinuations["provider-continuation-1"]).toMatchObject({
			provider: "test-provider",
			model: "test-model",
			canonical: false,
		});
		resumed.close();
	});

	it("closing settlement bypass: verifyAndSettle marks task completed locally but does not satisfy project milestone verification", async () => {
		const storage = paths();
		const runtime = await EngineeringRuntimeSession.open({
			...storage,
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "bypass-session",
			},
		});
		const evidence = {
			id: "session-claim-1",
			kind: "test" as const,
			passed: true,
			artifactIds: ["test-log"],
			summary: "claim from caller",
			producedAt: new Date(0).toISOString(),
		};

		const settleResult = runtime.verifyAndSettle({ requiredKinds: ["test"] }, [evidence]);
		expect(settleResult.passed).toBe(true);
		expect(runtime.snapshot().status).toBe("completed");

		// Stored verification is explicitly flagged as untrusted claim
		expect(runtime.snapshot().verifications["session-claim-1"]).toMatchObject({
			trusted: false,
			source: "session-claim",
		});

		// And when assessing milestone criteria for a project, claims cannot satisfy trusted assessment
		const projectStore = await ProjectStore.open(storage.databasePath);
		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "sha256:abc",
			criteria: [
				{
					id: "crit-1",
					statement: "test",
					version: 1,
					evidenceClass: "functional-check",
					requiredAt: "completion",
				},
			],
			runs: projectStore.getVerificationRuns("proj-1", "m-1"),
		});
		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["crit-1"].status).toBe("missing");
		projectStore.close();
		runtime.close();
	});
});
