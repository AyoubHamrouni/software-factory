#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"]);
const legacyPackageImport = /(?:from\s+|import\s*\(|require\s*\()\s*["']@(?:earendil-works|mariozechner)\/pi-(?:ai|agent-core|telemetry|tui|coding-agent)/;

function extension(path) {
	const index = path.lastIndexOf(".");
	return index === -1 ? "" : path.slice(index);
}

function filesUnder(root) {
	const files = [];
	for (const entry of readdirSync(root)) {
		if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
		const path = join(root, entry);
		if (statSync(path).isDirectory()) files.push(...filesUnder(path));
		else if (sourceExtensions.has(extension(path))) files.push(path);
	}
	return files;
}

export function auditArchitecture(repositoryRoot) {
	const failures = [];
	const runtimeRoot = join(repositoryRoot, "packages", "runtime", "src");
	for (const path of filesUnder(runtimeRoot)) {
		const source = readFileSync(path, "utf8");
		const isTurnEngine = path.includes(`${join("src", "turn")}/`);
		if (/from\s+["']@engineering-runtime\/(?:tui|cli|agent-compat)/.test(source)) {
			failures.push(`${relative(repositoryRoot, path)}: runtime depends on an outer package`);
		}
		if (/from\s+["']@engineering-runtime\/providers/.test(source) && !isTurnEngine) {
			failures.push(`${relative(repositoryRoot, path)}: only the turn engine may depend on provider protocol types`);
		}
		if (/\b(?:AgentMessage|AgentTool|AgentEvent|AgentState|AgentLoopConfig)\b|@earendil-works|@mariozechner/.test(source)) {
			failures.push(`${relative(repositoryRoot, path)}: legacy agent domain type leaked into runtime`);
		}
		if (/session-manager|SessionManager/.test(source)) {
			failures.push(`${relative(repositoryRoot, path)}: runtime recovery may not depend on JSONL/session compatibility code`);
		}
		const isVerification = path.includes(`${join("src", "verification")}/`);
		if (isVerification && /from\s+["'](?:\.\.\/(?:remote|control-plane|automation|routing))/.test(source)) {
			failures.push(`${relative(repositoryRoot, path)}: verification core may not depend on gated prototype subpaths`);
		}
	}
	if (existsSync(join(repositoryRoot, "packages", "agent-compat"))) {
		failures.push("packages/agent-compat: retired compatibility package still exists");
	}

	const factoryAdapter = join(repositoryRoot, "apps", "cli", "src", "core", "factory", "/");
	const productionRoots = [join(repositoryRoot, "apps", "cli", "src")];
	for (const packageName of readdirSync(join(repositoryRoot, "packages"))) {
		const sourceRoot = join(repositoryRoot, "packages", packageName, "src");
		try {
			if (statSync(sourceRoot).isDirectory()) productionRoots.push(sourceRoot);
		} catch {
			// A package without source is not part of the production graph.
		}
	}
	for (const root of productionRoots) {
		for (const path of filesUnder(root)) {
			const source = readFileSync(path, "utf8");
			// The factory's agent adapter is the one place that uses the published Pi package.
			if (legacyPackageImport.test(source) && !path.startsWith(factoryAdapter)) {
				failures.push(`${relative(repositoryRoot, path)}: imports a legacy Pi package name`);
			}
			if (
				source.includes("modelRuntime.streamSimple(") &&
				!path.endsWith(join("core", "provider", "provider-gateway.ts"))
			) {
				failures.push(`${relative(repositoryRoot, path)}: bypasses ProviderAdapter`);
			}
		}
	}

	const turnLoopPath = join(repositoryRoot, "packages", "runtime", "src", "turn", "turn-loop.ts");
	const turnLoop = readFileSync(turnLoopPath, "utf8");
	if (!turnLoop.includes("config.executeToolCall")) {
		failures.push("packages/runtime/src/turn/turn-loop.ts: no execution boundary hook");
	}
	const cliSdk = readFileSync(join(repositoryRoot, "apps", "cli", "src", "core", "sdk.ts"), "utf8");
	if (!cliSdk.includes("executeToolCall:") || !cliSdk.includes("executionGateway.execute(")) {
		failures.push("apps/cli/src/core/sdk.ts: production tools bypass ExecutionGateway");
	}
	if (!cliSdk.includes("providerAdapter.invoke(")) {
		failures.push("apps/cli/src/core/sdk.ts: production provider calls bypass ProviderAdapter");
	}
	if (!cliSdk.includes("contextCompiler.compile(")) {
		failures.push("apps/cli/src/core/sdk.ts: production context bypasses ContextCompiler");
	}
	if (!/runtimeSession\s*\?/.test(cliSdk) || !cliSdk.includes("projectContextPlan(")) {
		failures.push("apps/cli/src/core/sdk.ts: normal persisted resume does not compile runtime-owned task state");
	}
	const runtimeContext = readFileSync(join(repositoryRoot, "packages", "runtime", "src", "context.ts"), "utf8");
	if (/RuntimeMessage|providerProjection|compatibilityProjection/.test(runtimeContext)) {
		failures.push("packages/runtime/src/context.ts: runtime context contract leaks a provider or compatibility message projection");
	}
	const taskStore = readFileSync(join(repositoryRoot, "packages", "runtime", "src", "task-store.ts"), "utf8");
	if (!taskStore.includes("canonical: false") || !taskStore.includes("ProviderContinuationRecorded")) {
		failures.push("packages/runtime/src/task-store.ts: opaque provider continuation is not explicitly noncanonical");
	}
	if (!cliSdk.includes("EngineeringRuntimeSession.open(") || !cliSdk.includes("runtimeSession?.recordExecution(")) {
		failures.push("apps/cli/src/core/sdk.ts: live session is not attached to runtime task/execution state");
	}
	const agentCompatWrite = readFileSync(
		join(repositoryRoot, "apps", "cli", "src", "core", "session", "agent-compat-write.ts"),
		"utf8",
	);
	if (!agentCompatWrite.includes("recordCompatibilityToolResult(")) {
		failures.push("apps/cli/src/core/session/agent-compat-write.ts: production tool results bypass ArtifactStore dual-write");
	}
	const runtimeSession = readFileSync(
		join(repositoryRoot, "packages", "runtime", "src", "engineering-runtime-session.ts"),
		"utf8",
	);
	if (!runtimeSession.includes("verifyAndSettle(") || !runtimeSession.includes("TaskIngestionJournal")) {
		failures.push("packages/runtime: verification or reconciliation ownership is missing");
	}

	return failures;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
	const repositoryRoot = resolve(process.argv[2] ?? new URL("..", import.meta.url).pathname);
	const failures = auditArchitecture(repositoryRoot);
	if (failures.length > 0) {
		for (const failure of failures) console.error(failure);
		process.exitCode = 1;
	} else {
		console.log("Architecture ownership checks passed.");
	}
}
