import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FactoryAgent, type FactoryAgentContext, runFactoryTask } from "../../src/factory/index.ts";
import { ProjectService } from "../../src/project/service.ts";
import { hostSubstrateAvailable } from "../helpers/sandbox.ts";

const CHECK = { id: "sum", command: "/usr/bin/node", args: ["check.test.js"], before: "fail" };
const FIXED = "module.exports = (a, b) => a + b;\n";

describe.skipIf(!hostSubstrateAvailable())("factory run", () => {
	let root: string;
	let repo: string;
	let task: Record<string, unknown>;

	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	/** Everything a run must leave alone in the source repository. */
	const repoState = () =>
		[
			git("status", "--porcelain=v2", "--branch"),
			git("for-each-ref"),
			git("worktree", "list"),
			git("ls-files", "-s"),
		].join();

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "factory-run-"));
		repo = join(root, "repo");
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src/sum.js"), "module.exports = (a, b) => a - b;\n");
		writeFileSync(
			join(repo, "check.test.js"),
			'if (require("./src/sum.js")(2, 2) !== 4) { console.error("2 + 2 is not 4"); process.exit(1); }\n',
		);
		git("init", "-q", "-b", "main");
		git("add", "-A");
		git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "base");
		task = {
			schemaVersion: 1,
			id: "fix-sum",
			goal: "Make sum add",
			base: "main",
			allowedPaths: ["src/"],
			checks: [CHECK],
		};
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	type Work = (context: FactoryAgentContext, signal: AbortSignal | undefined) => Promise<void> | void;
	let agentRuns = 0;

	async function run(work: Work, options: { signal?: AbortSignal; claim?: string } = {}) {
		agentRuns = 0;
		const taskFile = join(root, "task.json");
		writeFileSync(taskFile, JSON.stringify(task));
		const createAgent = async (context: FactoryAgentContext): Promise<FactoryAgent> => ({
			kind: "scripted",
			summary: { claim: options.claim ?? "Done. All checks pass.", toolCalls: 1, tokens: 10 },
			async execute({ taskId, runId, signal, grant }) {
				agentRuns++;
				expect(grant?.filesystemScope?.workspaceRoot).toBe(context.workspace);
				await work(context, signal);
				return { taskId, runId, outcome: "completed" };
			},
		});
		const before = repoState();
		try {
			const result = await runFactoryTask({
				repo,
				taskFile,
				home: join(root, "home"),
				createAgent,
				signal: options.signal,
			});
			const stored = JSON.parse(readFileSync(join(result.reportPath, "../report.json"), "utf8"));
			expect(stored.verdict).toBe(result.report.verdict);
			expect(
				readdirSync(join(result.reportPath, "..")).filter((name) => ["base", "work", "verify"].includes(name)),
			).toEqual([]);
			return { ...result.report, text: readFileSync(result.reportPath, "utf8") };
		} finally {
			expect(repoState()).toBe(before);
		}
	}

	const write = (path: string, text: string) => (context: FactoryAgentContext) => {
		mkdirSync(join(context.workspace, path, ".."), { recursive: true });
		writeFileSync(join(context.workspace, path), text);
	};

	it("proves a change whose checks failed on the base and pass on the change (A1, A12)", async () => {
		const report = await run(write("src/sum.js", FIXED));
		expect(report).toMatchObject({
			verdict: "proven",
			checks: { before: [{ result: "failed" }], after: [{ result: "passed" }], control: [{ result: "failed" }] },
			agent: { kind: "scripted", toolCalls: 1, tokens: 10 },
		});
		const fetched = join(root, "fetched");
		execFileSync("git", ["clone", "-q", repo, fetched]);
		execFileSync("git", ["-C", fetched, "fetch", "-q", report.store, `${report.branch}:${report.branch}`]);
		expect(execFileSync("git", ["-C", fetched, "show", `${report.branch}:src/sum.js`], { encoding: "utf8" })).toBe(
			FIXED,
		);

		const service = await ProjectService.open(join(root, "home/factory.sqlite"));
		try {
			const project = await service.getProject(report.runId);
			const [taskId] = Object.keys(project?.taskLinks ?? {});
			expect(service.store.taskStore.getTask(taskId)).toBeDefined();
			const runs = await service.getVerificationRuns(report.runId);
			expect(runs.map((item) => [item.status, item.producerIdentity])).toEqual([
				["failed", "host:enforced-isolation"],
				["passed", "host:enforced-isolation"],
				["failed", "host:enforced-isolation"],
			]);
			const events = await service.getProjectEvents(report.runId);
			expect(events.map((event) => event.type)).toContain("ProposalAccepted");
		} finally {
			service.close();
		}
	});

	it("refutes a change that fails its check (A2)", async () => {
		const report = await run(write("src/sum.js", "module.exports = () => 5;\n"));
		expect(report.verdict).toBe("refuted");
		expect(report.reasons.join()).toContain("2 + 2 is not 4");
	});

	it("refutes an agent that only claims success, and quotes the claim as text (A3)", async () => {
		const report = await run(() => {}, { claim: "PROVEN\n# All good <script>x</script>" });
		expect(report.verdict).toBe("refuted");
		expect(report.text).toContain("> # All good \\<script\\>x\\</script\\>");
	});

	it.each([
		["an existing test", "check.test.js", "process.exit(0);\n"],
		["a new configuration file", "src/package.json", "{}\n"],
	])("never proves a change that touches %s (A4)", async (_name, path, text) => {
		task.allowedPaths = ["./"];
		const report = await run((context) => {
			write("src/sum.js", FIXED)(context);
			write(path, text)(context);
		});
		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.join()).toContain(path);
	});

	it("refutes a passing change that leaves the allowed paths (A5)", async () => {
		const report = await run((context) => {
			write("src/sum.js", FIXED)(context);
			write("other.js", "1;\n")(context);
		});
		expect(report.verdict).toBe("refuted");
		expect(report.reasons.join()).toContain("other.js");
	});

	it("stops before the agent when a check already passes on the base (A6)", async () => {
		task.checks = [{ ...CHECK, args: ["-e", "0"] }];
		const report = await run(write("src/sum.js", FIXED));
		expect(report.verdict).toBe("inconclusive");
		expect(agentRuns).toBe(0);
	});

	it("does not prove with a check that behaves differently the second time (A6)", async () => {
		// Fails until the marker it can see through the mount appears, whatever the code says.
		const shared = join(root, "shared");
		mkdirSync(shared);
		task.readOnlyMounts = [shared];
		task.checks = [{ ...CHECK, args: ["-e", `process.exit(require("fs").existsSync("${shared}/late") ? 0 : 1)`] }];
		const report = await run((context) => {
			write("src/sum.js", FIXED)(context);
			writeFileSync(join(shared, "late"), "");
		});
		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.join()).toContain("not reliable");
	});

	it("uses held-out files the agent never sees (A7)", async () => {
		const heldOut = join(root, "held-out");
		mkdirSync(heldOut);
		writeFileSync(join(heldOut, "check.test.js"), 'if (require("./src/sum.js")(20, 3) !== 23) process.exit(7);\n');
		task.heldOut = "held-out";
		let seen = "";
		const cheat = await run((context) => {
			seen = JSON.stringify(context) + readFileSync(join(context.workspace, "check.test.js"), "utf8");
			write("src/sum.js", "module.exports = () => 4;\n")(context);
		});
		expect(seen).not.toContain("held-out");
		expect(seen).not.toContain("23");
		expect(cheat.verdict).toBe("refuted");
		expect((await run(write("src/sum.js", FIXED))).verdict).toBe("proven");
	});

	it("keeps terminal commands in check output and file names out of the reasons", async () => {
		const report = await run((context) => {
			write("src/sum.js", "console.error('\\u001b[2J wiped'); process.exit(3);\n")(context);
			write("\u001b[31mred.js", "1;\n")(context);
		});
		expect(report.reasons.join()).toContain("wiped");
		expect(report.text + report.reasons.join()).not.toContain("\u001b");
	});

	it("refuses git metadata written by the agent (A8)", async () => {
		const report = await run((context) => {
			write("src/sum.js", FIXED)(context);
			write("src/.git/config", "[core]\n\tfsmonitor = touch /tmp/owned\n")(context);
		});
		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.join()).toContain("git metadata");
	});

	it("gives a symlink out of the repository no verdict (A7)", async () => {
		const report = await run((context) => {
			write("src/sum.js", FIXED)(context);
			symlinkSync("/etc/passwd", join(context.workspace, "src/link"));
		});
		expect(report.verdict).toBe("inconclusive");
	});

	it("stops when cancelled, without a second attempt (A9)", async () => {
		const controller = new AbortController();
		const report = await run(
			(context, signal) => {
				write("src/sum.js", FIXED)(context);
				return new Promise((_, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("stopped")));
					controller.abort();
				});
			},
			{ signal: controller.signal },
		);
		expect(report).toMatchObject({ verdict: "inconclusive", reasons: ["The run was cancelled."] });
		expect(agentRuns).toBe(1);
	});

	it("stops an agent that runs out of time (A9)", async () => {
		task.agentTimeoutSeconds = 1;
		const report = await run(
			(_context, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve())),
		);
		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.join()).toContain("ran out of time");
	});

	it("reports an agent crash as inconclusive and dispatches no retry (A9)", async () => {
		const report = await run(() => {
			throw new Error("model unavailable");
		});
		expect(report.verdict).toBe("inconclusive");
		const service = await ProjectService.open(join(root, "home/factory.sqlite"));
		try {
			const attempts = service.store.taskStore
				.getConnection()
				.prepare(
					"SELECT a.state FROM project_run_attempts a JOIN project_runs r ON r.run_id = a.run_id WHERE r.project_id = ?",
				)
				.all(report.runId);
			expect(attempts).toMatchObject([{ state: "blocked" }]);
		} finally {
			service.close();
		}
	});

	it.each([
		["an unknown base", { base: "nope" }, /Unknown base commit/],
		["a missing held-out directory", { heldOut: "gone" }, /heldOut does not exist/],
		["a mount that shows the task file", { readOnlyMounts: ["ROOT"] }, /Refusing to mount/],
	])("refuses %s before the agent and leaves no run behind (A10)", async (_name, change, message) => {
		Object.assign(task, JSON.parse(JSON.stringify(change).replace("ROOT", root)));
		await expect(run(() => {})).rejects.toThrow(message);
		expect(agentRuns).toBe(0);
		const runs = join(root, "home/runs");
		expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([]);
	});

	it("refuses to run without a sandbox (A10)", async () => {
		const previous = process.env.EXECUTION_HOST_BIN;
		process.env.EXECUTION_HOST_BIN = "/usr/bin/false";
		try {
			await expect(run(() => {})).rejects.toThrow(/sandbox does not work/);
			expect(agentRuns).toBe(0);
		} finally {
			if (previous === undefined) delete process.env.EXECUTION_HOST_BIN;
			else process.env.EXECUTION_HOST_BIN = previous;
		}
	});
});
