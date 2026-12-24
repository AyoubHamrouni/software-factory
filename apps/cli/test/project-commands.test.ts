import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleProjectCommand } from "../src/cli/project-commands.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	acceptRevision,
	createProject,
	getProject,
	getProjectEvents,
	getProjectEvidence,
	getProjectOverview,
	getProjectPlan,
	getProjectWork,
	getSourceContext,
	linkTask,
	listProjects,
	listSources,
	proposeRevision,
	recordDecision,
	recordSourceReference,
	resolveLocalActor,
	resolveProjectDatabasePath,
	revokeSourceReference,
	setLifecycle,
	startMilestoneRun,
} from "../src/core/project-sdk.ts";
import { allowNetwork } from "./test-network-env.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const sourceResolverPath = resolve(__dirname, "source-resolver.ts");

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "project-commands-test-"));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	allowNetwork();
	process.exitCode = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function runCliChildProcess(
	args: string[],
	options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const cwd = options.cwd ?? createTempDir();
	const agentDir = options.env?.[ENV_AGENT_DIR] ?? join(cwd, "agent");
	mkdirSync(agentDir, { recursive: true });

	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, ["--import", sourceResolverPath, cliPath, ...args], {
			cwd,
			env: {
				...process.env,
				ENGINEERING_RUNTIME_OFFLINE: "1",
				PI_OFFLINE: "1",
				[ENV_AGENT_DIR]: agentDir,
				...options.env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => {
			// Node.js <=23 prints an ExperimentalWarning for node:sqlite (plus
			// a `--trace-warnings` hint line) on stderr of every CLI child
			// process; CI runs Node 22 while newer runtimes stay silent. These
			// runtime notices are not CLI output: drop them so assertions
			// observe exactly what the CLI itself wrote.
			const filteredStderr = stderr
				.split("\n")
				.filter((line) => !line.includes("ExperimentalWarning") && !line.trimStart().startsWith("(Use `node"))
				.join("\n")
				.replace(/\n+$/, "");
			resolvePromise({ stdout, stderr: filteredStderr, code });
		});
	});
}

describe("Project SDK", () => {
	it("resolves local actor and database path cleanly", () => {
		const actor = resolveLocalActor();
		expect(typeof actor).toBe("string");
		expect(actor.length).toBeGreaterThan(0);

		const agentDir = createTempDir();
		const dbPath = resolveProjectDatabasePath({ agentDir });
		expect(dbPath).toBe(join(agentDir, "tasks", "tasks.sqlite"));
	});

	it("executes project lifecycle operations via SDK functions", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		const created = await createProject(
			{
				id: "sdk-proj-1",
				objective: "Test objective via SDK",
				repositoryIdentity: "github.com/test/repo",
			},
			{ databasePath: dbPath, actor: "sdk-tester" },
		);

		expect(created.projectId).toBe("sdk-proj-1");
		expect(created.revision).toBe(1);
		expect(created.result.id).toBe("sdk-proj-1");
		expect(created.result.ownerReference).toBe("sdk-tester");

		const fetched = await getProject("sdk-proj-1", { databasePath: dbPath });
		expect(fetched).toBeDefined();
		expect(fetched?.objective).toBe("Test objective via SDK");

		const list = await listProjects({ databasePath: dbPath });
		expect(list).toHaveLength(1);
		expect(list[0].id).toBe("sdk-proj-1");

		const events = await getProjectEvents("sdk-proj-1", { databasePath: dbPath });
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe("ProjectCreated");
	});

	it("proposes and accepts revisions via SDK functions", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{ id: "sdk-flow", objective: "SDK propose accept flow" },
			{ databasePath: dbPath, actor: "sdk-owner" },
		);

		const prop = await proposeRevision(
			"sdk-flow",
			1,
			{
				basedOnRevision: 1,
				rationale: "Initial milestone proposal",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c1",
									version: 1,
									statement: "Criteria 1",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
			{ databasePath: dbPath, actor: "sdk-owner" },
		);

		expect(prop.projectId).toBe("sdk-flow");
		expect(prop.revision).toBe(2);
		expect(prop.result.status).toBe("proposed");

		const accept = await acceptRevision("sdk-flow", prop.result.id, 2, { databasePath: dbPath, actor: "sdk-owner" });

		expect(accept.projectId).toBe("sdk-flow");
		expect(accept.revision).toBe(3);
		expect(accept.result.acceptedPlanRevision).toBe(1);
		expect(accept.result.lifecycle).toBe("active");
		expect(accept.result.milestones.m1.lifecycle).toBe("ready");
	});

	it("links tasks to projects via SDK linkTask", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{
				id: "sdk-link-proj",
				objective: "Test link task via SDK",
				repositoryIdentity: "github.com/test/repo",
			},
			{ databasePath: dbPath, actor: "sdk-owner" },
		);

		const linked = await linkTask("sdk-link-proj", {
			expectedRevision: 1,
			taskInput: {
				objective: "SDK created task",
				workspaceCwd: tempDir,
			},
			databasePath: dbPath,
			actor: "sdk-owner",
		});

		expect(linked.projectId).toBe("sdk-link-proj");
		expect(linked.revision).toBe(2);
		expect(linked.result.taskId).toBeDefined();
		expect(linked.result.disposition).toBe("active");
	});

	it("records decisions and transitions lifecycle via SDK functions", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{ id: "sdk-dec-life", objective: "Decisions and lifecycle" },
			{ databasePath: dbPath, actor: "sdk-owner" },
		);

		const dec = await recordDecision("sdk-dec-life", {
			expectedRevision: 1,
			action: "accepted",
			reason: "Use SQLite embedded storage",
			databasePath: dbPath,
			actor: "sdk-owner",
		});
		expect(dec.revision).toBe(2);
		expect(dec.result.action).toBe("accepted");

		const pause = await setLifecycle("sdk-dec-life", "paused", {
			expectedRevision: 2,
			databasePath: dbPath,
			actor: "sdk-owner",
		});
		expect(pause.revision).toBe(3);
		expect(pause.result.lifecycle).toBe("paused");

		const resume = await setLifecycle("sdk-dec-life", "active", {
			expectedRevision: 3,
			databasePath: dbPath,
			actor: "sdk-owner",
		});
		expect(resume.revision).toBe(4);
		expect(resume.result.lifecycle).toBe("active");

		const overview = await getProjectOverview("sdk-dec-life", { databasePath: dbPath });
		expect(overview).toBeDefined();
		expect(overview?.aggregateRevision).toBe(4);
		expect(overview?.lifecycle).toBe("active");
		expect(overview?.latestDecisions).toHaveLength(1);

		const plan = await getProjectPlan("sdk-dec-life", { databasePath: dbPath });
		expect(plan).toBeDefined();

		const work = await getProjectWork("sdk-dec-life", { databasePath: dbPath });
		expect(work).toBeDefined();

		const evidence = await getProjectEvidence("sdk-dec-life", { databasePath: dbPath });
		expect(evidence).toBeDefined();
	});
});

