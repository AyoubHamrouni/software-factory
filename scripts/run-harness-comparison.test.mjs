import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { runComparison } from "./run-harness-comparison.mjs";

function run(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
}

function repository(root, name) {
	const directory = join(root, name);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "README.md"), `${name}\n`);
	run("git", ["init", "--quiet"], directory);
	run("git", ["add", "README.md"], directory);
	run(
		"git",
		["-c", "user.name=Harness Test", "-c", "user.email=harness@example.invalid", "commit", "--quiet", "-m", "fixture"],
		directory,
	);
	return { directory, commit: run("git", ["rev-parse", "HEAD"], directory) };
}

test("writes comparable records and rejects an incorrectly pinned arm", () => {
	const root = mkdtempSync(join(tmpdir(), "engineering-runtime-comparison-"));
	try {
		const baseline = repository(root, "baseline");
		const runtime = repository(root, "runtime");
		const benchmarkRepository = repository(root, "benchmark-repository");
		const execute = (_command, _args, options) => {
			writeFileSync(
				options.env.BENCHMARK_RESULT_PATH,
				JSON.stringify({
					success: true, wallTimeSeconds: 0.01, modelCalls: 1,
					inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
					toolCalls: 1, filesRead: ["README.md"], filesModified: [], testOutcomes: ["pass"],
					humanInterventions: [], context: [{ kind: "task", bytes: 12, source: "fixture" }],
				}),
			);
			return { status: 0, stdout: "fixture run\n", stderr: "" };
		};
		const manifestPath = join(root, "manifest.json");
		const output = join(root, "output");
		const manifest = {
			taskId: "fixture-1",
			repository: { path: benchmarkRepository.directory, commit: benchmarkRepository.commit },
			model: { provider: "fixture", id: "deterministic" },
			environment: { image: "test", os: platform(), arch: arch() },
			budget: { wallTimeSeconds: 30, maxTokens: 100 },
			runtimes: { baselineCommit: baseline.commit, runtimeCommit: runtime.commit },
			command: ["fixture-benchmark"],
		};
		writeFileSync(manifestPath, JSON.stringify(manifest));

		runComparison([
			"--manifest", manifestPath,
			"--baseline", baseline.directory,
			"--runtime", runtime.directory,
			"--output", output,
		], { execute });
		const comparison = JSON.parse(readFileSync(join(output, "comparison.json"), "utf8"));
		assert.equal(comparison.baseline.model.id, "deterministic");
		assert.deepEqual(comparison.baseline.budget, comparison.runtime.budget);

		manifest.runtimes.runtimeCommit = baseline.commit;
		writeFileSync(manifestPath, JSON.stringify(manifest));
		assert.throws(
			() => runComparison(["--manifest", manifestPath, "--baseline", baseline.directory, "--runtime", runtime.directory], { execute }),
			/worktree commit .* is not/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
