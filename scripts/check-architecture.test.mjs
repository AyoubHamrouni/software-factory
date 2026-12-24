import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { auditArchitecture } from "./check-architecture.mjs";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "engineering-runtime-architecture-"));
	for (const directory of [
		"packages/runtime/src",
		"packages/runtime/src/turn",
		"apps/cli/src/core",
		"apps/cli/src/core/session",
	]) {
		mkdirSync(join(root, directory), { recursive: true });
	}
	writeFileSync(join(root, "packages/runtime/src/turn/turn-loop.ts"), "config.executeToolCall(request)");
	writeFileSync(
		join(root, "apps/cli/src/core/sdk.ts"),
		"EngineeringRuntimeSession.open(); executeToolCall: () => executionGateway.execute(); runtimeSession?.recordExecution(); providerAdapter.invoke(); contextCompiler.compile(); runtimeSession ? projectContextPlan();",
	);
	writeFileSync(join(root, "apps/cli/src/core/session/agent-session.ts"), "export class AgentSession extends AgentLifecycleBase {}");
	writeFileSync(join(root, "apps/cli/src/core/session/agent-compat-write.ts"), "recordCompatibilityToolResult();");
	writeFileSync(
		join(root, "packages/runtime/src/engineering-runtime-session.ts"),
		"TaskIngestionJournal; verifyAndSettle();",
	);
	writeFileSync(join(root, "packages/runtime/src/task.ts"), "export interface Task { id: string }");
	writeFileSync(join(root, "packages/runtime/src/context.ts"), "export interface ContextPlan { id: string }");
	writeFileSync(join(root, "packages/runtime/src/task-store.ts"), "ProviderContinuationRecorded; canonical: false;");
	return root;
}

test("accepts inward dependencies and mandatory runtime boundaries", () => {
	assert.deepEqual(auditArchitecture(fixture()), []);
});

test("rejects legacy agent-domain leakage and legacy package imports", () => {
	const root = fixture();
	writeFileSync(
		join(root, "packages/runtime/src/bad.ts"),
		'import type { Model } from "@earendil-works/pi-ai";',
	);
	assert.ok(auditArchitecture(root).some((failure) => failure.includes("legacy agent domain type leaked")));
});

test("allows the published Pi package in the factory's agent adapter only", () => {
	const root = fixture();
	const source = 'import { createAgentSession } from "@earendil-works/pi-coding-agent";';
	mkdirSync(join(root, "apps/cli/src/core/factory"));
	writeFileSync(join(root, "apps/cli/src/core/factory/agent.ts"), source);
	assert.deepEqual(auditArchitecture(root), []);
	writeFileSync(join(root, "apps/cli/src/core/factory-other.ts"), source);
	assert.deepEqual(auditArchitecture(root), ["apps/cli/src/core/factory-other.ts: imports a legacy Pi package name"]);
});
