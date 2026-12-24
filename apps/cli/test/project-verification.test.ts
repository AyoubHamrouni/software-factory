import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ArtifactStore } from "@engineering-runtime/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleProjectCommand } from "../src/cli/project-commands.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	acceptRevision,
	createProject,
	getVerificationRuns,
	proposeRevision,
	verifyMilestone,
} from "../src/core/project-sdk.ts";
import { SupervisedVerificationExecutor } from "../src/core/project-verification.ts";
import { allowNetwork } from "./test-network-env.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const sourceResolverPath = resolve(__dirname, "source-resolver.ts");

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "project-verification-test-"));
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

describe("SupervisedVerificationExecutor", () => {
	it("executes successful check, bounds artifacts, and records host producer identity", async () => {
		const tempDir = createTempDir();
		const artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		const executor = new SupervisedVerificationExecutor(artifactStore);

		const run = await executor.executeCheck({
			projectId: "p1",
			milestoneId: "m1",
			taskId: "t1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c1",
			criterionVersion: 1,
			candidateTreeDigest: "dummy-digest",
			verifierDigest: "dummy-vdigest",
			command: process.execPath,
			args: ["-e", "console.log('tests passed completely'); process.exit(0);"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("passed");
		expect(run.exitCode).toBe(0);
		expect(run.producerIdentity).toBe("host:supervised-process");
		expect(run.stdoutArtifactHash).toBeDefined();

		const content = artifactStore.readText({
			sha256: run.stdoutArtifactHash!,
			mediaType: "text/plain; charset=utf-8",
			sizeBytes: 0,
			path: join(tempDir, "artifacts", "sha256", run.stdoutArtifactHash!),
		});
		expect(content).toContain("tests passed completely");
	});

	it("captures failing process exit and stores stderr artifact", async () => {
		const tempDir = createTempDir();
		const artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		const executor = new SupervisedVerificationExecutor(artifactStore);

		const run = await executor.executeCheck({
			projectId: "p1",
			milestoneId: "m1",
			taskId: "t1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c1",
			criterionVersion: 1,
			candidateTreeDigest: "dummy-digest",
			verifierDigest: "dummy-vdigest",
			command: process.execPath,
			args: ["-e", "console.error('failing assertion in test'); process.exit(2);"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("failed");
		expect(run.exitCode).toBe(2);
		expect(run.stderrArtifactHash).toBeDefined();

		const content = artifactStore.readText({
			sha256: run.stderrArtifactHash!,
			mediaType: "text/plain; charset=utf-8",
			sizeBytes: 0,
			path: join(tempDir, "artifacts", "sha256", run.stderrArtifactHash!),
		});
		expect(content).toContain("failing assertion in test");
	});

	it("handles process timeout safely and marks run as timeout", async () => {
		const tempDir = createTempDir();
		const artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		const executor = new SupervisedVerificationExecutor(artifactStore);

		const run = await executor.executeCheck({
			projectId: "p1",
			milestoneId: "m1",
			taskId: "t1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c1",
			criterionVersion: 1,
			candidateTreeDigest: "dummy-digest",
			verifierDigest: "dummy-vdigest",
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000);"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 100, // short timeout
			authority: "policy:local",
		});

		expect(run.status).toBe("timeout");
	});

	it("handles missing executable as inconclusive process failure", async () => {
		const tempDir = createTempDir();
		const artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		const executor = new SupervisedVerificationExecutor(artifactStore);

		const run = await executor.executeCheck({
			projectId: "p1",
			milestoneId: "m1",
			taskId: "t1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c1",
			criterionVersion: 1,
			candidateTreeDigest: "dummy-digest",
			verifierDigest: "dummy-vdigest",
			command: "nonexistent-command-binary-xyz-987",
			args: [],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("inconclusive");
	});

	it("truncates output exceeding byte threshold", async () => {
		const tempDir = createTempDir();
		const artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		// Set small limit of 500 bytes
		const executor = new SupervisedVerificationExecutor(artifactStore, 500);

		const run = await executor.executeCheck({
			projectId: "p1",
			milestoneId: "m1",
			taskId: "t1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c1",
			criterionVersion: 1,
			candidateTreeDigest: "dummy-digest",
			verifierDigest: "dummy-vdigest",
			command: process.execPath,
			args: ["-e", "console.log('x'.repeat(2000));"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("passed");
		const content = artifactStore.readText({
			sha256: run.stdoutArtifactHash!,
			mediaType: "text/plain; charset=utf-8",
			sizeBytes: 0,
			path: join(tempDir, "artifacts", "sha256", run.stdoutArtifactHash!),
		});
		expect(content).toContain("truncated by verification supervisor");
	});
});

describe("Project Verification SDK & CLI Commands", () => {
	async function createProjectWithTestCheck(dbPath: string, _candidateDir: string, exitCode = 0) {
		await createProject(
			{ id: "pv-proj", objective: "Project verification test" },
			{ databasePath: dbPath, actor: "tester" },
		);

		const prop = await proposeRevision(
			"pv-proj",
			1,
			{
				basedOnRevision: 0,
				rationale: "Add verified milestone",
				proposedDelta: {
					milestones: [
						{
							id: "m-checked",
							title: "Checked Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-check-1",
									version: 1,
									statement: "Process exits cleanly",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command: process.execPath,
										args: ["-e", `process.exit(${exitCode});`],
										timeoutMs: 5000,
									},
								},
							],
						},
					],
				},
			},
			{ databasePath: dbPath, actor: "tester" },
		);

		await acceptRevision("pv-proj", prop.result.id, 2, { databasePath: dbPath, actor: "tester" });
	}

	it("runs verification via SDK verifyMilestone and stores runs", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");

		await createProjectWithTestCheck(dbPath, tempDir, 0);

		const assessment = await verifyMilestone("pv-proj", "m-checked", {
			databasePath: dbPath,
			candidateWorkspaceDir: tempDir,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria["c-check-1"].status).toBe("satisfied");

		const runs = await getVerificationRuns("pv-proj", "m-checked", { databasePath: dbPath });
		expect(runs).toHaveLength(1);
		expect(runs[0].status).toBe("passed");
	});

	it("runs project verify CLI command (--json and human text)", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await createProjectWithTestCheck(dbPath, tempDir, 0);

		// 1. JSON output
		const handledJson = await handleProjectCommand([
			"project",
			"verify",
			"pv-proj",
			"--milestone",
			"m-checked",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledJson).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const jsonOutput = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(jsonOutput.projectId).toBe("pv-proj");
		expect(jsonOutput.milestoneId).toBe("m-checked");
		expect(jsonOutput.overallStatus).toBe("satisfied");
		expect(jsonOutput.criteria["c-check-1"].status).toBe("satisfied");

		// 2. Human text output
		logSpy.mockClear();
		const handledText = await handleProjectCommand([
			"project",
			"verify",
			"pv-proj",
			"--milestone",
			"m-checked",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
		]);

		expect(handledText).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const fullText = logSpy.mock.calls.map((c) => c[0]).join("\n");
		expect(fullText).toContain("Milestone 'm-checked' Verification Assessment:");
		expect(fullText).toContain("Overall Status: satisfied");
		expect(fullText).toContain("[SATISFIED] c-check-1 (v1)");
	});

	it("executes project verify in child process round-trip without provider", async () => {
		const tempDir = createTempDir();
		const agentDir = join(tempDir, "agent");
		const dbPath = join(agentDir, "tasks", "tasks.sqlite");

		await createProjectWithTestCheck(dbPath, tempDir, 0);

		const childResult = await runCliChildProcess(
			["project", "verify", "pv-proj", "--milestone", "m-checked", "--cwd", tempDir],
			{ env: { [ENV_AGENT_DIR]: agentDir } },
		);

		expect(childResult.code).toBe(0);
		expect(childResult.stdout).toContain("Milestone 'm-checked' Verification Assessment:");
		expect(childResult.stdout).toContain("Overall Status: satisfied");
	});

	it("records human review via CLI project review command", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await createProject(
			{ id: "pv-proj-rev", objective: "Human review test" },
			{ databasePath: dbPath, actor: "tester" },
		);

		const prop = await proposeRevision(
			"pv-proj-rev",
			1,
			{
				basedOnRevision: 0,
				rationale: "Add inspection milestone",
				proposedDelta: {
					milestones: [
						{
							id: "m-inspect",
							title: "Inspection Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-ui-review",
									version: 1,
									statement: "UI looks great",
									evidenceClass: "inspection",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
			{ databasePath: dbPath, actor: "tester" },
		);

		await acceptRevision("pv-proj-rev", prop.result.id, 2, { databasePath: dbPath, actor: "tester" });

		// Run project review CLI command
		const handledReview = await handleProjectCommand([
			"project",
			"review",
			"pv-proj-rev",
			"--milestone",
			"m-inspect",
			"--criterion",
			"c-ui-review",
			"--reviewer",
			"alice",
			"--decision",
			"approved",
			"--notes",
			"Looks good",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledReview).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const jsonOutput = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(jsonOutput.producerIdentity).toBe("human-reviewer");
		expect(jsonOutput.status).toBe("passed");

		// Run verify command - should now be satisfied
		logSpy.mockClear();
		const handledVerify = await handleProjectCommand([
			"project",
			"verify",
			"pv-proj-rev",
			"--milestone",
			"m-inspect",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
			"--json",
		]);

		expect(handledVerify).toBe(true);
		expect(process.exitCode).toBeFalsy();
		const verifyOutput = JSON.parse(logSpy.mock.calls[logSpy.mock.calls.length - 1][0]);
		expect(verifyOutput.overallStatus).toBe("satisfied");
		expect(verifyOutput.criteria["c-ui-review"].status).toBe("satisfied");
	});

	it("displays inconclusive state cleanly without process exit failure", async () => {
		const tempDir = createTempDir();
		const dbPath = join(tempDir, "runtime.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		// Milestone with a check that will not run (missing specification)
		await createProject(
			{ id: "pv-unverified", objective: "Unverified presentation test" },
			{ databasePath: dbPath, actor: "tester" },
		);

		const prop = await proposeRevision(
			"pv-unverified",
			1,
			{
				basedOnRevision: 0,
				rationale: "Add unverified milestone",
				proposedDelta: {
					milestones: [
						{
							id: "m-unverified",
							title: "Unverified Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-missing-spec",
									version: 1,
									statement: "Check with missing spec",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
			{ databasePath: dbPath, actor: "tester" },
		);

		await acceptRevision("pv-unverified", prop.result.id, 2, { databasePath: dbPath, actor: "tester" });

		const handled = await handleProjectCommand([
			"project",
			"verify",
			"pv-unverified",
			"--milestone",
			"m-unverified",
			"--cwd",
			tempDir,
			"--database-path",
			dbPath,
		]);

		expect(handled).toBe(true);
		expect(process.exitCode).toBeFalsy(); // Must not set error exit code
		const text = logSpy.mock.calls.map((c) => c[0]).join("\n");
		expect(text).toContain("Overall Status: inconclusive");
		expect(text).toContain("[INCONCLUSIVE] c-missing-spec (v1)");
	});
});
