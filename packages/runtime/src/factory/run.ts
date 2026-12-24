import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ArtifactStore } from "../artifact-store.ts";
import type { CapabilityGrant } from "../capability-policy.ts";
import { ExecutionHostClient } from "../host/client.ts";
import { IsolatedVerificationExecutor } from "../host/executor.ts";
import { attachProjectExecutor, type ProjectTaskExecutor } from "../project/runner.ts";
import { ProjectService } from "../project/service.ts";
import type { VerificationRun } from "../verification/types.ts";
import { type FactoryReport, formatFactoryReport, plainLine } from "./report.ts";
import { type CheckOutcome, decideVerdict, reviewChanges } from "./rules.ts";
import { FactoryStore, layOver, listRegularFiles } from "./store.ts";
import {
	assertSafeMount,
	type FactoryCheck,
	type FactoryTask,
	FactoryTaskError,
	parseFactoryTask,
} from "./task-file.ts";

const ACTOR = "factory";
const MILESTONE = "change";

/** What the agent is told. It never includes the held-out directory or the task file's path. */
export interface FactoryAgentContext {
	workspace: string;
	goal: string;
	allowedPaths: string[];
	protectedPaths: string[];
	checks: Pick<FactoryCheck, "id" | "command" | "args" | "cwd" | "env">[];
	hasHeldOutFiles: boolean;
	readOnlyMounts: string[];
}

export interface FactoryAgent extends ProjectTaskExecutor {
	/** Read after `execute`; shown in the report, never used for the verdict. */
	readonly summary: { model?: string; claim?: string; toolCalls?: number; tokens?: number };
}

export interface FactoryRunOptions {
	repo: string;
	taskFile: string;
	/** Holds the project database and one directory per run. */
	home: string;
	/** Throws FactoryTaskError when the agent cannot start, for example without a login. */
	createAgent: (context: FactoryAgentContext) => Promise<FactoryAgent>;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

export interface FactoryRunResult {
	report: FactoryReport;
	reportPath: string;
}

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path !== ".." && !path.startsWith(`..${sep}`);
}

function realPath(path: string, what: string): string {
	try {
		return realpathSync(path);
	} catch {
		throw new FactoryTaskError(`${what} does not exist: ${path}`);
	}
}

function outcomeOf(run: VerificationRun, artifacts: ArtifactStore): CheckOutcome {
	const id = run.request.criterionId;
	if (run.candidateDigestAfter !== run.candidateDigestBefore) {
		return { id, result: "unknown", detail: "the code changed while the check ran" };
	}
	if (run.status === "passed") return { id, result: "passed", detail: "exit 0" };
	const hash = run.stderrArtifactHash ?? run.stdoutArtifactHash;
	const output = hash ? (artifacts.readText(hash) ?? "").trim().split("\n").at(-1)?.slice(0, 300) : undefined;
	const detail = `${run.status === "failed" ? `exit ${run.exitCode ?? run.signal}` : run.status}${output ? `: ${output}` : ""}`;
	return { id, result: run.status === "failed" ? "failed" : "unknown", detail };
}

/** Compares how the checks behave on the base code with what the task file declares. */
function controlMismatch(checks: FactoryCheck[], outcomes: CheckOutcome[]): string | undefined {
	for (const { id, before } of checks) {
		const outcome = outcomes.find((candidate) => candidate.id === id);
		if (outcome?.result !== (before === "fail" ? "failed" : "passed")) {
			return `Check '${id}' must ${before} on the base code, but it gave: ${outcome?.result ?? "no result"} (${outcome?.detail ?? "not run"})`;
		}
	}
	return undefined;
}

/**
 * Runs one task from the base commit to a verdict. Throws only before the agent
 * starts; from then on every problem ends in an "inconclusive" report.
 */
