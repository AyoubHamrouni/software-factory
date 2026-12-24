import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@engineering-runtime/providers";
import type { RuntimeTool } from "@engineering-runtime/runtime";
import { EngineeringRuntimeSession } from "@engineering-runtime/runtime";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_SLASH_COMMANDS } from "../../src/core/slash-commands.ts";
import type { InlineExtension } from "../../src/index.ts";
import { createHarness, type Harness } from "./harness.ts";

/**
 * Continuation evidence matrix (plan-01 Task 3: assert presence).
 *
 * Each test drives one continuation-fact class through the live CLI path and
 * pins the compatibility-first split: the compatibility transcript settles
 * first (unchanged behavior), and the settled fact is then mirrored into the
 * runtime task via the Task 2 facade methods. A runtime-side failure must
 * never retrospectively fail the settled interaction.
 *
 * Opaque provider continuations are intentionally absent: the matrix note
 * (context/evidence/continuation-matrix-2026-09-21.md) records that no live
 * CLI producer exists yet, so Task 3 wires no emission point for them. Task 5
 * defines the accept/reject rule.
 */

type SessionWithRuntime = { _runtimeSession?: EngineeringRuntimeSession };
type SessionWithAutoCompaction = {
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
};

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function sessionRuntime(harness: Harness): EngineeringRuntimeSession | undefined {
	return (harness.session as unknown as SessionWithRuntime)._runtimeSession;
}