describe("Project CLI command handler", () => {
	it("ignores non-project commands", async () => {
		expect(await handleProjectCommand([])).toBe(false);
		expect(await handleProjectCommand(["chat"])).toBe(false);
		expect(await handleProjectCommand(["auth", "check"])).toBe(false);
	});

	it("displays help for project command", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const handled = await handleProjectCommand(["project", "--help"]);
		expect(handled).toBe(true);
		expect(logSpy).toHaveBeenCalled();
		expect(logSpy.mock.calls[0][0]).toContain("engineering-runtime project create");
	});

	it("exposes project serve help: loopback-only, local DB, one-time code", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const handled = await handleProjectCommand(["project", "serve", "--help"]);
		expect(handled).toBe(true);
		const output = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
		expect(output).toMatch(/engineering-runtime project serve/);
		expect(output).toMatch(/loopback/i);
		expect(output).toMatch(/one-time code/i);
		expect(output).toMatch(/--database-path/);
		// No remote-access option is offered: --host/--remote/--bind appear
		// only in the sentence stating they do not exist.
		expect(output).toMatch(/--host.*do not exist/);
		expect(output).not.toMatch(/--host </);
		expect(output).not.toMatch(/--remote </);
		expect(output).not.toMatch(/--bind </);
	});

	it("project serve has no remote-access flag: --host/--remote are rejected", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		for (const flag of ["--host", "--remote", "--bind"]) {
			process.exitCode = undefined;
			const handled = await handleProjectCommand(["project", "serve", flag, "0.0.0.0"]);
			expect(handled).toBe(true);
			expect(process.exitCode).toBe(1);
			expect(errSpy).toHaveBeenCalled();
			errSpy.mockClear();
		}
	});

	it("project serve rejects an invalid --port without starting a listener", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const handled = await handleProjectCommand(["project", "serve", "--port", "not-a-port"]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBe(1);
		expect(errSpy).toHaveBeenCalled();
	});

	it("creates, lists, and shows projects via handleProjectCommand", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create with --input flag
		const handledCreate = await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "cmd-p1", objective: "CLI created project" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledCreate).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const createJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(createJson.projectId).toBe("cmd-p1");
		expect(createJson.revision).toBe(1);
		expect(createJson.commandId).toBeDefined();
		expect(createJson.project.objective).toBe("CLI created project");

		logSpy.mockClear();

		// 2. Create with inline JSON positional arg
		const handledInline = await handleProjectCommand([
			"project",
			"create",
			JSON.stringify({ id: "cmd-p2", objective: "Inline created project" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledInline).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const inlineJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(inlineJson.projectId).toBe("cmd-p2");

		logSpy.mockClear();

		// 3. Create from file
		const filePath = join(tempDir, "project-spec.json");
		writeFileSync(filePath, JSON.stringify({ id: "cmd-p3", objective: "File created project" }));
		const handledFile = await handleProjectCommand([
			"project",
			"create",
			"--input",
			filePath,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledFile).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const fileJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(fileJson.projectId).toBe("cmd-p3");

		logSpy.mockClear();

		// 4. Show project
		const handledShow = await handleProjectCommand([
			"project",
			"show",
			"cmd-p1",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledShow).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const showJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(showJson.id).toBe("cmd-p1");
		expect(showJson.objective).toBe("CLI created project");

		logSpy.mockClear();

		// 5. List projects
		const handledList = await handleProjectCommand(["project", "list", "--database-path", dbPath, "--json"]);
		expect(handledList).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const listJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(listJson).toHaveLength(3);
		expect(listJson.map((p: { id: string }) => p.id)).toEqual(["cmd-p1", "cmd-p2", "cmd-p3"]);
	});

	it("reports a run status with its distinct cause and permitted actions via run-status", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const dbOpts = { databasePath: dbPath };
		await createProject({ id: "st-p1", objective: "status test" }, dbOpts);
		const proposed = await proposeRevision(
			"st-p1",
			1,
			{
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 0,
				rationale: "initial scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-1",
							title: "Milestone m-1",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 1,
									statement: "criterion c-1",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
			dbOpts,
		);
		await acceptRevision("st-p1", proposed.result.id, 2, dbOpts);
		const afterAccept = await getProject("st-p1", dbOpts);
		await linkTask("st-p1", {
			expectedRevision: afterAccept?.aggregateRevision ?? 3,
			milestoneId: "m-1",
			taskInput: { objective: "status task", workspaceCwd: "/workspace" },
			...dbOpts,
		});
		const afterLink = await getProject("st-p1", dbOpts);
		const started = await startMilestoneRun("st-p1", "m-1", afterLink?.aggregateRevision ?? 4, dbOpts);
		const runId = started.result.id;

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const handled = await handleProjectCommand([
			"project",
			"run-status",
			"st-p1",
			"--run",
			runId,
			"--database-path",
			dbPath,
		]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const text = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
		expect(text).toContain("missing-credential");
		expect(text).toContain("resolve-grant");

		logSpy.mockClear();
		const handledJson = await handleProjectCommand([
			"project",
			"run-status",
			"st-p1",
			"--run",
			runId,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledJson).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const statusJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(statusJson.cause).toBe("missing-credential");
		expect(statusJson.permittedActions).toContain("resolve-grant");
	});

	it("idempotently handles --command-id retry and rejects payload conflict", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const commandId = "retry-token-42";
		const inputPayload = JSON.stringify({ id: "idemp-p1", objective: "Idempotent project" });

		// Initial execution
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			inputPayload,
			"--command-id",
			commandId,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(process.exitCode).toBeFalsy();
		const initialJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(initialJson.commandId).toBe(commandId);
		expect(initialJson.revision).toBe(1);

		logSpy.mockClear();

		// Same command ID and same payload retry
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			inputPayload,
			"--command-id",
			commandId,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(process.exitCode).toBeFalsy();
		const retryJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(retryJson.commandId).toBe(commandId);
		expect(retryJson.revision).toBe(1);

		logSpy.mockClear();

		// Same command ID with conflicting payload
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "idemp-p1", objective: "Conflicting change" }),
			"--command-id",
			commandId,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(process.exitCode).toBe(1);
		expect(errSpy).toHaveBeenCalled();
	});

	it("handles errors gracefully and sets exitCode 1", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		// Missing input
		await handleProjectCommand(["project", "create", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		expect(errSpy).toHaveBeenCalled();

		process.exitCode = undefined;
		errSpy.mockClear();

		// Invalid JSON
		await handleProjectCommand(["project", "create", "--input", "invalid-json", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		expect(errSpy).toHaveBeenCalled();

		process.exitCode = undefined;
		errSpy.mockClear();

		// Show non-existent project
		await handleProjectCommand(["project", "show", "missing-id", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		expect(errSpy).toHaveBeenCalled();
	});

	it("proposes and accepts revisions via handleProjectCommand", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// Create project
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "cli-flow", objective: "CLI flow test" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		// Propose revision
		const propPayload = JSON.stringify({
			basedOnRevision: 1,
			rationale: "CLI proposal rationale",
			proposedDelta: {
				brief: { desiredOutcome: "Verified delivery" },
				milestones: [
					{
						id: "cli-m1",
						title: "CLI Milestone",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "cli-c1",
								version: 1,
								statement: "All checks green",
								evidenceClass: "functional-check",
								requiredAt: "completion",
							},
						],
					},
				],
			},
		});

		const handledProp = await handleProjectCommand([
			"project",
			"propose",
			"cli-flow",
			"--input",
			propPayload,
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledProp).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const propJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(propJson.projectId).toBe("cli-flow");
		expect(propJson.revision).toBe(2);
		expect(propJson.proposal.id).toBeDefined();
		const proposalId = propJson.proposal.id;
		logSpy.mockClear();

		// Accept revision
		const handledAccept = await handleProjectCommand([
			"project",
			"accept",
			"cli-flow",
			"--proposal",
			proposalId,
			"--expected-revision",
			"2",
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledAccept).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const acceptJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(acceptJson.projectId).toBe("cli-flow");
		expect(acceptJson.revision).toBe(3);
		expect(acceptJson.project.acceptedPlanRevision).toBe(1);
		expect(acceptJson.project.lifecycle).toBe("active");
		expect(acceptJson.project.milestones["cli-m1"].lifecycle).toBe("ready");
		logSpy.mockClear();

		// Show project reflects accepted commitments
		await handleProjectCommand(["project", "show", "cli-flow", "--database-path", dbPath, "--json"]);
		const showJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(showJson.aggregateRevision).toBe(3);
		expect(showJson.acceptedPlanRevision).toBe(1);
		expect(showJson.milestones["cli-m1"]).toBeDefined();
	});

	it("handles propose and accept errors and validation gracefully", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const _errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		// Missing project ID for propose
		await handleProjectCommand(["project", "propose", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// Missing expected revision for propose
		await handleProjectCommand(["project", "propose", "p1", "--input", "{}", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// Missing input for propose
		await handleProjectCommand(["project", "propose", "p1", "--expected-revision", "1", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// Missing proposal ID for accept
		await handleProjectCommand(["project", "accept", "p1", "--expected-revision", "1", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// Missing expected revision for accept
		await handleProjectCommand(["project", "accept", "p1", "--proposal", "prop1", "--database-path", dbPath]);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;
	});

	it("accepts with --expected-digest hash recheck and rejects mismatches", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "cli-digest", objective: "Digest flow test" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		const propPayload = JSON.stringify({
			basedOnRevision: 1,
			rationale: "digest proposal",
			proposedDelta: {
				milestones: [
					{
						id: "d-m1",
						title: "Digest Milestone",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "d-c1",
								version: 1,
								statement: "Digest criterion holds",
								evidenceClass: "functional-check",
								requiredAt: "completion",
							},
						],
					},
				],
			},
		});
		await handleProjectCommand([
			"project",
			"propose",
			"cli-digest",
			"--input",
			propPayload,
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);
		const propJson = JSON.parse(logSpy.mock.calls[0][0]);
		const proposalId = propJson.proposal.id;
		const digest = propJson.proposal.payloadDigest;
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		logSpy.mockClear();

		// Wrong digest is rejected
		await handleProjectCommand([
			"project",
			"accept",
			"cli-digest",
			"--proposal",
			proposalId,
			"--expected-revision",
			"2",
			"--expected-digest",
			"0".repeat(64),
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(process.exitCode).toBe(1);
		expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/digest|hash|mismatch/i);
		process.exitCode = undefined;
		logSpy.mockClear();
		errSpy.mockClear();

		// Correct digest is accepted
		const handled = await handleProjectCommand([
			"project",
			"accept",
			"cli-digest",
			"--proposal",
			proposalId,
			"--expected-revision",
			"2",
			"--expected-digest",
			digest,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const acceptJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(acceptJson.project.acceptedPlanRevision).toBe(1);
	});

	it("exports an accepted brief for task execution via export-brief", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "cli-brief", objective: "Brief export test" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		await handleProjectCommand(["project", "export-brief", "cli-brief", "--database-path", dbPath, "--json"]);
		const briefJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(briefJson.projectId).toBe("cli-brief");
		expect(briefJson.objective).toContain("Brief export test");
		expect(briefJson.criteria).toEqual(expect.any(Array));
		expect(briefJson.decisions).toEqual(expect.any(Array));
		expect(JSON.stringify(briefJson).toLowerCase()).not.toContain("transcript");
	});

	it("displays help for propose and accept subcommands", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		await handleProjectCommand(["project", "propose", "--help"]);
		expect(logSpy.mock.calls[0][0]).toContain("engineering-runtime project propose");
		logSpy.mockClear();

		await handleProjectCommand(["project", "accept", "--help"]);
		expect(logSpy.mock.calls[0][0]).toContain("engineering-runtime project accept");
	});
});

describe("Project CLI child process round-trip", () => {
	it("executes project create, show, and list through spawned child process", { timeout: 60000 }, async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");
		const _dbPath = join(agentDir, "tasks", "tasks.sqlite");

		// 1. Create project via CLI child process
		const createResult = await runCliChildProcess(
			[
				"project",
				"create",
				"--input",
				JSON.stringify({ id: "child-p1", objective: "Child process project" }),
				"--command-id",
				"child-cmd-1",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(createResult.code).toBe(0);
		expect(createResult.stderr).toBe("");
		const createJson = JSON.parse(createResult.stdout);
		expect(createJson.projectId).toBe("child-p1");
		expect(createJson.commandId).toBe("child-cmd-1");
		expect(createJson.revision).toBe(1);
		expect(createJson.eventIds).toEqual([1]);

		// 2. Show project via CLI child process
		const showResult = await runCliChildProcess(["project", "show", "child-p1", "--json"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});

		expect(showResult.code).toBe(0);
		expect(showResult.stderr).toBe("");
		const showJson = JSON.parse(showResult.stdout);
		expect(showJson.id).toBe("child-p1");
		expect(showJson.objective).toBe("Child process project");
		expect(showJson.lifecycle).toBe("draft");

		// 3. List projects via CLI child process
		const listResult = await runCliChildProcess(["project", "list", "--json"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});

		expect(listResult.code).toBe(0);
		expect(listResult.stderr).toBe("");
		const listJson = JSON.parse(listResult.stdout);
		expect(listJson).toHaveLength(1);
		expect(listJson[0].id).toBe("child-p1");

		// 4. Idempotent retry in child process
		const retryResult = await runCliChildProcess(
			[
				"project",
				"create",
				"--input",
				JSON.stringify({ id: "child-p1", objective: "Child process project" }),
				"--command-id",
				"child-cmd-1",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(retryResult.code).toBe(0);
		const retryJson = JSON.parse(retryResult.stdout);
		expect(retryJson.projectId).toBe("child-p1");
		expect(retryJson.revision).toBe(1);

		// 5. Conflicting retry in child process exits with code 1
		const conflictResult = await runCliChildProcess(
			[
				"project",
				"create",
				"--input",
				JSON.stringify({ id: "child-p1", objective: "Different objective" }),
				"--command-id",
				"child-cmd-1",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(conflictResult.code).toBe(1);
		expect(conflictResult.stderr).toContain("Command 'child-cmd-1' already executed with different payload");
	});

	it("executes project human-readable commands cleanly without model calls", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");

		const createResult = await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "text-p1", objective: "Text output project" })],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(createResult.code).toBe(0);
		expect(createResult.stdout).toContain("Created project 'text-p1'");
		expect(createResult.stdout).toContain("Command ID:");

		const listResult = await runCliChildProcess(["project", "list"], { env: { [ENV_AGENT_DIR]: agentDir } });

		expect(listResult.code).toBe(0);
		expect(listResult.stdout).toContain("text-p1");
		expect(listResult.stdout).toContain("draft");

		const showResult = await runCliChildProcess(["project", "show", "text-p1"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});

		expect(showResult.code).toBe(0);
		expect(showResult.stdout).toContain("Project: text-p1");
		expect(showResult.stdout).toContain("Objective: Text output project");
	});

	it(
		"executes project create, propose, accept, and show through spawned child process",
		{ timeout: 60000 },
		async () => {
			const tempDir = createTempDir();
			const agentDir = join(tempDir, "agent");

			// 1. Create project
			const createResult = await runCliChildProcess(
				[
					"project",
					"create",
					"--input",
					JSON.stringify({ id: "child-flow", objective: "Child flow project" }),
					"--json",
				],
				{ env: { [ENV_AGENT_DIR]: agentDir } },
			);
			expect(createResult.code).toBe(0);

			// 2. Propose revision
			const propResult = await runCliChildProcess(
				[
					"project",
					"propose",
					"child-flow",
					"--input",
					JSON.stringify({
						basedOnRevision: 1,
						rationale: "Child process proposal",
						proposedDelta: {
							brief: { desiredOutcome: "Child process success" },
							milestones: [
								{
									id: "cm1",
									title: "Child Milestone 1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: [],
									criteria: [
										{
											id: "cc1",
											version: 1,
											statement: "Criterion 1",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
								},
							],
						},
					}),
					"--expected-revision",
					"1",
					"--command-id",
					"prop-child-cmd-1",
					"--json",
				],
				{ env: { [ENV_AGENT_DIR]: agentDir } },
			);
			expect(propResult.code).toBe(0);
			const propJson = JSON.parse(propResult.stdout);
			expect(propJson.revision).toBe(2);
			const proposalId = propJson.proposal.id;

			// 3. Stale accept CAS fails with code 1
			const staleAcceptResult = await runCliChildProcess(
				["project", "accept", "child-flow", "--proposal", proposalId, "--expected-revision", "999", "--json"],
				{ env: { [ENV_AGENT_DIR]: agentDir } },
			);
			expect(staleAcceptResult.code).toBe(1);
			expect(staleAcceptResult.stderr).toContain("Revision conflict");

			// 4. Accept with correct revision 2 succeeds
			const acceptResult = await runCliChildProcess(
				[
					"project",
					"accept",
					"child-flow",
					"--proposal",
					proposalId,
					"--expected-revision",
					"2",
					"--command-id",
					"acc-child-cmd-1",
					"--json",
				],
				{ env: { [ENV_AGENT_DIR]: agentDir } },
			);
			expect(acceptResult.code).toBe(0);
			const acceptJson = JSON.parse(acceptResult.stdout);
			expect(acceptJson.revision).toBe(3);
			expect(acceptJson.project.acceptedPlanRevision).toBe(1);
			expect(acceptJson.project.lifecycle).toBe("active");
			expect(acceptJson.project.milestones.cm1.lifecycle).toBe("ready");

			// 5. Show project
			const showResult = await runCliChildProcess(["project", "show", "child-flow", "--json"], {
				env: { [ENV_AGENT_DIR]: agentDir },
			});
			expect(showResult.code).toBe(0);
			const showJson = JSON.parse(showResult.stdout);
			expect(showJson.aggregateRevision).toBe(3);
			expect(showJson.acceptedPlanRevision).toBe(1);
			expect(showJson.milestones.cm1).toBeDefined();
		},
	);

	it("executes propose and accept human-readable commands cleanly without model calls", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");

		await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "text-p2", objective: "Human readable text project" })],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		const propResult = await runCliChildProcess(
			[
				"project",
				"propose",
				"text-p2",
				"--input",
				JSON.stringify({
					id: "text-prop-1",
					basedOnRevision: 1,
					rationale: "Human readable rationale",
					proposedDelta: {},
				}),
				"--expected-revision",
				"1",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(propResult.code).toBe(0);
		expect(propResult.stdout).toContain("Proposed revision for project 'text-p2'");
		expect(propResult.stdout).toContain("Proposal ID: text-prop-1");
		expect(propResult.stdout).toContain("Aggregate Revision: 2");

		const acceptResult = await runCliChildProcess(
			["project", "accept", "text-p2", "--proposal", "text-prop-1", "--expected-revision", "2"],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(acceptResult.code).toBe(0);
		expect(acceptResult.stdout).toContain("Accepted proposal 'text-prop-1' for project 'text-p2'");
		expect(acceptResult.stdout).toContain("Aggregate Revision: 3");
		expect(acceptResult.stdout).toContain("Accepted Plan Revision: 1");
	});

	it("links tasks to projects via handleProjectCommand and child process", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create project
		await handleProjectCommand([
			"project",
			"create",
			JSON.stringify({ id: "cli-link-p", objective: "CLI link test" }),
			"--database-path",
			dbPath,
			"--json",
		]);

		// 2. Link task with auto-creation
		const handledLink = await handleProjectCommand([
			"project",
			"link-task",
			"cli-link-p",
			"--expected-revision",
			"1",
			"--objective",
			"CLI linked task",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledLink).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const linkJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(linkJson.projectId).toBe("cli-link-p");
		expect(linkJson.revision).toBe(2);
		expect(linkJson.result.taskId).toBeDefined();
		expect(linkJson.result.disposition).toBe("active");

		// 3. Reject missing expected revision
		logSpy.mockClear();
		const handledMissingRev = await handleProjectCommand([
			"project",
			"link-task",
			"cli-link-p",
			"--database-path",
			dbPath,
		]);
		expect(handledMissingRev).toBe(true);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// 4. Test child process execution
		const agentDir = join(tempDir, "agent");
		await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "child-link-p", objective: "Child process link test" })],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		const childLinkResult = await runCliChildProcess(
			[
				"project",
				"link-task",
				"child-link-p",
				"--expected-revision",
				"1",
				"--objective",
				"Child process task",
				"--cwd",
				tempDir,
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(childLinkResult.code).toBe(0);
		expect(childLinkResult.stdout).toContain("Task linked to project 'child-link-p'");
		expect(childLinkResult.stdout).toContain("Task ID:");
		expect(childLinkResult.stdout).toContain("Aggregate Revision: 2");
	});

	it("records decisions and inspects overview via handleProjectCommand and child process", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create project
		await handleProjectCommand([
			"project",
			"create",
			JSON.stringify({ id: "cli-dec-p", objective: "CLI decision test" }),
			"--database-path",
			dbPath,
			"--json",
		]);

		// 2. Record decision
		const handledDec = await handleProjectCommand([
			"project",
			"decide",
			"cli-dec-p",
			"--action",
			"accepted",
			"--reason",
			"Decided on SQLite",
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledDec).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const decJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(decJson.projectId).toBe("cli-dec-p");
		expect(decJson.revision).toBe(2);
		expect(decJson.result.action).toBe("accepted");
		expect(decJson.result.reason).toBe("Decided on SQLite");

		// 3. Overview command (--json)
		const handledOverview = await handleProjectCommand([
			"project",
			"overview",
			"cli-dec-p",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledOverview).toBe(true);
		const overviewJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(overviewJson.projectId).toBe("cli-dec-p");
		expect(overviewJson.aggregateRevision).toBe(2);
		expect(overviewJson.latestDecisions).toHaveLength(1);

		// 4. Test child process execution for decide and overview
		const agentDir = join(tempDir, "agent");
		await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "child-dec-p", objective: "Child process decision test" })],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		const childDecResult = await runCliChildProcess(
			[
				"project",
				"decide",
				"child-dec-p",
				"--action",
				"accepted",
				"--reason",
				"Child decided",
				"--expected-revision",
				"1",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(childDecResult.code).toBe(0);
		expect(childDecResult.stdout).toContain("Recorded decision for project 'child-dec-p'");
		expect(childDecResult.stdout).toContain("Action: accepted");
		expect(childDecResult.stdout).toContain("Aggregate Revision: 2");

		const childOverviewResult = await runCliChildProcess(["project", "overview", "child-dec-p"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});

		expect(childOverviewResult.code).toBe(0);
		expect(childOverviewResult.stdout).toContain("Overview for project 'child-dec-p':");
		expect(childOverviewResult.stdout).toContain("Lifecycle: draft");
		expect(childOverviewResult.stdout).toContain("Aggregate Revision: 2");
	});

	it("controls lifecycle transitions (pause, resume, archive) and guards task linking", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create project
		await handleProjectCommand([
			"project",
			"create",
			JSON.stringify({ id: "cli-life-p", objective: "Lifecycle guard test" }),
			"--database-path",
			dbPath,
			"--json",
		]);

		// 2. Pause project
		const handledPause = await handleProjectCommand([
			"project",
			"pause",
			"cli-life-p",
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledPause).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const pauseJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(pauseJson.project.lifecycle).toBe("paused");
		expect(pauseJson.revision).toBe(2);

		// 3. Verify task linking is blocked when paused
		const handledBlockedLink = await handleProjectCommand([
			"project",
			"link-task",
			"cli-life-p",
			"--expected-revision",
			"2",
			"--objective",
			"Should be blocked",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
		]);
		expect(handledBlockedLink).toBe(true);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// 4. Resume project
		const handledResume = await handleProjectCommand([
			"project",
			"resume",
			"cli-life-p",
			"--expected-revision",
			"2",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledResume).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const resumeJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(resumeJson.project.lifecycle).toBe("active");
		expect(resumeJson.revision).toBe(3);

		// 5. Task linking now succeeds
		const handledAllowedLink = await handleProjectCommand([
			"project",
			"link-task",
			"cli-life-p",
			"--expected-revision",
			"3",
			"--objective",
			"Should succeed now",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledAllowedLink).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const linkJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(linkJson.revision).toBe(4);

		// 6. Archive project
		const handledArchive = await handleProjectCommand([
			"project",
			"archive",
			"cli-life-p",
			"--expected-revision",
			"4",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledArchive).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const archiveJson = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(archiveJson.project.lifecycle).toBe("archived");
		expect(archiveJson.revision).toBe(5);

		// 7. Verify task linking is blocked when archived
		const handledArchiveBlockedLink = await handleProjectCommand([
			"project",
			"link-task",
			"cli-life-p",
			"--expected-revision",
			"5",
			"--objective",
			"Should be blocked in archive",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
		]);
		expect(handledArchiveBlockedLink).toBe(true);
		expect(process.exitCode).toBe(1);
		process.exitCode = undefined;

		// 8. Test child process pause and resume
		const agentDir = join(tempDir, "agent");
		await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "child-life-p", objective: "Child process lifecycle" })],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		const childPause = await runCliChildProcess(["project", "pause", "child-life-p", "--expected-revision", "1"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});
		expect(childPause.code).toBe(0);
		expect(childPause.stdout).toContain("Project 'child-life-p' lifecycle set to 'paused'");
	});
});

describe("Project Source References (CLI and SDK)", () => {
	it("registers, lists, and revokes source references via SDK", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const artifactDir = join(tempDir, "artifacts");

		await createProject(
			{ id: "src-sdk-proj", objective: "SDK Source Test" },
			{ databasePath: dbPath, actor: "sdk-owner" },
		);

		const added = await recordSourceReference(
			"src-sdk-proj",
			{
				uri: "file://docs/architecture.md",
				content: "# Architecture\nDeterministic runtime.",
				provenance: "local-user",
				accessScope: "project-local",
			},
			1,
			{
				databasePath: dbPath,
				artifactDirectory: artifactDir,
				actor: "sdk-owner",
			},
		);

		expect(added.projectId).toBe("src-sdk-proj");
		expect(added.revision).toBe(2);
		expect(added.result.uri).toBe("file://docs/architecture.md");
		expect(added.result.contentArtifactHash).toBeDefined();
		expect(added.result.digest).toMatch(/^[a-f0-9]{64}$/);

		const sources = await listSources("src-sdk-proj", { databasePath: dbPath });
		expect(sources).toHaveLength(1);
		expect(sources[0].id).toBe(added.result.id);
		expect(sources[0].revoked).toBe(false);

		const context = await getSourceContext("src-sdk-proj", {
			databasePath: dbPath,
			artifactDirectory: artifactDir,
		});
		expect(context).toBeDefined();
		expect(context?.activeSources).toHaveLength(1);
		expect(context?.activeSources[0].content).toContain("Deterministic runtime.");

		const revoked = await revokeSourceReference("src-sdk-proj", added.result.id, 2, {
			reason: "Superceded by v2 doc",
			databasePath: dbPath,
			actor: "sdk-owner",
		});
		expect(revoked.revision).toBe(3);
		expect(revoked.result.revoked).toBe(true);
		expect(revoked.result.revocationReason).toBe("Superceded by v2 doc");

		const activeOnly = await listSources("src-sdk-proj", { databasePath: dbPath });
		expect(activeOnly).toHaveLength(0);

		const allSources = await listSources("src-sdk-proj", {
			includeRevoked: true,
			databasePath: dbPath,
		});
		expect(allSources).toHaveLength(1);
		expect(allSources[0].revoked).toBe(true);
	});

	it("executes source-add, source-list, and source-revoke via handleProjectCommand", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// Create project
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "src-cmd-proj", objective: "CLI Source Project" }),
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		// Add source with inline content
		const docPath = join(tempDir, "spec.md");
		writeFileSync(docPath, "# Product Spec\nBuild verifiable systems.");

		const handledAdd = await handleProjectCommand([
			"project",
			"source-add",
			"src-cmd-proj",
			"--uri",
			"file://docs/spec.md",
			"--file",
			docPath,
			"--provenance",
			"architecture-team",
			"--scope",
			"project-local",
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledAdd).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const addJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(addJson.projectId).toBe("src-cmd-proj");
		expect(addJson.revision).toBe(2);
		expect(addJson.source.uri).toBe("file://docs/spec.md");
		expect(addJson.source.provenance).toBe("architecture-team");
		const sourceId = addJson.source.id;
		logSpy.mockClear();

		// List sources
		const handledList = await handleProjectCommand([
			"project",
			"source-list",
			"src-cmd-proj",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledList).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const listJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(listJson).toHaveLength(1);
		expect(listJson[0].id).toBe(sourceId);
		logSpy.mockClear();

		// Revoke source
		const handledRevoke = await handleProjectCommand([
			"project",
			"source-revoke",
			"src-cmd-proj",
			"--source-id",
			sourceId,
			"--reason",
			"Obsolete document",
			"--expected-revision",
			"2",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledRevoke).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const revokeJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(revokeJson.projectId).toBe("src-cmd-proj");
		expect(revokeJson.revision).toBe(3);
		expect(revokeJson.source.revoked).toBe(true);
		expect(revokeJson.source.revocationReason).toBe("Obsolete document");
		logSpy.mockClear();

		// List sources without revoked -> empty
		await handleProjectCommand(["project", "source-list", "src-cmd-proj", "--database-path", dbPath, "--json"]);
		const emptyList = JSON.parse(logSpy.mock.calls[0][0]);
		expect(emptyList).toHaveLength(0);
		logSpy.mockClear();

		// List sources with --include-revoked -> 1 item
		await handleProjectCommand([
			"project",
			"source-list",
			"src-cmd-proj",
			"--include-revoked",
			"--database-path",
			dbPath,
			"--json",
		]);
		const withRevoked = JSON.parse(logSpy.mock.calls[0][0]);
		expect(withRevoked).toHaveLength(1);
		expect(withRevoked[0].id).toBe(sourceId);
	});

	it("executes source operations through spawned child process", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");

		// 1. Create project
		const createRes = await runCliChildProcess(
			[
				"project",
				"create",
				JSON.stringify({ id: "child-src-proj", objective: "Child process source test" }),
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(createRes.code).toBe(0);

		// 2. Add source
		const addRes = await runCliChildProcess(
			[
				"project",
				"source-add",
				"child-src-proj",
				"--uri",
				"note://assumptions/1",
				"--content",
				"All nodes have local disk access.",
				"--expected-revision",
				"1",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(addRes.code).toBe(0);
		const addJson = JSON.parse(addRes.stdout);
		expect(addJson.source.uri).toBe("note://assumptions/1");
		const sourceId = addJson.source.id;

		// 3. List source (text output)
		const listRes = await runCliChildProcess(["project", "source-list", "child-src-proj"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});
		expect(listRes.code).toBe(0);
		expect(listRes.stdout).toContain("[ACTIVE]");
		expect(listRes.stdout).toContain("note://assumptions/1");

		// 4. Revoke source
		const revokeRes = await runCliChildProcess(
			[
				"project",
				"source-revoke",
				"child-src-proj",
				"--source-id",
				sourceId,
				"--reason",
				"Assumption invalidated by architecture change",
				"--expected-revision",
				"2",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(revokeRes.code).toBe(0);
		const revokeJson = JSON.parse(revokeRes.stdout);
		expect(revokeJson.source.revoked).toBe(true);

		// 5. Help output for source commands
		const helpRes = await runCliChildProcess(["project", "source-add", "--help"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});
		expect(helpRes.code).toBe(0);
	});
});

describe("Project Diff and Replan (CLI and SDK)", () => {
	it("previews proposal impact via SDK and CLI diff command", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create project
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({ id: "diff-proj", objective: "Impact preview test" }),
			"--database-path",
			dbPath,
			"--json",
		]);

		// 2. Submit initial proposal and accept it
		const initPropRes = await handleProjectCommand([
			"project",
			"propose",
			"diff-proj",
			"--input",
			JSON.stringify({
				id: "init-prop",
				basedOnRevision: 1,
				rationale: "Initial plan",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone One",
							criteria: [
								{
									id: "c1",
									version: 1,
									statement: "Spec complete",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
							dependencies: [],
							budgetAllocation: { tokens: 1000, wallTimeMs: 2000, amount: 10 },
						},
					],
				},
			}),
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(initPropRes).toBe(true);

		await handleProjectCommand([
			"project",
			"accept",
			"diff-proj",
			"--proposal",
			"init-prop",
			"--expected-revision",
			"2",
			"--database-path",
			dbPath,
			"--json",
		]);

		// 3. Propose a second revision that modifies m1 and introduces m2
		await handleProjectCommand([
			"project",
			"propose",
			"diff-proj",
			"--input",
			JSON.stringify({
				id: "rev-prop",
				basedOnRevision: 3,
				rationale: "Add milestone and refine criterion",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone One (Refined)",
							criteria: [
								{
									id: "c1",
									version: 2,
									statement: "Spec complete and audited",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
							dependencies: [],
							budgetAllocation: { tokens: 1200, wallTimeMs: 2500, amount: 12 },
						},
						{
							id: "m2",
							title: "Milestone Two",
							criteria: [
								{
									id: "c2",
									version: 1,
									statement: "Build passes",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
							dependencies: ["m1"],
							budgetAllocation: { tokens: 800, wallTimeMs: 1500, amount: 8 },
						},
					],
				},
			}),
			"--expected-revision",
			"3",
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		// 4. Run `project diff` via CLI (--json)
		const diffHandled = await handleProjectCommand([
			"project",
			"diff",
			"diff-proj",
			"--proposal",
			"rev-prop",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(diffHandled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const diffJson = JSON.parse(logSpy.mock.calls[0][0]);

		expect(diffJson.proposalId).toBe("rev-prop");
		expect(diffJson.projectId).toBe("diff-proj");
		expect(diffJson.workDiff.added.map((m: { id: string }) => m.id)).toEqual(["m2"]);
		expect(diffJson.workDiff.modified.map((m: { id: string }) => m.id)).toEqual(["m1"]);
		expect(diffJson.criteriaDiff.modified.map((c: { id: string }) => c.id)).toEqual(["c1"]);
		expect(diffJson.evidenceInvalidations).toHaveLength(1);
		expect(diffJson.evidenceInvalidations[0].criterionId).toBe("c1");
		expect(diffJson.budgetDiff.currentTokens).toBe(1000);
		expect(diffJson.budgetDiff.proposedTokens).toBe(2000);
		expect(diffJson.budgetDiff.tokensDelta).toBe(1000);
		logSpy.mockClear();

		// 5. Test diff in text mode
		const diffTextHandled = await handleProjectCommand([
			"project",
			"diff",
			"diff-proj",
			"--proposal",
			"rev-prop",
			"--database-path",
			dbPath,
		]);
		expect(diffTextHandled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const textLogs = logSpy.mock.calls.map((c) => c[0]).join("\n");
		expect(textLogs).toContain("Revision Impact Preview for Proposal 'rev-prop'");
		expect(textLogs).toContain("+ [ADDED] Milestone Two (m2)");
		expect(textLogs).toContain("* [MODIFIED] Milestone One (Refined) (m1)");
		expect(textLogs).toContain("Evidence Invalidations");
		expect(textLogs).toContain("Tokens: 1000 -> 2000 (delta: 1000)");
		logSpy.mockClear();
	});

	it("executes project replan command and spawned child processes", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");

		// 1. Create project via child process
		const createRes = await runCliChildProcess(
			["project", "create", JSON.stringify({ id: "child-replan-proj", objective: "Child replan test" }), "--json"],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(createRes.code).toBe(0);

		// 2. Run `project replan` via child process (--json)
		const replanRes = await runCliChildProcess(
			[
				"project",
				"replan",
				"child-replan-proj",
				"--input",
				JSON.stringify({
					id: "child-replan-prop-1",
					rationale: "Replan via CLI child process",
					proposedDelta: {
						milestones: [
							{
								id: "step-1",
								title: "Initial Step",
								criteria: [
									{
										id: "crit-s1",
										version: 1,
										statement: "Step 1 complete",
										evidenceClass: "functional-check",
										requiredAt: "completion",
									},
								],
								dependencies: [],
							},
						],
					},
				}),
				"--expected-revision",
				"1",
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(replanRes.code).toBe(0);
		const replanJson = JSON.parse(replanRes.stdout);
		expect(replanJson.proposal.result.id).toBe("child-replan-prop-1");
		expect(replanJson.proposal.revision).toBe(2);
		expect(replanJson.impact.workDiff.added).toHaveLength(1);
		expect(replanJson.impact.deterministicImpact.length).toBeGreaterThan(0);

		// 3. Diff via child process
		const diffRes = await runCliChildProcess(
			["project", "diff", "child-replan-proj", "--proposal", "child-replan-prop-1"],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(diffRes.code).toBe(0);
		expect(diffRes.stdout).toContain("Revision Impact Preview for Proposal 'child-replan-prop-1'");
		expect(diffRes.stdout).toContain("Initial Step");
	});

	it("imports an authenticated adapter response offline via project feedback-import (replay-safe)", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{
				id: "fb-import-proj",
				objective: "Feedback import via CLI",
				repositoryIdentity: "engineering-runtime/repo",
			},
			{ databasePath: dbPath, actor: "cli-owner" },
		);
		const prop = await proposeRevision(
			"fb-import-proj",
			1,
			{
				basedOnRevision: 1,
				rationale: "Milestone for feedback linkage",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c1",
									version: 1,
									statement: "Criteria 1",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
			{ databasePath: dbPath, actor: "cli-owner" },
		);
		await acceptRevision("fb-import-proj", prop.result.id, 2, {
			databasePath: dbPath,
			actor: "cli-owner",
		});

		const fixturePath = join(tempDir, "review.json");
		writeFileSync(
			fixturePath,
			JSON.stringify({
				action: "submitted",
				review: {
					id: 424242,
					state: "commented",
					body: "Looks good overall; please re-check the retry bound.",
					commit_id: "abc123def456",
				},
				pull_request: {
					number: 7,
					title: "Fix retry bound",
					head: { ref: "fix/retry-bound", sha: "abc123def456" },
				},
				repository: { full_name: "engineering-runtime/repo" },
			}),
		);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		process.exitCode = undefined;
		const handled = await handleProjectCommand([
			"project",
			"feedback-import",
			"fb-import-proj",
			"--milestone",
			"m1",
			"--file",
			fixturePath,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const first = JSON.parse(logSpy.mock.calls[0][0]);
		expect(first.stableId).toContain("424242");
		expect(first.projectId).toBe("fb-import-proj");
		expect(first.milestoneId).toBe("m1");
		expect(first.repository).toBe("engineering-runtime/repo");
		expect(first.duplicate).toBe(false);
		expect(first.receipt).toBeDefined();

		// Replaying the same authenticated response is a single effect.
		logSpy.mockClear();
		process.exitCode = undefined;
		const handledReplay = await handleProjectCommand([
			"project",
			"feedback-import",
			"fb-import-proj",
			"--milestone",
			"m1",
			"--file",
			fixturePath,
			"--command-id",
			"fb-import-replay-cmd",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledReplay).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const second = JSON.parse(logSpy.mock.calls[0][0]);
		expect(second.duplicate).toBe(true);
		expect(second.receipt).toBe(first.receipt);
		expect(second.stableId).toBe(first.stableId);
	});

	it("records, corrects, lists, and rebuilds observations via project observe (offline)", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{ id: "obs-cli-proj", objective: "Observation lifecycle via CLI" },
			{ databasePath: dbPath, actor: "cli-owner" },
		);

		const observation = {
			source: "user-interview-7",
			collector: "field-team",
			collectedAt: "2026-09-01T10:00:00.000Z",
			window: "2026-08-25/2026-09-01",
			subject: "checkout-flow",
			cohort: "beta-cohort-3",
			criterionId: "c-latency",
			method: "moderated usability session with timed task completion",
			artifactRef: "artifact:session-recording-7",
			limitations: ["n=5 participants", "lab network, not production"],
			accessScope: "project-local",
			provenance: "testimony",
			result: "unknown",
		};
		const inputPath = join(tempDir, "observation.json");
		writeFileSync(inputPath, JSON.stringify(observation));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		process.exitCode = undefined;
		const handled = await handleProjectCommand([
			"project",
			"observe",
			"obs-cli-proj",
			"--input",
			inputPath,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handled).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const recorded = JSON.parse(logSpy.mock.calls[0][0]);
		expect(recorded.observationId).toBeDefined();
		expect(recorded.observation.method).toBe("moderated usability session with timed task completion");
		expect(recorded.observation.limitations).toEqual(["n=5 participants", "lab network, not production"]);
		expect(recorded.observation.provenance).toBe("testimony");

		// Explicit correction supersedes; the prior row keeps its history.
		const correctedInput = { ...observation, result: "38s median" };
		const correctedPath = join(tempDir, "correction.json");
		writeFileSync(correctedPath, JSON.stringify(correctedInput));
		logSpy.mockClear();
		process.exitCode = undefined;
		const handledCorrect = await handleProjectCommand([
			"project",
			"observe-correct",
			"obs-cli-proj",
			"--observation",
			recorded.observationId,
			"--input",
			correctedPath,
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledCorrect).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const corrected = JSON.parse(logSpy.mock.calls[0][0]);
		expect(corrected.observation.supersedes).toBe(recorded.observationId);
		expect(corrected.observation.result).toBe("38s median");

		// List shows both rows with the supersede pointer; rebuild is discard-safe.
		logSpy.mockClear();
		const handledList = await handleProjectCommand([
			"project",
			"observe-list",
			"obs-cli-proj",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledList).toBe(true);
		const listed = JSON.parse(logSpy.mock.calls[0][0]);
		expect(listed.observations).toHaveLength(2);
		expect(listed.observations[0].supersededBy).toBe(corrected.observationId);

		logSpy.mockClear();
		const handledRebuild = await handleProjectCommand([
			"project",
			"observe-rebuild",
			"obs-cli-proj",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledRebuild).toBe(true);
		const rebuilt = JSON.parse(logSpy.mock.calls[0][0]);
		expect(rebuilt.projection.active).toHaveLength(1);
		expect(rebuilt.projection.active[0].id).toBe(corrected.observationId);
		expect(rebuilt.projection.active[0].result).toBe("38s median");
	});

	it("evaluates learning assessments and generates follow-up proposals via project learn/learn-propose (offline)", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{ id: "learn-cli-proj", objective: "Learning connection via CLI" },
			{ databasePath: dbPath, actor: "cli-owner" },
		);

		const observation = {
			source: "field-research-5",
			collector: "ux-team",
			collectedAt: "2026-09-01T10:00:00.000Z",
			window: "2026-08-25/2026-09-01",
			subject: "checkout-ux",
			cohort: "beta-testers",
			outcomeHypothesis: "quick-checkout-flow",
			method: "moderated usability evaluation",
			limitations: ["n=6 users"],
			accessScope: "project-local",
			provenance: "testimony",
			result: "contradicted",
		};
		const inputPath = join(tempDir, "observation.json");
		writeFileSync(inputPath, JSON.stringify(observation));

		await handleProjectCommand([
			"project",
			"observe",
			"learn-cli-proj",
			"--input",
			inputPath,
			"--database-path",
			dbPath,
			"--json",
		]);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		process.exitCode = undefined;

		const handledLearn = await handleProjectCommand([
			"project",
			"learn",
			"learn-cli-proj",
			"--question",
			"Does quick checkout satisfy usability needs?",
			"--window",
			"2026-08-25/2026-09-01",
			"--subject",
			"checkout-ux",
			"--hypothesis",
			"quick-checkout-flow",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledLearn).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const assessment = JSON.parse(logSpy.mock.calls[0][0]);
		expect(assessment.status).toBe("contradicted");
		expect(assessment.recommendation).toBe("stop");
		expect(assessment.usabilityObservationIds).toHaveLength(1);
		expect(assessment.functionalityObservationIds).toHaveLength(0);

		logSpy.mockClear();
		process.exitCode = undefined;

		const handledPropose = await handleProjectCommand([
			"project",
			"learn-propose",
			"learn-cli-proj",
			"--question",
			"Does quick checkout satisfy usability needs?",
			"--window",
			"2026-08-25/2026-09-01",
			"--subject",
			"checkout-ux",
			"--hypothesis",
			"quick-checkout-flow",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledPropose).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const propOut = JSON.parse(logSpy.mock.calls[0][0]);
		expect(propOut.proposal.id).toBeDefined();
		expect(propOut.proposal.rationale).toContain(assessment.citedObservationIds[0]);
	});
});
