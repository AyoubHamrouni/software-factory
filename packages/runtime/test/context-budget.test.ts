import { describe, expect, it } from "vitest";
import { createRuntimeContextCompiler } from "../src/context.ts";
import type { EngineeringTaskSnapshot, ProviderCapabilityProfile } from "../src/index.ts";
import { TaskStore } from "../src/task-store.ts";

describe("budgeted purpose-specific context compiler", () => {
	const provider: ProviderCapabilityProfile = {
		provider: "faux-provider",
		model: "faux-model",
		capabilities: ["tools", "streaming"],
	};

	it("compaction purpose replaces compacted observations with the summary", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const taskWithCompaction: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-compaction-test",
			objective: "test compaction",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "old input 1" }],
					source: {},
					createdAt: now,
				},
				{
					id: "obs-2",
					kind: "assistant-observation",
					role: "assistant",
					content: [{ type: "text", text: "old response 1" }],
					source: {},
					createdAt: now,
				},
				{
					id: "obs-3",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "kept input" }],
					source: {},
					createdAt: now,
				},
			],
			compactions: {
				"compaction:entry-1": {
					id: "compaction:entry-1",
					summary: "Summary of old turns",
					inputObservationIds: ["obs-1", "obs-2"],
					firstKeptObservationId: "obs-3",
					producer: "cli-agent-session",
					producerVersion: "0.0.3",
					source: {},
				},
			},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const compilation = await compiler.compile({
			task: taskWithCompaction,
			purpose: "compaction",
			budget: { maxTokens: 1000 },
			provider,
		});

		expect(compilation.plan.provenance.compactionIds).toContain("compaction:entry-1");
		expect(compilation.plan.provenance.omittedObservationIds).toContain("obs-1");
		expect(compilation.plan.provenance.omittedObservationIds).toContain("obs-2");
		expect(compilation.plan.provenance.selectedObservationIds).toContain("obs-3");

		const summaryItem = compilation.plan.items.find((item) => item.id === "compaction:entry-1");
		expect(summaryItem).toBeDefined();
		expect(summaryItem?.content).toEqual([{ type: "text", text: "Summary of old turns" }]);
	});

	it("rejects opaque continuation on provider mismatch", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-continuation-test",
			objective: "test continuation",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "hello" }],
					source: {},
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {
				"cont-1": {
					id: "cont-1",
					provider: "anthropic",
					model: "claude-3-7-sonnet",
					capabilities: ["cache"],
					payload: "session-token-xyz",
					source: {},
					canonical: false,
				},
			},
		};

		const compilation = await compiler.compile({
			task,
			purpose: "interactive-turn",
			budget: { maxTokens: 1000 },
			provider: { provider: "openai", model: "gpt-4o" },
		});

		expect(compilation.plan.provenance.opaqueContinuation.status).toBe("rejected");
		expect(compilation.plan.opaqueContinuation).toBeUndefined();
	});

	it("preserves paired tool call/result ordering", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-pairing-test",
			objective: "test tool pairing",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-user-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "Run tool" }],
					source: {},
					createdAt: now,
				},
				{
					id: "obs-assistant-1",
					kind: "assistant-observation",
					role: "assistant",
					content: [{ type: "text", text: "I will run bash" }],
					toolCall: { id: "call-1", name: "bash", arguments: { command: "ls" } },
					source: {},
					createdAt: now,
				},
				{
					id: "obs-tool-1",
					kind: "tool-result",
					role: "tool",
					content: [{ type: "text", text: "file1.txt\nfile2.txt" }],
					toolResult: { toolCallId: "call-1", toolName: "bash", isError: false },
					source: {},
					createdAt: now,
				},
				{
					id: "obs-assistant-2",
					kind: "assistant-observation",
					role: "assistant",
					content: [{ type: "text", text: "Found the files." }],
					source: {},
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const compilation = await compiler.compile({
			task,
			purpose: "tool-continuation",
			budget: { maxTokens: 4000 },
			provider,
		});

		const callIndex = compilation.plan.items.findIndex((item) => item.toolCall?.id === "call-1");
		const resultIndex = compilation.plan.items.findIndex((item) => item.toolResult?.toolCallId === "call-1");

		expect(callIndex).toBeGreaterThanOrEqual(0);
		expect(resultIndex).toBe(callIndex + 1);
	});

	it("omits oldest observations under budget pressure while respecting reservedOutputTokens", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const longText = "word ".repeat(50); // ~250 chars -> ~63 tokens
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-budget-pressure",
			objective: "test budget pressure",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-early-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: longText }],
					source: {},
					createdAt: now,
				},
				{
					id: "obs-early-2",
					kind: "assistant-observation",
					role: "assistant",
					content: [{ type: "text", text: longText }],
					source: {},
					createdAt: now,
				},
				{
					id: "obs-recent-3",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "short recent input" }],
					source: {},
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		// maxTokens: 80, reservedOutputTokens: 20 => available: 60 tokens
		// Both long texts are ~63 tokens each, so the earlier ones must be omitted.
		const compilation = await compiler.compile({
			task,
			purpose: "interactive-turn",
			budget: { maxTokens: 80, reservedOutputTokens: 20 },
			provider,
		});

		expect(compilation.plan.provenance.omittedObservationIds).toContain("obs-early-1");
		expect(compilation.plan.provenance.selectedObservationIds).toContain("obs-recent-3");
	});

	it("resumes with JSONL unavailable", async () => {
		const store = await TaskStore.open(":memory:");
		const task = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace",
			sessionId: "session-isolated",
			sessionPath: "/path/that/does/not/exist.jsonl",
		});

		store.recordInput(task.id, "input-1", "input-1", "recover from task store only");
		store.recordObservation(task.id, {
			id: "obs-asst-1",
			kind: "assistant-observation",
			role: "assistant",
			content: [{ type: "text", text: "recovered assistant response" }],
			source: {},
			createdAt: new Date().toISOString(),
		});

		const snapshot = store.getTask(task.id)!;
		const compiler = createRuntimeContextCompiler();
		const compilation = await compiler.compile({
			task: snapshot,
			purpose: "interactive-turn",
			budget: { maxTokens: 2000 },
			provider,
		});

		expect(compilation.plan.items).toHaveLength(2);
		expect(compilation.plan.items[0]?.role).toBe("user");
		expect(compilation.plan.items[1]?.role).toBe("assistant");
		store.close();
	});

	it("cites repository facts with source and revision in provenance", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-fact-provenance",
			objective: "test facts",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "what is the token secret?" }],
					source: { uri: "src/sample.ts", revision: "rev-1" },
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const fact1 = {
			id: "fact-token-1",
			claim: "verifyToken validates HS256 signatures",
			source: { uri: "src/auth/token.ts", revision: "rev-1" },
			scope: { repositoryPath: "src/auth/token.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change" as const, revision: "rev-1" },
			createdAt: now,
		};

		const compilation = await compiler.compile({
			task,
			purpose: "interactive-turn",
			budget: { maxTokens: 1000 },
			provider,
			repositoryFacts: [fact1],
		});

		expect(compilation.plan.provenance.selectedFactIds).toContain("fact-token-1");
		expect(compilation.plan.provenance.omittedFactIds).toHaveLength(0);
		const factItem = compilation.plan.items.find((item) => item.sourceFactId === "fact-token-1");
		expect(factItem).toBeDefined();
		expect(factItem?.role).toBe("system");
		expect(factItem?.content[0]).toEqual({
			type: "text",
			text: "[Repository Fact: verifyToken validates HS256 signatures] (source: src/auth/token.ts@rev-1)",
		});
	});

	it("drops stale facts whose revision changed", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-fact-stale",
			objective: "test stale facts",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "check auth" }],
					source: { uri: "src/sample.ts", revision: "rev-2" },
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const staleFact = {
			id: "fact-old-rev",
			claim: "old logic from rev-1",
			source: { uri: "src/auth/token.ts", revision: "rev-1" },
			scope: { repositoryPath: "src/auth/token.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change" as const, revision: "rev-1" },
			createdAt: now,
		};

		const freshFact = {
			id: "fact-new-rev",
			claim: "fresh logic from rev-2",
			source: { uri: "src/auth/token.ts", revision: "rev-2" },
			scope: { repositoryPath: "src/auth/token.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change" as const, revision: "rev-2" },
			createdAt: now,
		};

		const compilation = await compiler.compile({
			task,
			purpose: "interactive-turn",
			budget: { maxTokens: 1000 },
			provider,
			repositoryFacts: [staleFact, freshFact],
		});

		expect(compilation.plan.provenance.selectedFactIds).toContain("fact-new-rev");
		expect(compilation.plan.provenance.selectedFactIds).not.toContain("fact-old-rev");
		expect(compilation.plan.provenance.omittedFactIds).toContain("fact-old-rev");
		expect(compilation.plan.items.some((item) => item.sourceFactId === "fact-old-rev")).toBe(false);
		expect(compilation.plan.items.some((item) => item.sourceFactId === "fact-new-rev")).toBe(true);
	});

	it("drops facts that exceed budget while preserving provenance", async () => {
		const compiler = createRuntimeContextCompiler();
		const now = new Date().toISOString();
		const task: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: "task-fact-budget",
			objective: "test fact budget",
			status: "active",
			workspace: { cwd: "/tmp" },
			version: 1,
			createdAt: now,
			updatedAt: now,
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [
				{
					id: "obs-1",
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: "user question" }],
					source: {},
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const fact1 = {
			id: "fact-fit",
			claim: "A".repeat(40),
			source: { uri: "src/auth/token.ts", revision: "rev-1" },
			scope: { repositoryPath: "src/auth/token.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change" as const, revision: "rev-1" },
			createdAt: now,
		};

		const fact2 = {
			id: "fact-exceed",
			claim: "B".repeat(120),
			source: { uri: "src/auth/token.ts", revision: "rev-1" },
			scope: { repositoryPath: "src/auth/token.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change" as const, revision: "rev-1" },
			createdAt: now,
		};

		const compilation = await compiler.compile({
			task,
			purpose: "interactive-turn",
			budget: { maxTokens: 35 },
			provider,
			revision: "rev-1",
			repositoryFacts: [fact1, fact2],
		});

		expect(compilation.plan.provenance.selectedFactIds).toContain("fact-fit");
		expect(compilation.plan.provenance.omittedFactIds).toContain("fact-exceed");
		expect(compilation.plan.items.some((item) => item.sourceFactId === "fact-fit")).toBe(true);
		expect(compilation.plan.items.some((item) => item.sourceFactId === "fact-exceed")).toBe(false);
		expect(compilation.plan.provenance.selectedObservationIds).toContain("obs-1");
	});
});
