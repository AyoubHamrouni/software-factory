import { homedir } from "node:os";
import { getDocsPath, getExamplesPath, getReadmePath } from "@engineering-runtime/cli";
import { describe, expect, it, vi } from "vitest";
import { buildSystemPrompt } from "../../../apps/cli/src/core/system-prompt.ts";
import {
	applyIsolatedEnvironment,
	createEngineeringRuntimeDocumentationEvalHarness,
	DOCUMENTATION_EVAL_TOOLS,
	excludeRuntimeDocumentation,
	resolveDocumentationVariant,
	resolveModelSelection,
} from "../src/harness.ts";

describe("resolveModelSelection", () => {
	it("prefers an explicit harness model", () => {
		expect(
			resolveModelSelection(
				{ provider: "anthropic", id: "claude-opus-4-6" },
				{ ENGINEERING_RUNTIME_PROVIDER: "openai-codex", ENGINEERING_RUNTIME_MODEL: "gpt-5.6-sol" },
			),
		).toEqual({ provider: "anthropic", id: "claude-opus-4-6" });
	});

	it("uses trimmed environment defaults", () => {
		expect(
			resolveModelSelection(undefined, {
				ENGINEERING_RUNTIME_PROVIDER: " openai-codex ",
				ENGINEERING_RUNTIME_MODEL: " gpt-5.6-sol ",
			}),
		).toEqual({
			provider: "openai-codex",
			id: "gpt-5.6-sol",
		});
	});

	it.each([{}, { ENGINEERING_RUNTIME_PROVIDER: "openai-codex" }, { ENGINEERING_RUNTIME_MODEL: "gpt-5.6-sol" }])(
		"rejects incomplete model selection",
		(environment) => {
			expect(() => resolveModelSelection(undefined, environment)).toThrow("Select a harness model explicitly");
		},
	);
});

describe("isolateProcessEnvironment", () => {
	it("removes runner metadata and restores the process environment", () => {
		vi.stubEnv("ENGINEERING_RUNTIME_EVAL_VARIANT", "with_docs");
		vi.stubEnv("ENGINEERING_RUNTIME_EVAL_ARTIFACT_DIR", "/tmp/artifacts");
		const oldHome = process.env.HOME;
		try {
			const restore = applyIsolatedEnvironment("/tmp/eval-home", "/tmp/eval-agent");
			try {
				expect(homedir()).toBe("/tmp/eval-home");
				expect(process.env.ENGINEERING_RUNTIME_HOME).toBe("/tmp/eval-agent");
				expect(process.env.ENGINEERING_RUNTIME_EVAL_VARIANT).toBeUndefined();
				expect(process.env.ENGINEERING_RUNTIME_EVAL_ARTIFACT_DIR).toBeUndefined();
			} finally {
				restore();
			}
			expect(process.env.HOME).toBe(oldHome);
			expect(process.env.ENGINEERING_RUNTIME_EVAL_VARIANT).toBe("with_docs");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("documentation variant", () => {
	it.each(["without_docs", "with_docs"] as const)("accepts %s", (variant) => {
		expect(resolveDocumentationVariant(variant)).toBe(variant);
	});

	it.each([undefined, "", "other"])("rejects invalid variant %s", (variant) => {
		expect(() => resolveDocumentationVariant(variant)).toThrow("ENGINEERING_RUNTIME_EVAL_VARIANT");
	});

	it("strips only the documentation routing section from the default runtime prompt", () => {
		const prompt = buildSystemPrompt({
			cwd: "/workspace",
			selectedTools: [...DOCUMENTATION_EVAL_TOOLS],
		});
		expect(prompt).toContain("\nEngineering Runtime documentation (read only");
		expect(prompt).toContain("\nGuidelines:\n");
		expect(prompt).toContain("\nCurrent working directory: /workspace");
		expect(prompt).toContain("docs/models.md");

		const stripped = excludeRuntimeDocumentation(prompt);
		expect(stripped).toContain("\nGuidelines:\n");
		expect(stripped).toContain("\nCurrent working directory: /workspace");
		expect(stripped).not.toContain("Engineering Runtime documentation");
		expect(stripped).not.toContain("docs/models.md");
		expect(stripped).not.toContain(getReadmePath());
		expect(stripped).not.toContain(getDocsPath());
		expect(stripped).not.toContain(getExamplesPath());
	});

	it("fails closed when prompt markers are missing", () => {
		expect(() => excludeRuntimeDocumentation("Instructions")).toThrow("no documentation section");
		expect(() => excludeRuntimeDocumentation("\nEngineering Runtime documentation (read only\n")).toThrow(
			"no working-directory section",
		);
	});

	it("rejects documentation harnesses outside the container sandbox", () => {
		expect(() => createEngineeringRuntimeDocumentationEvalHarness()).toThrow("isolated container sandbox");
	});
});
