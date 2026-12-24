#!/usr/bin/env node

// Runs one manifest against two immutable runtime worktrees. The benchmark
// command writes the contract's `result` object to BENCHMARK_RESULT_PATH.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const resultFields = ["success", "wallTimeSeconds", "modelCalls", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "toolCalls", "filesRead", "filesModified", "testOutcomes", "humanInterventions", "context"];
const fail = (message) => { throw new Error(`Harness comparison rejected: ${message}`); };
const arg = (args, name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const json = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { fail(`cannot read JSON ${path}: ${error.message}`); } };
const equal = (actual, expected, name) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(`${name} does not match the manifest`); };
function git(cwd, args) {
	const child = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	if (child.status !== 0) fail(`git ${args.join(" ")} failed in ${cwd}: ${child.stderr.trim()}`);
	return child.stdout.trim();
}
function required(value, name) { if (!value) fail(`${name} is required`); return value; }
function runArm(label, worktree, expectedCommit, manifest, output, execute) {
	const cwd = resolve(worktree);
	const commit = git(cwd, ["rev-parse", "HEAD"]);
	if (commit !== expectedCommit) fail(`${label} worktree commit ${commit} is not ${expectedCommit}`);
	if (git(cwd, ["status", "--porcelain"])) fail(`${label} worktree must be clean`);
	const temporary = mkdtempSync(join(tmpdir(), "engineering-runtime-harness-comparison-"));
	const partialPath = join(temporary, "result.json");
	const started = Date.now();
	const child = execute(manifest.command[0], manifest.command.slice(1), {
		cwd, encoding: "utf8", env: { ...process.env, BENCHMARK_RESULT_PATH: partialPath, ENGINEERING_RUNTIME_KIND: label, ENGINEERING_RUNTIME_ROOT: cwd, ENGINEERING_RUNTIME_COMMIT: commit, BENCHMARK_TASK_ID: manifest.taskId, BENCHMARK_MAX_TOKENS: String(manifest.budget.maxTokens), BENCHMARK_WALL_TIME_SECONDS: String(manifest.budget.wallTimeSeconds) },
	});
	const elapsed = (Date.now() - started) / 1000;
	let partial;
	try { partial = json(partialPath); } finally { rmSync(temporary, { recursive: true, force: true }); }
	const result = partial.result ?? partial;
	if (!result || typeof result !== "object" || Array.isArray(result)) fail(`${label} result must be an object`);
	for (const field of resultFields) if (!(field in result)) fail(`${label} result.${field} is missing`);
	if (child.error) fail(`${label} could not start: ${child.error.message}`);
	if (child.status !== 0 && result.success !== false) fail(`${label} exited ${child.status} but result.success is not false`);
	if (elapsed > manifest.budget.wallTimeSeconds || result.wallTimeSeconds > manifest.budget.wallTimeSeconds) fail(`${label} exceeded wall-time budget`);
	if (result.inputTokens + result.outputTokens > manifest.budget.maxTokens) fail(`${label} exceeded token budget`);
	const record = { runtime: label === "baseline" ? "pi-baseline" : "engineering-runtime", runtimeCommit: commit, repositoryCommit: manifest.repository.commit, taskId: manifest.taskId, model: manifest.model, environment: manifest.environment, budget: manifest.budget, result };
	writeFileSync(join(output, `${label}.json`), `${JSON.stringify(record, null, 2)}\n`);
	writeFileSync(join(output, `${label}.log`), `${child.stdout ?? ""}${child.stderr ?? ""}`);
	return record;
}
export function runComparison(args = process.argv.slice(2), dependencies = {}) {
	const execute = dependencies.execute ?? spawnSync;
	const manifestPath = arg(args, "--manifest"), baselinePath = arg(args, "--baseline"), runtimePath = arg(args, "--runtime");
	if (!manifestPath || !baselinePath || !runtimePath) fail("usage: node scripts/run-harness-comparison.mjs --manifest <file> --baseline <worktree> --runtime <worktree> [--output <directory>]");
	const manifest = json(resolve(manifestPath));
	for (const name of ["taskId", "repository", "model", "environment", "budget", "runtimes", "command"]) required(manifest[name], `manifest.${name}`);
	if (!Array.isArray(manifest.command) || !manifest.command.length || !manifest.command.every((item) => typeof item === "string")) fail("manifest.command must be a non-empty string array");
	for (const name of ["path", "commit"]) required(manifest.repository[name], `manifest.repository.${name}`);
	for (const name of ["provider", "id"]) required(manifest.model[name], `manifest.model.${name}`);
	for (const name of ["image", "os", "arch"]) required(manifest.environment[name], `manifest.environment.${name}`);
	for (const name of ["wallTimeSeconds", "maxTokens"]) if (!Number.isFinite(manifest.budget[name])) fail(`manifest.budget.${name} must be finite`);
	for (const name of ["baselineCommit", "runtimeCommit"]) required(manifest.runtimes[name], `manifest.runtimes.${name}`);
	if (manifest.environment.os !== platform() || manifest.environment.arch !== arch()) fail(`host ${platform()}/${arch()} differs from manifest environment`);
	equal(git(resolve(manifest.repository.path), ["rev-parse", "HEAD"]), manifest.repository.commit, "repository commit");
	const output = resolve(arg(args, "--output") ?? join(process.cwd(), ".artifacts", "harness-comparison", new Date().toISOString().replaceAll(":", "-")));
	mkdirSync(output, { recursive: true });
	const baseline = runArm("baseline", baselinePath, manifest.runtimes.baselineCommit, manifest, output, execute);
	const runtime = runArm("runtime", runtimePath, manifest.runtimes.runtimeCommit, manifest, output, execute);
	for (const field of ["repositoryCommit", "taskId", "model", "environment", "budget"]) equal(baseline[field], runtime[field], field);
	writeFileSync(join(output, "comparison.json"), `${JSON.stringify({ baseline, runtime }, null, 2)}\n`);
	console.log(`Comparable records written to ${output}`);
	return { baseline, runtime, output };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		runComparison();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
