import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactIntegrityError, ArtifactStore, isValidSha256 } from "../src/artifact-store.ts";
import { ProjectService } from "../src/project/service.ts";
import { assessMilestone } from "../src/verification/assessment.ts";
import {
	CandidateDigestMismatchError,
	captureWorkspace,
	computeWorkspaceTreeDigest,
	InvalidWorkingDirectoryError,
	MissingCandidateRootError,
	SymlinkEscapeError,
} from "../src/verification/manifest.ts";
import { verifyMilestone } from "../src/verification/runner.ts";
import type { VerificationExecutor, VerificationRequest, VerificationRun } from "../src/verification/types.ts";

describe("Plan 13.3 — Candidate and Artifact Integrity", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;
	let service: ProjectService;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "plan-13-3-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		service = await ProjectService.open(join(tempDir, "projects.sqlite"));
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function setupProjectWithMilestone(command = "node", args = ["-e", "process.exit(0)"], cwd?: string) {
		const projectId = "proj-13-3";
		const milestoneId = "m-13-3";
		const criterionId = "c-13-3";

		await service.createProject({
			commandId: `cmd-init-${Math.random()}`,
			expectedRevision: null,
			actor: "security-lead",
			input: {
				id: projectId,
				objective: "Verify candidate and artifact integrity",
			},
		});

		const current = (await service.getProject(projectId))!;
		const propRes = await service.proposeRevision({
			commandId: `cmd-prop-${Math.random()}`,
			expectedRevision: current.aggregateRevision,
			actor: "security-lead",
			projectId,
			input: {
				basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
				rationale: "Define test milestone",
				proposedDelta: {
					milestones: [
						{
							id: milestoneId,
							acceptedScopeRevision: 0,
							dependencies: [],
							lifecycle: "draft",
							title: "Integrity Milestone",
							criteria: [
								{
									id: criterionId,
									version: 1,
									statement: "Check integrity",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command,
										args,
										cwd,
									},
								},
							],
						},
					],
				},
			},
		});

		const currentAfterProp = (await service.getProject(projectId))!;
		await service.acceptRevision({
			commandId: `cmd-acc-${Math.random()}`,
			expectedRevision: currentAfterProp.aggregateRevision,
			actor: "security-lead",
			projectId,
			proposalId: propRes.result.id,
		});

		return { projectId, milestoneId, criterionId };
	}

	it("1. tampered existing artifact: rejects read and marks assessment inconclusive", async () => {
		// Store legitimate artifact
		const originalText = "legitimate verifier log output";
		const ref = artifactStore.putText(originalText);
		expect(ref.sha256).toBe(createHash("sha256").update(originalText).digest("hex"));

		// Tamper with the artifact file on disk
		writeFileSync(ref.path, "tampered malicious content", "utf8");

		// ArtifactStore.readText must detect hash mismatch and throw ArtifactIntegrityError
		expect(() => artifactStore.readText(ref)).toThrow(ArtifactIntegrityError);
		expect(() => artifactStore.readText(ref.sha256)).toThrow(ArtifactIntegrityError);

		// ArtifactStore.verifyArtifact reports invalid with reason
		const verification = artifactStore.verifyArtifact(ref);
		expect(verification.valid).toBe(false);
		expect(verification.reason).toContain("Artifact content modified");

		// assessMilestone must mark criterion inconclusive when referenced artifact is tampered
		const run: VerificationRun = {
			runId: "run-tampered-art",
			request: {
				requestId: "req-1",
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "task-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "candidate-digest",
				verifierDigest: "verifier-digest",
				command: "node",
				args: [],
				workingDirectory: "/tmp",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: ref.sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: "candidate-digest",
			candidateDigestAfter: "candidate-digest",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "candidate-digest",
			criteria: [
				{
					id: "c-1",
					version: 1,
					statement: "check",
					evidenceClass: "functional-check",
					requiredAt: "completion",
				},
			],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-1"].reason).toContain("failed integrity verification");
	});

	it("2. malformed and path traversing digest: rejected by store and assessment", () => {
		const traversingSha = "../../../etc/passwd";
		const malformedSha = "not-a-valid-sha256-hex-digest";

		expect(isValidSha256(traversingSha)).toBe(false);
		expect(isValidSha256(malformedSha)).toBe(false);

		// Store operations fail-closed
		expect(() => artifactStore.readText(traversingSha)).toThrow(ArtifactIntegrityError);
		expect(() => artifactStore.readText(malformedSha)).toThrow(ArtifactIntegrityError);
		expect(artifactStore.has(traversingSha)).toBe(false);
		expect(artifactStore.has(malformedSha)).toBe(false);

		const verTraverse = artifactStore.verifyArtifact(traversingSha);
		expect(verTraverse.valid).toBe(false);
		expect(verTraverse.reason).toContain("Invalid artifact digest syntax");

		// assessMilestone rejects malformed/traversing artifact hash
		const run: VerificationRun = {
			runId: "run-traverse",
			request: {
				requestId: "req-1",
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "task-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "tree",
				verifierDigest: "spec",
				command: "node",
				args: [],
				workingDirectory: "/tmp",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: traversingSha,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree",
			candidateDigestAfter: "tree",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree",
			criteria: [
				{
					id: "c-1",
					version: 1,
					statement: "check",
					evidenceClass: "functional-check",
					requiredAt: "completion",
				},
			],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-1"].reason).toContain("invalid digest syntax or traversal characters");
	});

	it("3. outside path reference: rejected by store and runner", async () => {
		// ArtifactStore rejects supplied path escaping canonical location
		const ref = artifactStore.putText("legitimate text");
		const outsideRef = {
			sha256: ref.sha256,
			mediaType: "text/plain",
			sizeBytes: 15,
			path: "/etc/shadow",
		};
		expect(() => artifactStore.readText(outsideRef)).toThrow(ArtifactIntegrityError);

		// verifyMilestone rejects cwd outside candidate root
		const workspace = join(tempDir, "candidate-root");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "index.js"), "console.log(1);");

		const { projectId, milestoneId } = await setupProjectWithMilestone("node", ["-e", "0"], "../../outside");

		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				return {
					runId: "run-outside",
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

		await expect(
			verifyMilestone({
				projectId,
				milestoneId,
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: workspace,
			}),
		).rejects.toThrow(InvalidWorkingDirectoryError);
	});

	it("4. source mutation and deletion: detected by capture manifest and assessment", async () => {
		// A. Referenced artifact deleted from store
		const ref = artifactStore.putText("artifact content to delete");
		rmSync(ref.path);

		const runDeletedArt: VerificationRun = {
			runId: "run-deleted-art",
			request: {
				requestId: "req-1",
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "task-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "tree",
				verifierDigest: "spec",
				command: "node",
				args: [],
				workingDirectory: "/tmp",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: ref.sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree",
			candidateDigestAfter: "tree",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree",
			criteria: [
				{
					id: "c-1",
					version: 1,
					statement: "check",
					evidenceClass: "functional-check",
					requiredAt: "completion",
				},
			],
			runs: [runDeletedArt],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-1"].reason).toContain("deleted or revoked");

		// B. Candidate workspace dirty drift during check
		const workspace = join(tempDir, "workspace-drift");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "index.js"), "let a = 1;");

		const { projectId, milestoneId } = await setupProjectWithMilestone("node", ["-e", "0"]);

		const driftingExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				// Mutate file during check
				writeFileSync(join(workspace, "index.js"), "let a = 2;");
				return {
					runId: "run-drift",
					request,
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: null,
					candidateDigestBefore: request.candidateTreeDigest,
					candidateDigestAfter: request.candidateTreeDigest, // Executor claims no drift
					startedAt: new Date().toISOString(),
					completedAt: new Date().toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		const driftAssessment = await verifyMilestone({
			projectId,
			milestoneId,
			executor: driftingExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: workspace,
		});

		// Runner re-observes and catches workspace drift
		expect(driftAssessment.overallStatus).toBe("inconclusive");
		expect(driftAssessment.criteria["c-13-3"].status).toBe("inconclusive");
		expect(driftAssessment.criteria["c-13-3"].reason).toContain("dirty drift");
	});

	it("5. symlink escape: rejected by capture manifest and computeWorkspaceTreeDigest", () => {
		const workspace = join(tempDir, "workspace-symlink");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(join(workspace, "local.txt"), "hello local");

		// Escaping symlink pointing outside candidate root
		const outsideFile = join(tempDir, "secret.txt");
		writeFileSync(outsideFile, "super-secret");
		symlinkSync(outsideFile, join(workspace, "escaping-link"));

		// Must throw SymlinkEscapeError
		expect(() => captureWorkspace(workspace)).toThrow(SymlinkEscapeError);
		expect(() => computeWorkspaceTreeDigest(workspace)).toThrow(SymlinkEscapeError);

		// Safe internal symlink works
		rmSync(join(workspace, "escaping-link"));
		symlinkSync("./local.txt", join(workspace, "internal-link"));
		const manifest = captureWorkspace(workspace);
		expect(manifest.entries.some((e) => e.type === "symlink" && e.path === "internal-link")).toBe(true);
		expect(typeof manifest.treeDigest).toBe("string");
		expect(manifest.treeDigest).toHaveLength(64);
	});

	it("6. nested cwd: binds full candidate root digest and confines execution", async () => {
		const workspace = join(tempDir, "workspace-nested");
		mkdirSync(join(workspace, "packages", "sub"), { recursive: true });
		writeFileSync(join(workspace, "root-file.txt"), "root content");
		writeFileSync(join(workspace, "packages", "sub", "test.js"), "console.log('sub');");

		const { projectId, milestoneId } = await setupProjectWithMilestone("node", ["test.js"], "packages/sub");

		let observedRequest: VerificationRequest | null = null;
		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				observedRequest = request;
				return {
					runId: "run-nested",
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
			projectId,
			milestoneId,
			executor: mockExecutor,
			artifactStore,
			projectStore: service.store,
			candidateWorkspaceDir: workspace,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(observedRequest).not.toBeNull();
		// Working directory is the nested directory
		expect(observedRequest!.workingDirectory).toBe(join(workspace, "packages", "sub"));
		// Candidate root is the root workspace
		expect(observedRequest!.candidateRoot).toBe(workspace);
		// candidateTreeDigest matches the full candidate root digest, not just packages/sub
		const fullRootDigest = computeWorkspaceTreeDigest(workspace);
		expect(observedRequest!.candidateTreeDigest).toBe(fullRootDigest);
	});

	it("7. missing root: candidate workspace root must exist and caller cannot bypass observation", async () => {
		const missingDir = join(tempDir, "does-not-exist");

		// Missing root throws MissingCandidateRootError
		expect(() => captureWorkspace(missingDir)).toThrow(MissingCandidateRootError);
		expect(() => computeWorkspaceTreeDigest(missingDir)).toThrow(MissingCandidateRootError);

		const { projectId, milestoneId } = await setupProjectWithMilestone();

		const mockExecutor: VerificationExecutor = {
			async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
				return {
					runId: "run-missing",
					request,
					status: "passed",
					exitCode: 0,
					signal: null,
					stdoutArtifactHash: null,
					stderrArtifactHash: null,
					candidateDigestBefore: "tree",
					candidateDigestAfter: "tree",
					startedAt: new Date().toISOString(),
					completedAt: new Date().toISOString(),
					producerIdentity: "host:supervised-process",
				};
			},
		};

		// Caller providing a candidateTreeDigest CANNOT bypass observing missing root
		await expect(
			verifyMilestone({
				projectId,
				milestoneId,
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: missingDir,
				candidateTreeDigest: "forged-digest-cannot-bypass",
			}),
		).rejects.toThrow(MissingCandidateRootError);

		// Caller providing a mismatched candidateTreeDigest on existing workspace is rejected
		const existingWorkspace = join(tempDir, "existing-workspace");
		mkdirSync(existingWorkspace, { recursive: true });
		writeFileSync(join(existingWorkspace, "file.txt"), "hello");

		await expect(
			verifyMilestone({
				projectId,
				milestoneId,
				executor: mockExecutor,
				artifactStore,
				projectStore: service.store,
				candidateWorkspaceDir: existingWorkspace,
				candidateTreeDigest: "0000000000000000000000000000000000000000000000000000000000000000",
			}),
		).rejects.toThrow(CandidateDigestMismatchError);
	});

	it("does not ignore source directories named 'agent' or 'tasks'", () => {
		const workspace = join(tempDir, "workspace-agent-tasks");
		mkdirSync(join(workspace, "agent"), { recursive: true });
		mkdirSync(join(workspace, "tasks"), { recursive: true });
		writeFileSync(join(workspace, "agent", "worker.js"), "export const agent = true;");
		writeFileSync(join(workspace, "tasks", "task.js"), "export const task = true;");

		const manifest = captureWorkspace(workspace);
		const paths = manifest.entries.map((e) => e.path);

		expect(paths).toContain("agent/worker.js");
		expect(paths).toContain("tasks/task.js");

		const digest1 = computeWorkspaceTreeDigest(workspace);

		// Modifying code inside agent/ must change tree digest
		writeFileSync(join(workspace, "agent", "worker.js"), "export const agent = false;");
		const digest2 = computeWorkspaceTreeDigest(workspace);
		expect(digest2).not.toBe(digest1);
	});
});
