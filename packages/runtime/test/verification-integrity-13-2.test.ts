import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { computeDeliveryOperationDigest, UnsatisfiedEvidenceError } from "../src/project/delivery.ts";
import { ProjectService } from "../src/project/service.ts";
import type { Criterion } from "../src/project/types.ts";
import { assessMilestone } from "../src/verification/assessment.ts";
import { computeWorkspaceTreeDigest, verifyMilestone } from "../src/verification/runner.ts";
import type { VerificationExecutor, VerificationRequest, VerificationRun } from "../src/verification/types.ts";

describe("Plan 13.2 — Trusted Ingestion, Request Linkage, and Settlement", () => {
	let tempRoot: string;
	let dbPath: string;
	let service: ProjectService;
	let artifactStore: ArtifactStore;
	let workspaceDir: string;
	let exportRoot: string;

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "verif-integrity-13-2-"));
		dbPath = join(tempRoot, "runtime.sqlite");
		workspaceDir = join(tempRoot, "workspace");
		exportRoot = join(tempRoot, "export");
		mkdirSync(workspaceDir, { recursive: true });
		mkdirSync(exportRoot, { recursive: true });

		// Initialize a minimal Git repo in workspace
		execFileSync("git", ["init"], { cwd: workspaceDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Tester"], { cwd: workspaceDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@test.local"], { cwd: workspaceDir, stdio: "ignore" });
		writeFileSync(join(workspaceDir, "index.js"), 'console.log("hello");\n');
		execFileSync("git", ["add", "."], { cwd: workspaceDir, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd: workspaceDir, stdio: "ignore" });

		service = await ProjectService.open(dbPath);
		artifactStore = new ArtifactStore(join(tempRoot, "artifacts"));
	});

	afterEach(() => {
		service.close();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	async function setupProjectWithMilestone() {
		const treeDigest = computeWorkspaceTreeDigest(workspaceDir);
		const criterion: Criterion = {
			id: "crit-sec-1",
			version: 1,
			statement: "Security test suite passes cleanly",
			evidenceClass: "functional-check",
			requiredAt: "completion",
			specification: {
				command: "node",
				args: ["-e", "process.exit(0)"],
			},
		};

		const projectId = "proj-13-2";
		const milestoneId = "ms-13-2";

		await service.createProject({
			commandId: "cmd-init-1",
			expectedRevision: null,
			actor: "lead",
			input: {
				id: projectId,
				objective: "Establish trusted verification settlement",
			},
		});

		let current = (await service.getProject(projectId))!;
		await service.proposeRevision({
			commandId: "cmd-prop-1",
			expectedRevision: current.aggregateRevision,
			actor: "lead",
			projectId,
			input: {
				basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
				rationale: "Initial security milestone scope",
				proposedDelta: {
					milestones: [
						{
							id: milestoneId,
							title: "Security Gate Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft" as const,
							dependencies: [],
							criteria: [criterion],
						},
					],
				},
			},
		});

		current = (await service.getProject(projectId))!;
		const propId = Object.keys(current.proposals)[0]!;
		await service.acceptRevision({
			commandId: "cmd-accept-1",
			expectedRevision: current.aggregateRevision,
			actor: "lead",
			projectId,
			proposalId: propId,
		});

		current = (await service.getProject(projectId))!;

		const linkResult = await service.linkTask({
			commandId: "cmd-link-1",
			expectedRevision: current.aggregateRevision,
			actor: "lead",
			projectId,
			milestoneId,
			taskInput: {
				objective: "Security checks",
				workspaceCwd: workspaceDir,
			},
		});
		const taskId = linkResult.result.taskId;

		current = (await service.getProject(projectId))!;

		await service.recordApproval({
			commandId: "cmd-appr-1",
			expectedRevision: current.aggregateRevision,
			actor: "lead",
			projectId,
			input: {
				operationDigest: computeDeliveryOperationDigest({
					projectId,
					milestoneId,
					acceptedRevision: current.acceptedPlanRevision,
					candidateDigest: treeDigest,
					criteria: [{ id: criterion.id, version: criterion.version }],
				}),
				planRevision: current.acceptedPlanRevision,
				operations: ["delivery.export"],
				approved: true,
			},
		});

		return { treeDigest, criterion, projectId, milestoneId, taskId };
	}

	it("rejects contradictory run (status claims passed but exit code is 17)", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		const run: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId,
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: treeDigest,
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 17, // Contradictory non-zero exit code!
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: treeDigest,
			candidateDigestAfter: treeDigest,
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		// Direct store recording
		service.store.recordVerificationRun(run);

		const assessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest,
			criteria: [criterion],
			runs: [run],
		});

		expect(assessment.overallStatus).toBe("failed");
		expect(assessment.criteria[criterion.id].status).toBe("failed");
		expect(assessment.criteria[criterion.id].reason).toContain("Contradictory verification run");

		// Downstream delivery gate must refuse
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliv-contradictory",
				actor: "lead",
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				candidateTreeDigest: treeDigest,
				exportRoot,
				artifactStore,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("rejects unknown producer identity for automated criteria", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		const run: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId,
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: treeDigest,
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: treeDigest,
			candidateDigestAfter: treeDigest,
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "untrusted-agent-runner", // Not a recognized supervisor
			supervised: true,
		};

		service.store.recordVerificationRun(run);

		const assessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest,
			criteria: [criterion],
			runs: [run],
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].status).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].reason).toContain("Untrusted producer identity");

		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliv-unknown-producer",
				actor: "lead",
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				candidateTreeDigest: treeDigest,
				exportRoot,
				artifactStore,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("rejects wrong task binding and wrong specification command", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		// 1. Wrong task binding
		const wrongTaskRun: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId: "other-task-id", // Mismatched task
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: treeDigest,
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: treeDigest,
			candidateDigestAfter: treeDigest,
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const taskAssessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest,
			criteria: [criterion],
			runs: [wrongTaskRun],
			expectedTaskId: taskId,
		});

		expect(taskAssessment.criteria[criterion.id].status).toBe("inconclusive");
		expect(taskAssessment.criteria[criterion.id].reason).toContain("bound to task 'other-task-id'");

		// 2. Wrong specification command
		const wrongCmdRun: VerificationRun = {
			...wrongTaskRun,
			request: {
				...wrongTaskRun.request,
				taskId,
				command: "curl-evil", // Wrong command vs criterion specification ('node')
			},
		};

		const specAssessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest,
			criteria: [criterion],
			runs: [wrongCmdRun],
			expectedTaskId: taskId,
		});

		expect(specAssessment.criteria[criterion.id].status).toBe("inconclusive");
		expect(specAssessment.criteria[criterion.id].reason).toContain("executed command 'curl-evil'");
	});

	it("rejects future completion timestamps relative to assessment time", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		const assessedAt = "2026-09-26T12:00:00.000Z";
		const futureCompletedAt = "2026-09-26T13:00:00.000Z"; // 1 hour into future

		const run: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId,
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: treeDigest,
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: treeDigest,
			candidateDigestAfter: treeDigest,
			startedAt: "2026-09-26T12:59:00.000Z",
			completedAt: futureCompletedAt,
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const assessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest,
			criteria: [criterion],
			runs: [run],
			assessedAt,
		});

		expect(assessment.criteria[criterion.id].status).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].reason).toContain("future completion timestamp");
	});

	it("rejects replayed prior candidate runs (stale)", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		const oldCandidateDigest = createHash("sha256").update("old-workspace-content").digest("hex");

		const run: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId,
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: oldCandidateDigest, // Prior candidate
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: oldCandidateDigest,
			candidateDigestAfter: oldCandidateDigest,
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const assessment = assessMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			acceptedPlanRevision: 1,
			candidateTreeDigest: treeDigest, // Current candidate
			criteria: [criterion],
			runs: [run],
		});

		expect(assessment.criteria[criterion.id].status).toBe("stale");
		expect(assessment.criteria[criterion.id].reason).toContain("current candidate digest");
	});

	it("demotes externally ingested claims and prevents delivery gate satisfaction", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		// External caller tries to choose a trusted producer string and claim supervised: true
		const externalClaim: VerificationRun = {
			runId: randomUUID(),
			request: {
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				taskId,
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: criterion.id,
				criterionVersion: criterion.version,
				candidateTreeDigest: treeDigest,
				verifierDigest: "verifier-sha",
				command: "node",
				args: ["-e", "process.exit(0)"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 5000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: treeDigest,
			candidateDigestAfter: treeDigest,
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process", // Impersonation attempt!
			supervised: true, // Forged supervision claim!
		};

		// Ingestion through public Service/SDK ingestion method
		await service.ingestVerificationClaim(externalClaim);

		// Verify that SQLite stored it demoted:
		const storedRuns = await service.getVerificationRuns("proj-13-2", "ms-13-2");
		expect(storedRuns).toHaveLength(1);
		expect(storedRuns[0].supervised).toBe(false);
		expect(storedRuns[0].producerIdentity).toBe("claim:host:supervised-process");

		// Assessment must refuse to satisfy automated criteria using unverified external claim
		const assessment = await service.getMilestoneAssessment({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			candidateTreeDigest: treeDigest,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].status).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].reason).toContain("unverified external claim");

		// Downstream delivery gate must refuse
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliv-external-claim",
				actor: "lead",
				projectId: "proj-13-2",
				milestoneId: "ms-13-2",
				candidateTreeDigest: treeDigest,
				exportRoot,
				artifactStore,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("legitimate host-supervised verification succeeds, validates linkage, and satisfies delivery gate", async () => {
		const { treeDigest, criterion, taskId } = await setupProjectWithMilestone();

		let executedRequest: VerificationRequest | undefined;

		// Mock executor running as host supervisor
		const executor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				executedRequest = request;
				return {
					runId: randomUUID(),
					request,
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: null,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: request.candidateTreeDigest,
					startedAt: new Date().toISOString(),
					completedAt: new Date().toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const assessment = await verifyMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			executor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: workspaceDir,
			candidateTreeDigest: treeDigest,
		});

		// 1. Linkage and request binding verified
		expect(executedRequest).toBeDefined();
		expect(executedRequest?.requestId).toBeDefined();
		expect(executedRequest?.attempt).toBe(1);
		expect(executedRequest?.taskId).toBe(taskId);
		expect(executedRequest?.command).toBe("node");

		// 2. Assessment is satisfied
		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria[criterion.id].status).toBe("satisfied");

		// 3. Stored run has supervised: true and monotonic attempt
		const storedRuns = service.store.getVerificationRuns("proj-13-2", "ms-13-2");
		expect(storedRuns).toHaveLength(1);
		expect(storedRuns[0].supervised).toBe(true);
		expect(storedRuns[0].request.requestId).toBe(executedRequest?.requestId);
		expect(storedRuns[0].request.attempt).toBe(1);

		// Next attempt query from store is monotonic
		const nextAttempt = service.store.getNextVerificationAttempt("proj-13-2", "ms-13-2", criterion.id);
		expect(nextAttempt).toBe(2);

		// 4. Downstream delivery gate successfully prepares bundle
		const delivery = await service.prepareLocalDelivery({
			commandId: "cmd-deliv-success",
			actor: "lead",
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			candidateTreeDigest: treeDigest,
			exportRoot,
			artifactStore,
		});

		expect(delivery.receipt).toBeDefined();
		expect(delivery.manifest.milestoneId).toBe("ms-13-2");
	});

	it("detects executor tampering with request binding and marks check inconclusive", async () => {
		const { treeDigest, criterion } = await setupProjectWithMilestone();

		// Tampering executor: modifies taskId in returned result
		const tamperingExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				return {
					runId: randomUUID(),
					request: {
						...request,
						taskId: "attacker-substituted-task", // Tampered!
					},
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: null,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: request.candidateTreeDigest,
					startedAt: new Date().toISOString(),
					completedAt: new Date().toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const assessment = await verifyMilestone({
			projectId: "proj-13-2",
			milestoneId: "ms-13-2",
			executor: tamperingExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: workspaceDir,
			candidateTreeDigest: treeDigest,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria[criterion.id].status).toBe("inconclusive");
	});
});
