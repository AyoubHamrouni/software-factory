import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleProjectCommand } from "../src/cli/project-commands.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	createProject,
	getProject,
	planProject,
	RevisionConflictError,
	recordSourceReference,
} from "../src/core/project-sdk.ts";
import { allowNetwork } from "./test-network-env.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const sourceResolverPath = resolve(__dirname, "source-resolver.ts");

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "project-planner-test-"));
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
			resolvePromise({ stdout, stderr, code });
		});
	});
}

describe("Project Planner SDK (08.3)", () => {
	it("executes read-only planning without mutating project storage", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		// Create base project
		await createProject(
			{
				id: "plan-sdk-1",
				objective: "Build resilient storage engine",
				brief: {
					version: 1,
					objective: "Build resilient storage engine",
					constraints: ["Offline deterministic only"],
					nonGoals: ["Cloud service"],
					unresolvedAssumptions: ["Local filesystem supports concurrent lockless readers"],
					proposer: "lead",
					createdAt: new Date().toISOString(),
				},
			},
			{ databasePath: dbPath, actor: "lead" },
		);

		// Record a source
		await recordSourceReference(
			"plan-sdk-1",
			{
				uri: "file://docs/storage-spec.md",
				content: "# Storage Engine\nMust use write-ahead log.",
				provenance: "architecture-team",
				accessScope: "project-local",
			},
			1,
			{ databasePath: dbPath, actor: "lead" },
		);

		// Execute planProject (read-only)
		const report = await planProject("plan-sdk-1", {
			databasePath: dbPath,
			budgetTokens: 10000,
			budgetWallTimeMs: 30000,
			purpose: "Initial milestone proposal",
		});

		expect(report.projectId).toBe("plan-sdk-1");
		expect(report.currentRevision).toBe(2);
		expect(report.objective).toBe("Build resilient storage engine");
		expect(report.proposal).toBeDefined();
		expect(report.proposal.status).toBe("proposed");
		expect(report.proposal.payloadDigest).toMatch(/^[a-f0-9]{64}$/);

		// Check proposed vs accepted facts
		expect(report.proposedVsAccepted.proposedMilestonesCount).toBe(1);
		expect(report.proposedVsAccepted.newMilestoneTitles).toHaveLength(1);
		expect(report.proposedVsAccepted.newMilestoneTitles[0]).toContain("Build resilient storage engine");

		// Check investigation tasks recommended for unresolved assumptions
		expect(report.investigationTasks).toHaveLength(1);
		expect(report.investigationTasks[0].relatedAssumption).toBe(
			"Local filesystem supports concurrent lockless readers",
		);
		expect(report.investigationTasks[0].reason).toContain("Unresolved assumption");

		// Check estimates
		expect(report.estimates).toBeDefined();
		expect(report.estimates?.totalTokens).toBeLessThanOrEqual(10000);
		expect(report.estimates?.totalWallTimeMs).toBeLessThanOrEqual(30000);

		// Verify read-only constraint: project revision remains unchanged at 2, no proposals recorded
		const project = await getProject("plan-sdk-1", { databasePath: dbPath });
		expect(project?.aggregateRevision).toBe(2);
		expect(Object.keys(project?.proposals ?? {})).toHaveLength(0);
		expect(report.commandResult).toBeUndefined();
	});

	it("atomically records proposal when propose: true is specified with expected revision", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProject(
			{
				id: "plan-prop-1",
				objective: "Verified planning with propose",
			},
			{ databasePath: dbPath, actor: "lead" },
		);

		// Propose revision via planner
		const report = await planProject("plan-prop-1", {
			databasePath: dbPath,
			propose: true,
			expectedRevision: 1,
			actor: "planner-agent",
		});

		expect(report.commandResult).toBeDefined();
		expect(report.commandResult?.projectId).toBe("plan-prop-1");
		expect(report.commandResult?.revision).toBe(2);

		// Project snapshot now has the proposal recorded in aggregate history
		const project = await getProject("plan-prop-1", { databasePath: dbPath });
		expect(project?.aggregateRevision).toBe(2);
		expect(Object.keys(project?.proposals ?? {})).toHaveLength(1);
		const prop = Object.values(project?.proposals ?? {})[0];
		expect(prop.status).toBe("proposed");
		expect(prop.proposer).toBe("planner-agent");

		// Wrong expected revision CAS conflict fails
		await expect(
			planProject("plan-prop-1", {
				databasePath: dbPath,
				propose: true,
				expectedRevision: 1, // Current is 2
			}),
		).rejects.toThrow(RevisionConflictError);
	});
});