export async function runFactoryTask(options: FactoryRunOptions): Promise<FactoryRunResult> {
	const started = Date.now();
	const progress = options.onProgress ?? (() => {});

	const taskFile = realPath(options.taskFile, "Task file");
	const task = parseFactoryTask(readFileSync(taskFile, "utf8"));
	const heldOut = task.heldOut && realPath(resolve(dirname(taskFile), task.heldOut), "heldOut");
	const heldOutFiles = heldOut ? listRegularFiles(heldOut) : [];

	const runId = `${task.id}-${randomUUID().slice(0, 8)}`;
	const home = resolve(options.home);
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const runDir = join(realpathSync(home), "runs", runId);
	const client = new ExecutionHostClient();
	let service: ProjectService | undefined;
	let keepRunDir = false;
	try {
		const store = await FactoryStore.open({ repo: options.repo, base: task.base, runDir });
		const mounts = task.readOnlyMounts.map((mount) => {
			assertSafeMount(mount, store.repo);
			const real = realPath(mount, "readOnlyMounts entry");
			assertSafeMount(real, store.repo);
			return real;
		});
		for (const secret of [taskFile, ...(heldOut ? [heldOut] : [])]) {
			if (isInside(store.repo, secret)) {
				throw new FactoryTaskError(`Keep the task file and heldOut outside the repository: ${secret}`);
			}
		}
		for (const secret of [taskFile, dirname(dirname(runDir)), ...(heldOut ? [heldOut] : [])]) {
			const mount = mounts.find((candidate) => isInside(candidate, secret) || isInside(secret, candidate));
			if (mount) throw new FactoryTaskError(`Refusing to mount '${mount}': the agent could read ${secret}`);
		}
		await assertSandboxWorks(client);

		const base = await store.writeTree(store.baseCommit, "base");
		if (heldOut) layOver(heldOut, heldOutFiles, base);
		const work = await store.writeTree(store.baseCommit, "work");
		const agent = await options.createAgent({
			workspace: work,
			goal: task.goal,
			allowedPaths: task.allowedPaths,
			protectedPaths: task.protectedPaths,
			checks: task.checks.map(({ id, command, args, cwd, env }) => ({ id, command, args, cwd, env })),
			hasHeldOutFiles: heldOutFiles.length > 0,
			readOnlyMounts: mounts,
		});

		service = await ProjectService.open(join(realpathSync(home), "factory.sqlite"));
		const records = await openRecords(service, runId, task, work);
		const artifacts = new ArtifactStore(join(runDir, "artifacts"));

		const runChecks = async (tree: string): Promise<CheckOutcome[]> => {
			const known = new Set((await records.service.getVerificationRuns(runId)).map((run) => run.runId));
			try {
				await records.service.verifyMilestone({
					projectId: runId,
					milestoneId: MILESTONE,
					artifactStore: artifacts,
					candidateWorkspaceDir: tree,
					executor: new IsolatedVerificationExecutor({
						client,
						artifactStore: artifacts,
						readOnlyMounts: mounts,
						signal: options.signal,
					}),
				});
			} catch (error) {
				// Cancelling mid-check rejects; the results so far still belong in the report.
				if (!options.signal?.aborted) throw error;
			}
			const runs = await records.service.getVerificationRuns(runId);
			return runs.filter((run) => !known.has(run.runId)).map((run) => outcomeOf(run, artifacts));
		};

		const report: FactoryReport = {
			schemaVersion: 1,
			runId,
			taskId: task.id,
			goal: task.goal,
			verdict: "inconclusive",
			reasons: [],
			repo: store.repo,
			baseCommit: store.baseCommit,
			store: store.gitDir,
			checks: { before: [], after: [], control: [] },
			changes: { changed: [], outOfScope: [], protectedTouched: [], newTests: [] },
			agent: { kind: agent.kind },
			startedAt: new Date(started).toISOString(),
			seconds: { total: 0, agent: 0 },
		};
		const decide = (stopped?: string) => {
			const { verdict, reasons } = decideVerdict({
				...(stopped !== undefined ? { stopped } : {}),
				review: report.changes,
				checks: report.checks.after,
				expectedCheckIds: task.checks.map((check) => check.id),
			});
			Object.assign(report, { verdict, reasons: reasons.map(plainLine) });
		};

		keepRunDir = true;
		progress("Running the checks on the base code");
		report.checks.before = await runChecks(base);
		const mismatch = options.signal?.aborted
			? "The run was cancelled."
			: controlMismatch(task.checks, report.checks.before);
		if (mismatch) {
			decide(mismatch);
			await records.settle(report, options.signal?.aborted ?? false);
			return finish(report, runDir, started);
		}

		try {
			progress("The agent is working");
			await records.start(store.baseCommit);
			const agentStart = Date.now();
			const timeout = AbortSignal.timeout(task.agentTimeoutSeconds * 1000);
			const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
			let stopped: string | undefined;
			try {
				const attached = attachProjectExecutor({
					taskStore: records.service.store.taskStore,
					taskId: records.taskId,
					executor: agent,
				});
				const result = await untilAborted(attached.execute({ runId, signal }), signal);
				if (result.outcome !== "completed")
					stopped = `The agent ${result.outcome}: ${result.reason ?? "no reason given"}`;
			} catch (error) {
				stopped = `The agent stopped with an error: ${(error as Error).message}`;
			}
			if (timeout.aborted) stopped = `The agent ran out of time (${task.agentTimeoutSeconds} s).`;
			report.seconds.agent = Math.round((Date.now() - agentStart) / 1000);
			report.agent = { kind: agent.kind, ...agent.summary };

			if (!stopped) {
				const branch = `factory/${runId}`;
				const candidate = await store.commitTree(work, branch, `${task.goal.split("\n")[0].slice(0, 72)}\n`);
				report.changes = reviewChanges(task, candidate.changed);
				report.commit = candidate.commit;
				report.branch = branch;
				writeFileSync(join(runDir, "change.diff"), candidate.diff);
			}
			if (!stopped && report.changes.changed.length > 0) {
				progress("Proving the change");
				// From the commit that would be delivered, not from the directory the agent wrote to.
				const verify = await store.writeTree(report.commit as string, "verify");
				if (heldOut) layOver(heldOut, heldOutFiles, verify);
				report.checks.after = await runChecks(verify);
			}
			decide(stopped);
			if (report.verdict === "proven") {
				progress("Running the checks on the base code again");
				report.checks.control = await runChecks(base);
				const flaky = controlMismatch(task.checks, report.checks.control);
				if (flaky) decide(`The checks are not reliable. ${flaky}`);
			}
			if (options.signal?.aborted) decide("The run was cancelled.");
		} catch (error) {
			decide(`The run stopped with an error: ${(error as Error).message}`);
		}
		try {
			await records.settle(report, options.signal?.aborted ?? false);
		} catch (error) {
			decide(`The result could not be recorded: ${(error as Error).message}`);
		}
		return finish(report, runDir, started);
	} finally {
		client.close();
		service?.close();
		for (const tree of ["base", "work", "verify"]) rmSync(join(runDir, tree), { recursive: true, force: true });
		if (!keepRunDir) rmSync(runDir, { recursive: true, force: true });
	}
}

