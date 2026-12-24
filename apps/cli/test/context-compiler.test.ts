import { describe, expect, it } from "vitest";
import { createLegacyContextCompiler, projectContextPlan } from "../src/core/context-compiler.ts";

describe("runtime-owned context compiler", () => {
	it("builds a provider-neutral plan from task observations", async () => {
		const compilation = await createLegacyContextCompiler({}).compile(request());
		expect(compilation.compiler).toBe("runtime-context-v1");
		expect(compilation.plan.items).toEqual([
			expect.objectContaining({ role: "user", content: [{ type: "text", text: "Fix the test" }] }),
		]);
		expect(compilation.inputCount).toBe(1);
	});

	it("translates the plan only at the CLI compatibility edge", async () => {
		const compilation = await createLegacyContextCompiler({}).compile(request());
		const messages = await projectContextPlan(
			compilation.plan,
			{ api: "test", provider: "test", id: "test" } as never,
			async () => [{ role: "user", content: [{ type: "text", text: "extension transformed" }], timestamp: 1 }],
		);
		expect(messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "extension transformed" }], timestamp: 1 },
		]);
	});

	it("uses matching opaque continuation only as an optional provider optimization", async () => {
		const matching = request();
		matching.task.opaqueContinuations = {
			"continuation-1": {
				id: "continuation-1",
				provider: "test",
				model: "test",
				capabilities: ["cache"],
				payload: { opaque: true },
				source: { system: "test" },
				canonical: false,
			},
		};
		matching.provider = { provider: "test", model: "test", capabilities: ["cache"] };
		expect((await createLegacyContextCompiler({}).compile(matching)).plan.provenance.opaqueContinuation.status).toBe(
			"used",
		);
		matching.provider = { provider: "other", model: "other", capabilities: undefined };
		expect(
			(await createLegacyContextCompiler({}).compile(matching)).plan.provenance.opaqueContinuation,
		).toMatchObject({ status: "rejected" });
	});
});

function request() {
	const now = new Date(0).toISOString();
	return {
		task: {
			id: "task-1",
			objective: undefined,
			status: "active" as const,
			workspace: { cwd: "/workspace" },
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
					id: "input-1",
					kind: "user-input" as const,
					role: "user" as const,
					content: [{ type: "text" as const, text: "Fix the test" }],
					source: { system: "test" },
					createdAt: now,
				},
			],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
			schemaVersion: 2 as const,
		},
		purpose: "interactive-turn" as const,
		budget: { maxTokens: 4096 },
		provider: { provider: "test", model: "test", capabilities: undefined as readonly string[] | undefined },
	};
}