describe("continuation evidence matrix", () => {
	const harnesses: Harness[] = [];
	const runtimeRoots: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (runtimeRoots.length > 0) {
			rmSync(runtimeRoots.pop()!, { recursive: true, force: true });
		}
	});

	/** Attach a real (file-backed) runtime session to the harness session. */
	async function attachRuntime(harness: Harness): Promise<EngineeringRuntimeSession> {
		const root = mkdtempSync(join(tmpdir(), "matrix-runtime-"));
		runtimeRoots.push(root);
		const runtime = await EngineeringRuntimeSession.open({
			databasePath: join(root, "tasks.sqlite"),
			artifactDirectory: join(root, "artifacts"),
			journalPath: join(root, "pending.jsonl"),
			attachment: {
				kind: "compatibility-transcript",
				workspaceCwd: harness.tempDir,
				sessionId: harness.session.sessionId,
			},
		});
		(harness.session as unknown as SessionWithRuntime)._runtimeSession = runtime;
		return runtime;
	}

	function summaryCompactionFactory(summary: string): InlineExtension {
		return (pi) => {
			pi.on("session_before_compact", async (event) => ({
				compaction: {
					summary,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		};
	}

	it("manual compaction settles compatibility state and records a runtime compaction", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [summaryCompactionFactory("matrix manual summary")],
		});
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");

		// apps/cli/src/core/agent-session.ts compact() -> sessionManager.appendCompaction,
		// then the settled fact is mirrored via recordCompaction (never gated on it).
		const result = await harness.session.compact();

		expect(result.summary).toBe("matrix manual summary");
		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(compactionEntries).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ reason: "manual", aborted: false });
		expect(harness.session.messages[0]?.role).toBe("compactionSummary");

		const snapshot = runtime.snapshot();
		const compactions = Object.values(snapshot.compactions);
		expect(compactions).toHaveLength(1);
		const recorded = compactions[0]!;
		expect(recorded.summary).toBe("matrix manual summary");
		expect(recorded.producer).toBe("cli-agent-session");
		// Stable identity: compaction:<compatibility-entry-id>.
		expect(recorded.id).toBe(`compaction:${compactionEntries[0]!.id}`);
		// Input observations are the snapshot observations present at compaction time.
		expect(recorded.inputObservationIds.length).toBeGreaterThan(0);
		// firstKeptEntryId maps to an observation id where possible, else omitted.
		const compatEntry = compactionEntries[0]!;
		if (compatEntry.type !== "compaction") throw new Error("expected a compaction entry");
		if (recorded.firstKeptObservationId === undefined) {
			expect(snapshot.observations.some((o) => o.id === compatEntry.firstKeptEntryId)).toBe(false);
		} else {
			expect(recorded.firstKeptObservationId).toBe(compatEntry.firstKeptEntryId);
			expect(recorded.inputObservationIds).toContain(compatEntry.firstKeptEntryId);
		}
		expect(recorded.source).toMatchObject({ kind: "compaction", reason: "manual" });
	});

	it("auto-compaction settles compatibility state and records a runtime compaction", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [summaryCompactionFactory("matrix auto summary")],
		});
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		const model = harness.getModel();
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to compact" }],
			timestamp: now - 1000,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("assistant response to compact", { stopReason: "stop", timestamp: now - 500 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		harness.session.turnEngine.state.messages = harness.sessionManager.buildSessionContext().messages;

		// _runAutoCompaction -> sessionManager.appendCompaction; success is the
		// compaction_end event carrying a result, then the runtime mirror.
		const sessionInternals = harness.session as unknown as SessionWithAutoCompaction;
		await sessionInternals._runAutoCompaction("threshold", false);

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(compactionEntries).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: false,
			result: expect.objectContaining({ summary: "matrix auto summary" }),
		});

		const compactions = Object.values(runtime.snapshot().compactions);
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({
			id: `compaction:${compactionEntries[0]!.id}`,
			summary: "matrix auto summary",
			producer: "cli-agent-session",
			source: expect.objectContaining({ reason: "threshold" }),
		});
	});

	it("auto-retry schedules and completes a runtime run decision", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("test");

		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(1);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);

		const decisions = Object.values(runtime.snapshot().runDecisions);
		const scheduled = decisions.filter((d) => d.decision === "scheduled");
		const completed = decisions.filter((d) => d.decision === "completed");
		expect(scheduled).toHaveLength(1);
		expect(scheduled[0]).toMatchObject({ kind: "retry" });
		expect(scheduled[0]!.runId).toEqual(expect.any(String));
		// Stable identity: run-decision:<runId>:retry:<attempt>.
		expect(scheduled[0]!.id).toBe(`run-decision:${scheduled[0]!.runId}:retry:1`);
		expect(scheduled[0]!.source).toMatchObject({ attempt: 1, kind: "run-decision" });
		expect(completed).toHaveLength(1);
		expect(completed[0]).toMatchObject({ kind: "retry", runId: scheduled[0]!.runId });
		expect(completed[0]!.id).toBe(`run-decision:${scheduled[0]!.runId}:retry`);
	});

	it("aborted retry records a cancelled runtime run decision", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 100 } } });
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);

		const sawRetryStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const promptPromise = harness.session.prompt("test");
		await sawRetryStart;
		harness.session.abortRetry();
		await promptPromise;

		expect(harness.eventsOfType("auto_retry_end").map((event) => event.finalError)).toContain("Retry cancelled");

		const decisions = Object.values(runtime.snapshot().runDecisions);
		const scheduled = decisions.filter((d) => d.decision === "scheduled");
		const cancelled = decisions.filter((d) => d.decision === "cancelled" && d.kind === "retry");
		expect(scheduled).toHaveLength(1);
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]).toMatchObject({ kind: "retry", runId: scheduled[0]!.runId, reason: "Retry cancelled" });
		// A cancelled retry never completes.
		expect(decisions.filter((d) => d.decision === "completed")).toHaveLength(0);
	});

	it("user abort settles an aborted turn and records a runtime cancellation", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(20_000))]);

		const sawMessageUpdate = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_update") {
					unsubscribe();
					resolve();
				}
			});
		});
		const promptPromise = harness.session.prompt("hi");
		await sawMessageUpdate;
		await harness.session.abort();
		await promptPromise;

		const lastMessage = harness.session.messages[harness.session.messages.length - 1];
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role === "assistant") {
			expect(lastMessage.stopReason).toBe("aborted");
		}

		const decisions = Object.values(runtime.snapshot().runDecisions);
		const cancellations = decisions.filter((d) => d.kind === "cancellation");
		expect(cancellations).toHaveLength(1);
		expect(cancellations[0]!.decision).toBe("cancelled");
		expect(cancellations[0]!.runId).toEqual(expect.any(String));
		expect(cancellations[0]!.id).toBe(`run-decision:${cancellations[0]!.runId}:cancellation`);
		expect(typeof cancellations[0]!.reason).toBe("string");
	});

	it("has no /cancel builtin: cancellation is escape-driven session.abort()", () => {
		const names = BUILTIN_SLASH_COMMANDS.map((command) => command.name);
		expect(names).toContain("compact");
		expect(names).not.toContain("cancel");
	});

	it("tool-result images persist inline in the transcript and as runtime artifact references", async () => {
		const screenshotTool: RuntimeTool = {
			name: "screenshot",
			label: "Screenshot",
			description: "Return a screenshot",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [
					{ type: "text", text: "captured" },
					{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
				],
				details: {},
			}),
		};
		const harness = await createHarness({ tools: [screenshotTool] });
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("screenshot", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("take a screenshot");

		// Compatibility behavior is unchanged: image bytes ride inline.
		const toolResult = harness.session.messages.find((message) => message.role === "toolResult");
		expect(toolResult?.role).toBe("toolResult");
		if (toolResult?.role === "toolResult" && typeof toolResult.content !== "string") {
			expect(toolResult.content.some((part) => part.type === "image")).toBe(true);
		}

		// Runtime mirror: no inline bytes in observations; image bodies persist
		// via the artifact path and are referenced, never inlined.
		const snapshot = runtime.snapshot();
		for (const observation of snapshot.observations) {
			for (const part of observation.content) {
				expect(part.type === "text" || part.type === "artifact").toBe(true);
			}
		}
		const toolObservations = snapshot.observations.filter(
			(observation) => observation.kind === "tool-result" && observation.toolResult?.toolName === "screenshot",
		);
		expect(toolObservations).toHaveLength(1);
		const imageRefs = toolObservations[0]!.content.filter((part) => part.type === "artifact");
		expect(imageRefs.some((part) => part.type === "artifact" && part.mediaType === "image/png")).toBe(true);
		const imageArtifacts = Object.values(snapshot.artifacts).filter(
			(artifact) => (artifact as { mediaType?: string }).mediaType === "image/png",
		);
		expect(imageArtifacts.length).toBeGreaterThan(0);
	});

	it("user prompt image attachments reach the provider and are referenced from runtime state", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		let sawImage = false;
		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("describe", {
			images: [{ type: "image", mimeType: "image/png", data: "ZmFrZQ==" }],
		});

		expect(sawImage).toBe(true);

		const snapshot = runtime.snapshot();
		const attachmentObservations = snapshot.observations.filter(
			(observation) => observation.kind === "user-input" && observation.id.endsWith(":attachments"),
		);
		expect(attachmentObservations).toHaveLength(1);
		expect(
			attachmentObservations[0]!.content.some((part) => part.type === "artifact" && part.mediaType === "image/png"),
		).toBe(true);
		const imageArtifacts = Object.values(snapshot.artifacts).filter(
			(artifact) => (artifact as { mediaType?: string }).mediaType === "image/png",
		);
		expect(imageArtifacts.length).toBeGreaterThan(0);
	});

	it("extension context observations affect the provider request and are recorded at runtime", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("context", async (event) => ({
						messages: event.messages.map((message) =>
							message.role === "user"
								? { ...message, content: [{ type: "text", text: "rewritten" }], timestamp: message.timestamp }
								: message,
						),
					}));
				},
			],
		});
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		let providerUserText = "";
		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				providerUserText =
					user && typeof user.content !== "string"
						? user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("original");

		expect(providerUserText).toBe("rewritten");
		const storedUserMessage = harness.session.messages.find((message) => message.role === "user");
		expect(storedUserMessage?.role).toBe("user");
		if (storedUserMessage?.role === "user") {
			expect(storedUserMessage.content).toEqual([{ type: "text", text: "original" }]);
		}

		const observations = Object.values(runtime.snapshot().extensionObservations);
		const contextObservations = observations.filter((o) => o.scope === "context");
		expect(contextObservations).toHaveLength(1);
		expect(contextObservations[0]!.extension).toEqual(expect.any(String));
		expect(
			contextObservations[0]!.content.some((part) => part.type === "text" && part.text.includes("rewritten")),
		).toBe(true);
		// Private extension data is never recorded.
		expect(observations.some((o) => o.scope === "private")).toBe(false);
	});

	it("extension tool_result modifications are recorded as provider-visible observations", async () => {
		const echoTool: RuntimeTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text: `echo:${text}` }], details: { text } };
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", async (event) => ({
						content: [...event.content, { type: "text", text: "[ext-note]" }],
					}));
				},
			],
		});
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("hi");

		// Compatibility behavior is unchanged: the hook-modified result persists.
		const toolResult = harness.session.messages.find((message) => message.role === "toolResult");
		expect(toolResult?.role).toBe("toolResult");

		const observations = Object.values(runtime.snapshot().extensionObservations);
		const toolResultObservations = observations.filter(
			(o) => o.scope === "context" && o.id.startsWith("ext:tool-result:"),
		);
		expect(toolResultObservations).toHaveLength(1);
		expect(
			toolResultObservations[0]!.content.some((part) => part.type === "text" && part.text.includes("[ext-note]")),
		).toBe(true);
		expect(observations.some((o) => o.scope === "private")).toBe(false);
	});

	it("extension display messages from before_agent_start are recorded with display scope", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => ({
						message: {
							customType: "matrix-note",
							content: "display note",
							display: true,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hello");

		// Compatibility behavior is unchanged: the custom message still settles.
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "matrix-note"),
		).toBe(true);

		const observations = Object.values(runtime.snapshot().extensionObservations);
		const displayObservations = observations.filter((o) => o.scope === "display");
		expect(displayObservations).toHaveLength(1);
		expect(
			displayObservations[0]!.content.some((part) => part.type === "text" && part.text.includes("display note")),
		).toBe(true);
		expect(observations.some((o) => o.scope === "private")).toBe(false);
	});

	it("attaches no runtime session by default: the unit harness settles compatibility only", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("hi");
		expect(sessionRuntime(harness)).toBeUndefined();
	});

	it("an interrupted task resumes deterministically with no duplicate tool execution", async () => {
		let executionCount = 0;
		const tool: RuntimeTool = {
			name: "run_once",
			label: "Run Once",
			description: "Should only run once",
			parameters: Type.Object({}),
			execute: async () => {
				executionCount++;
				return { content: [{ type: "text", text: `executed:${executionCount}` }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);

		// Record an execution that was already completed in the task store
		runtime.recordExecution("call-123", {
			runId: "run-1",
			toolName: "run_once",
			capability: "process.execute",
			status: "completed",
			startedAt: new Date().toISOString(),
			settledAt: new Date().toISOString(),
			output: { content: [{ type: "text", text: "executed:0" }] },
		});

		// Simulate turn where provider requests call-123
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("run_once", {}, { id: "call-123" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("run tool");

		// Tool execute function was not called again because it was already completed in the task store
		expect(executionCount).toBe(0);
		const toolResult = harness.session.messages.find((m) => m.role === "toolResult");
		expect(toolResult).toBeDefined();
	});

	it("a cancelled action is never re-run after restart", async () => {
		let executionCount = 0;
		const tool: RuntimeTool = {
			name: "cancelled_tool",
			label: "Cancelled Tool",
			description: "Tool in a cancelled run",
			parameters: Type.Object({}),
			execute: async () => {
				executionCount++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		const runtime = await attachRuntime(harness);

		// Record that run-cancelled was cancelled
		runtime.recordRunDecision({
			id: "run-decision:run-cancelled:cancellation",
			runId: "run-cancelled",
			kind: "cancellation",
			decision: "cancelled",
			source: { reason: "user-abort" },
		});

		(harness.session as any)._activeTaskRunId = "run-cancelled";
		if ((harness.session as any)._runtimeRun) {
			(harness.session as any)._runtimeRun.id = "run-cancelled";
		}

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("cancelled_tool", {}, { id: "call-cancelled-1" })], {
				stopReason: "toolUse",
			}),
		]);

		await expect(harness.session.prompt("run cancelled action")).rejects.toThrow(/cancelled/);
		expect(executionCount).toBe(0);
	});
});