/** An agent that ignores its signal must not keep the run waiting. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => setTimeout(() => reject(new Error("it did not stop when asked")), 10_000).unref();
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject);
	});
}

function finish(report: FactoryReport, runDir: string, started: number): FactoryRunResult {
	report.seconds.total = Math.round((Date.now() - started) / 1000);
	const reportPath = join(runDir, "report.md");
	writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, "\t")}\n`);
	writeFileSync(reportPath, formatFactoryReport(report));
	return { report, reportPath };
}

async function assertSandboxWorks(client: ExecutionHostClient): Promise<void> {
	let problem: string | null;
	try {
		const probe = await client.execute({
			request_id: randomUUID(),
			task_id: "factory-probe",
			attempt: 1,
			authority_digest: "none",
			argv: ["/usr/bin/true"],
			cwd: "/",
			mounts: [],
			limits: { timeout_ms: 10_000, max_output_bytes: 4096, allow_network: false },
		});
		problem = probe.exit_code === 0 ? null : (probe.error ?? `exit ${probe.exit_code}`);
	} catch (error) {
		problem = (error as Error).message;
	}
	if (problem) throw new FactoryTaskError(`The sandbox does not work, so nothing was run: ${problem}`);
}

/** The run's durable project records. Each command passes on the revision the last one returned. */
async function openRecords(service: ProjectService, projectId: string, task: FactoryTask, work: string) {
	let revision = 0;
	const command = (name: string) => ({
		commandId: `${projectId}:${name}`,
		expectedRevision: revision,
		actor: ACTOR,
		projectId,
	});
	const step = <T>(result: { revision: number; result: T }): T => {
		revision = result.revision;
		return result.result;
	};
	step(
		await service.createProject({
			commandId: `${projectId}:create`,
			expectedRevision: null,
			actor: ACTOR,
			input: { id: projectId, objective: task.goal },
		}),
	);
	const proposal = step(
		await service.proposeRevision({
			...command("propose"),
			input: {
				basedOnRevision: 0,
				rationale: "Checks declared in the task file before the agent starts",
				proposedDelta: {
					milestones: [
						{
							id: MILESTONE,
							title: task.id,
							acceptedScopeRevision: 1,
							dependencies: [],
							lifecycle: "ready",
							criteria: task.checks.map((check) => ({
								id: check.id,
								version: 1,
								statement: `'${check.id}' passes on the change`,
								evidenceClass: "functional-check",
								requiredAt: "completion",
								specification: {
									command: check.command,
									args: check.args,
									cwd: check.cwd,
									env: check.env,
									timeoutMs: check.timeoutSeconds * 1000,
								},
							})),
						},
					],
				},
			},
		}),
	);
	step(await service.acceptRevision({ ...command("accept"), proposalId: proposal.id }));
	const link = step(
		await service.linkTask({
			...command("link"),
			milestoneId: MILESTONE,
			taskInput: { objective: task.goal, workspaceCwd: work },
		}),
	);
	const grant: CapabilityGrant = {
		taskId: link.taskId,
		issuedBy: "external-authority",
		capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"]),
		filesystemScope: { workspaceRoot: work },
	};
	service.store.taskStore.recordGrant(link.taskId, grant);

	let attempt: { runId: string; attemptId: string; fencingToken: number } | undefined;
	return {
		service,
		taskId: link.taskId,
		async start(candidateBase: string): Promise<void> {
			const run = step(
				await service.startMilestone({ ...command("start"), milestoneId: MILESTONE, input: { candidateBase } }),
			);
			attempt = { runId: run.id, attemptId: run.attempts[0].id, fencingToken: run.attempts[0].fencingToken };
		},
		/** "failed" is never used: it makes the runtime dispatch another attempt that nobody asked for. */
		async settle(report: FactoryReport, cancelled: boolean): Promise<void> {
			if (!attempt) return;
			const reason = report.reasons.join(" ").slice(0, 2000);
			if (cancelled) {
				step(await service.cancelRun({ ...command("cancel"), runId: attempt.runId, input: { reason } }));
				return;
			}
			step(
				await service.settleAttempt({
					...command("settle"),
					...attempt,
					outcome: report.verdict === "proven" ? "completed" : "blocked",
					reason,
				}),
			);
		},
	};
}
