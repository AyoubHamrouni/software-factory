import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { ProjectService } from "../src/project/service.ts";
import { ProjectNotFoundError, ProjectStateError, ValidationError } from "../src/project/store.ts";
import { computeWorkspaceTreeDigest, VerificationRunner } from "../src/verification/runner.ts";
import type { VerificationExecutor, VerificationRequest, VerificationRun } from "../src/verification/types.ts";

describe("Verification Runner (07.2)", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;
	let service: ProjectService;
	let dbPath: string;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "verification-runner-test-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		dbPath = join(tempDir, "runtime.sqlite");
		service = await ProjectService.open(dbPath);
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function setupProjectWithMilestone(command?: string, args: string[] = []) {
		await service.createProject({
			commandId: "cmd-p-vr",
			expectedRevision: null,
			actor: "tester",
			input: {
				id: "proj-vr",
				objective: "Verify runner test",
			},
		});

		const propRes = await service.proposeRevision({
			commandId: "cmd-prop-vr",
			expectedRevision: 1,
			actor: "tester",
			projectId: "proj-vr",
			input: {
				basedOnRevision: 0,
				rationale: "Initial plan",
				proposedDelta: {
					milestones: [
						{
							id: "m-vr-1",
							title: "Milestone to verify",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-vr-1",
									version: 1,
									statement: "Unit tests pass",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: command
										? {
												command,
												args,
												timeoutMs: 5000,
											}
										: undefined,
								},
							],
						},
					],
				},
			},
		});

		await service.acceptRevision({
			commandId: "cmd-acc-vr",
			expectedRevision: 2,
			actor: "tester",
			projectId: "proj-vr",
			proposalId: propRes.result.id,
		});
	}

	it("computes deterministic tree digest across workspace files", () => {
		const workspace = join(tempDir, "workspace");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "index.ts"), "console.log('hello');");
		writeFileSync(join(workspace, "README.md"), "# Project");

		const digest1 = computeWorkspaceTreeDigest(workspace);
		const digest2 = computeWorkspaceTreeDigest(workspace);
		expect(digest1).toBe(digest2);
		expect(typeof digest1).toBe("string");
		expect(digest1).toHaveLength(64);

		// Modifying a file changes digest
		writeFileSync(join(workspace, "index.ts"), "console.log('world');");
		const digest3 = computeWorkspaceTreeDigest(workspace);
		expect(digest3).not.toBe(digest1);
	});

	it("executes checks and returns satisfied assessment on success", async () => {
		await setupProjectWithMilestone("node", ["-e", "process.exit(0)"]);

		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				const stdoutRef = artifactStore.putText("all tests passed\n");
				return {
					runId: "run-ok",
					request,
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: stdoutRef.sha256,
					stderrArtifactHash: null,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: request.candidateTreeDigest,
					startedAt: new Date(1000).toISOString(),
					completedAt: new Date(2000).toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const assessment = await VerificationRunner.verifyMilestone({
			projectId: "proj-vr",
			milestoneId: "m-vr-1",
			executor: mockExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: tempDir,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria["c-vr-1"].status).toBe("satisfied");
		expect(assessment.criteria["c-vr-1"].evidenceRunId).toBe("run-ok");

		// Stored in project store
		const runs = await service.getVerificationRuns("proj-vr", "m-vr-1");
		expect(runs).toHaveLength(1);
		expect(runs[0].status).toBe("passed");
	});

	it("records failed run and returns failed assessment when check fails", async () => {
		await setupProjectWithMilestone("node", ["-e", "process.exit(1)"]);

		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				const stderrRef = artifactStore.putText("AssertionError: expected true to be false\n");
				return {
					runId: "run-fail",
					request,
					status: "failed",
					exitCode: 1,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: stderrRef.sha256,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: request.candidateTreeDigest,
					startedAt: new Date(1000).toISOString(),
					completedAt: new Date(2000).toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const assessment = await VerificationRunner.verifyMilestone({
			projectId: "proj-vr",
			milestoneId: "m-vr-1",
			executor: mockExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: tempDir,
		});

		expect(assessment.overallStatus).toBe("failed");
		expect(assessment.criteria["c-vr-1"].status).toBe("failed");
		expect(assessment.criteria["c-vr-1"].reason).toContain("failed with exit code 1");
	});

	it("records inconclusive when criterion has no executable command in specification", async () => {
		await setupProjectWithMilestone(undefined); // no command

		const mockExecutor: VerificationExecutor = {
			async executeCheck(): Promise<VerificationRun> {
				throw new Error("Should not be called");
			},
		};

		const assessment = await VerificationRunner.verifyMilestone({
			projectId: "proj-vr",
			milestoneId: "m-vr-1",
			executor: mockExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: tempDir,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-vr-1"].status).toBe("inconclusive");

		const runs = await service.getVerificationRuns("proj-vr", "m-vr-1");
		expect(runs).toHaveLength(1);
		expect(runs[0].status).toBe("inconclusive");
	});

	it("detects candidate drift during verification", async () => {
		await setupProjectWithMilestone("node", ["-e", "process.exit(0)"]);

		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				return {
					runId: "run-drift",
					request,
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: null,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: "modified-tree-sha", // drift!
					startedAt: new Date(1000).toISOString(),
					completedAt: new Date(2000).toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const assessment = await VerificationRunner.verifyMilestone({
			projectId: "proj-vr",
			milestoneId: "m-vr-1",
			executor: mockExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: tempDir,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-vr-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-vr-1"].reason).toContain("dirty drift");
	});

	it("guards against verifying when project is paused or archived", async () => {
		await setupProjectWithMilestone("npm", ["test"]);

		await service.setLifecycle({
			commandId: "cmd-pause",
			expectedRevision: 3,
			actor: "tester",
			projectId: "proj-vr",
			lifecycle: "paused",
		});

		const mockExecutor: VerificationExecutor = {
			async executeCheck(): Promise<VerificationRun> {
				throw new Error("Should not be called");
			},
		};

		await expect(
			VerificationRunner.verifyMilestone({
				projectId: "proj-vr",
				milestoneId: "m-vr-1",
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: tempDir,
			}),
		).rejects.toThrow(ProjectStateError);
	});

	it("throws ValidationError when milestone is not found", async () => {
		await setupProjectWithMilestone("npm", ["test"]);

		const mockExecutor: VerificationExecutor = {
			async executeCheck(): Promise<VerificationRun> {
				throw new Error("Should not be called");
			},
		};

		await expect(
			VerificationRunner.verifyMilestone({
				projectId: "proj-vr",
				milestoneId: "nonexistent-milestone",
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: tempDir,
			}),
		).rejects.toThrow(ValidationError);
	});

	it("throws ProjectNotFoundError when project is not found", async () => {
		const mockExecutor: VerificationExecutor = {
			async executeCheck(): Promise<VerificationRun> {
				throw new Error("Should not be called");
			},
		};

		await expect(
			VerificationRunner.verifyMilestone({
				projectId: "nonexistent-project",
				milestoneId: "m-1",
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: tempDir,
			}),
		).rejects.toThrow(ProjectNotFoundError);
	});
});
