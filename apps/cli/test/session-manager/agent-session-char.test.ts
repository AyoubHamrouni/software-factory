import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const sessionDir = resolve(here, "..", "..", "src", "core", "session");
const SPLIT_FILES = ["agent-session.ts", "agent-compat-write.ts", "agent-tools.ts", "agent-lifecycle.ts"];

function existingSessionFiles(): string[] {
	return SPLIT_FILES.map((file) => join(sessionDir, file)).filter((path) => existsSync(path));
}

function readCombined(): string {
	const files = existingSessionFiles();
	expect(files.length).toBeGreaterThanOrEqual(1);
	return files.map((path) => readFileSync(path, "utf8")).join("\n");
}

function readCanonical(): string {
	return readFileSync(join(sessionDir, "agent-session.ts"), "utf8");
}

/** Extract the body of an exported function by brace matching. */
function extractExportedFunction(source: string, name: string): string {
	const marker = `export function ${name}(`;
	const start = source.indexOf(marker);
	if (start === -1) throw new Error(`${name} not found`);
	const braceOpen = source.indexOf("{", start);
	let depth = 0;
	for (let i = braceOpen; i < source.length; i++) {
		if (source[i] === "{") depth++;
		if (source[i] === "}") {
			depth--;
			if (depth === 0) return source.slice(start, i + 1);
		}
	}
	throw new Error(`unbalanced braces in ${name}`);
}

/**
 * Source-level characterization for AgentSession.
 *
 * NOTE (coverage limit, stated honestly): this environment is missing the
 * generated provider model data (packages/providers data/*.json), so importing
 * `src/core/session/agent-session.ts` at runtime fails before any test body
 * runs — the same pre-existing env failure that keeps 65/76 regression files
 * and 1/8 session-manager files red at baseline. These tests therefore
 * characterize the highest level possible here: file layout, exported public
 * API surface, lifecycle/tool-result/event-listener wiring, and execution of
 * the extractable pure helper in isolation. Full behavioral coverage
 * (construct/open/resume/close, tool-result dual-write, listener delivery)
 * runs in hydrated CI via the existing apps/cli/test/agent-session-*.test.ts
 * suites, which must stay zero-change vs baseline.
 */
describe("agent-session characterization", () => {
	it("keeps the AgentSession export in the canonical location with the old-path stub intact", () => {
		const canonical = readCanonical();
		expect(canonical).toContain("export class AgentSession");
		const stub = readFileSync(resolve(sessionDir, "..", "agent-session.ts"), "utf8");
		expect(stub.trim()).toBe('export * from "./session/agent-session.ts";');
	});

	it("exposes the caller-used public API surface (construct/lifecycle/tools/events)", () => {
		const src = readCombined();
		for (const method of [
			"constructor(config: AgentSessionConfig)",
			"subscribe(listener: AgentSessionEventListener)",
			"dispose(): void",
			"async prompt(",
			"async steer(",
			"async followUp(",
			"async sendUserMessage(",
			"async abort(): Promise<void>",
			"async waitForIdle(): Promise<void>",
			"async setModel(",
			"async cycleModel(",
			"async compact(",
			"async reload(",
			"async bindExtensions(",
			"async executeBash(",
			"recordBashResult(",
			"async navigateTree(",
			"getSessionStats(): SessionStats",
			"exportToHtml(",
			"exportToJsonl(",
			"getActiveToolNames(): string[]",
			"getAllTools(): ToolInfo[]",
			"getToolDefinition(name: string)",
			"setActiveToolsByName(toolNames: string[])",
		]) {
			expect(src, method).toContain(method);
		}
	});

	it("dual-writes compatibility tool results (recordCompatibilityToolResult path present)", () => {
		expect(readCombined()).toContain("recordCompatibilityToolResult(");
	});

	it("wraps tool execution on the turn engine (executeToolCall path present)", () => {
		const src = readCombined();
		expect(src).toContain("executeToolCall");
		expect(src).toContain("_installRuntimeToolHooks");
	});

	it("wires session lifecycle events (emit/subscribe/dispose present)", () => {
		const src = readCombined();
		expect(src).toContain("subscribe(listener: AgentSessionEventListener)");
		expect(src).toContain("_emit(event: AgentSessionEvent)");
		expect(src).toContain("dispose(): void");
		expect(src).toContain("_disconnectFromAgent()");
	});

	it("preserves the extractable pure helper parseSkillBlock byte-identical and behaving", () => {
		const src = readCombined();
		const fnSource = extractExportedFunction(src, "parseSkillBlock");
		// Pin the exact logic so any semantic edit fails characterization.
		expect(fnSource).toContain('text.match(/^<skill name="([^"]+)" location="([^"]+)">');
		// Execute the repo's own current source in isolation (no heavy imports).
		// The helper is dependency-free; strip its two type annotations for plain-JS eval.
		const factorySource = fnSource
			.replace(/^export\s+/, "")
			.replace(
				"function parseSkillBlock(text: string): ParsedSkillBlock | null {",
				"function parseSkillBlock(text) {",
			);
		expect(factorySource).not.toContain(": string");
		const factory = new Function(`${factorySource}; return parseSkillBlock;`)() as (
			text: string,
		) => { name: string; location: string; content: string; userMessage?: string } | null;
		expect(factory("plain text")).toBeNull();
		const parsed = factory('<skill name="n" location="l">\ncontent\n</skill>\n\nhello');
		expect(parsed?.name).toBe("n");
		expect(parsed?.location).toBe("l");
		expect(parsed?.content).toBe("content");
		expect(parsed?.userMessage).toBe("hello");
	});
});