describe("Project Plan CLI Command (08.3)", () => {
	it("executes project plan via handleProjectCommand in draft and propose modes", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// 1. Create project
		await handleProjectCommand([
			"project",
			"create",
			"--input",
			JSON.stringify({
				id: "cli-plan-p",
				objective: "CLI planning workflow",
				brief: {
					version: 1,
					objective: "CLI planning workflow",
					unresolvedAssumptions: ["Test assumption for investigation task"],
				},
			}),
			"--database-path",
			dbPath,
			"--json",
		]);
		logSpy.mockClear();

		// 2. Run plan in draft mode (read-only)
		const handledDraft = await handleProjectCommand([
			"project",
			"plan",
			"cli-plan-p",
			"--budget-tokens",
			"5000",
			"--purpose",
			"Slice 3 planning",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledDraft).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const draftJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(draftJson.projectId).toBe("cli-plan-p");
		expect(draftJson.proposal).toBeDefined();
		expect(draftJson.investigationTasks).toHaveLength(1);
		expect(draftJson.investigationTasks[0].relatedAssumption).toBe("Test assumption for investigation task");
		expect(draftJson.commandResult).toBeUndefined();
		logSpy.mockClear();

		// 3. Run plan with --propose
		const handledPropose = await handleProjectCommand([
			"project",
			"plan",
			"cli-plan-p",
			"--propose",
			"--expected-revision",
			"1",
			"--database-path",
			dbPath,
			"--json",
		]);
		expect(handledPropose).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const propJson = JSON.parse(logSpy.mock.calls[0][0]);
		expect(propJson.commandResult).toBeDefined();
		expect(propJson.commandResult.revision).toBe(2);
		logSpy.mockClear();

		// 4. Run plan with text output
		const handledText = await handleProjectCommand(["project", "plan", "cli-plan-p", "--database-path", dbPath]);
		expect(handledText).toBe(true);
		const output = logSpy.mock.calls.map((c) => c[0]).join("\n");
		expect(output).toContain("Plan Proposal for Project 'cli-plan-p'");
		expect(output).toContain("Proposed vs Accepted:");
	});

	it("executes project plan through spawned child process", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");

		// 1. Create project
		const createRes = await runCliChildProcess(
			[
				"project",
				"create",
				JSON.stringify({
					id: "child-plan-p",
					objective: "Child process plan objective",
					brief: {
						version: 1,
						objective: "Child process plan objective",
						unresolvedAssumptions: ["Assumption to investigate"],
					},
				}),
				"--json",
			],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(createRes.code).toBe(0);

		// 2. Execute plan (text mode)
		const planRes = await runCliChildProcess(["project", "plan", "child-plan-p"], {
			env: { [ENV_AGENT_DIR]: agentDir },
		});
		expect(planRes.code).toBe(0);
		expect(planRes.stdout).toContain("Plan Proposal for Project 'child-plan-p'");
		expect(planRes.stdout).toContain("Proposed vs Accepted:");
		expect(planRes.stdout).toContain("Investigation Tasks Recommended:");
		expect(planRes.stdout).toContain("Assumption to investigate");

		// 3. Execute plan with --propose
		const proposeRes = await runCliChildProcess(
			["project", "plan", "child-plan-p", "--propose", "--expected-revision", "1", "--json"],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);
		expect(proposeRes.code).toBe(0);
		const propJson = JSON.parse(proposeRes.stdout);
		expect(propJson.commandResult).toBeDefined();
		expect(propJson.commandResult.revision).toBe(2);

		// 4. Help output
		const helpRes = await runCliChildProcess(["project", "plan", "--help"], { env: { [ENV_AGENT_DIR]: agentDir } });
		expect(helpRes.code).toBe(0);
		expect(helpRes.stdout).toContain("Generate a sourced milestone proposal");
	});
});
