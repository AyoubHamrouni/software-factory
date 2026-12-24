import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { ProjectService } from "../src/project/service.ts";
import type { Criterion } from "../src/project/types.ts";
import { assessMilestone } from "../src/verification/assessment.ts";
import type { VerificationRequest, VerificationRun } from "../src/verification/types.ts";

describe("Evidence Resolution and Project Assessment (07.3)", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;
	let service: ProjectService;
	let dbPath: string;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "project-assessment-test-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		dbPath = join(tempDir, "runtime.sqlite");
		service = await ProjectService.open(dbPath);
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createMockRequest(overrides: Partial<VerificationRequest> = {}): VerificationRequest {
		return {
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			taskId: "t-pa-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-pa-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-sha-pa",
			verifierDigest: "v-digest-pa",
			command: "npm",
			args: ["test"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 30000,
			authority: "policy:local",
			...overrides,
		};
	}

	it("resolves stored artifacts through ArtifactStore and binds hashes", () => {
		const stdoutRef = artifactStore.putText("All 42 test suites passed successfully\n");
		const stderrRef = artifactStore.putText("Warning: low memory\n");

		expect(artifactStore.has(stdoutRef.sha256)).toBe(true);
		expect(artifactStore.has(stderrRef.sha256)).toBe(true);

		const criterion: Criterion = {
			id: "c-pa-1",
			version: 1,
			statement: "Tests pass",
			evidenceClass: "functional-check",
			requiredAt: "completion",
		};

		const run: VerificationRun = {
			runId: "run-art-1",
			request: createMockRequest(),
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: stdoutRef.sha256,
			stderrArtifactHash: stderrRef.sha256,
			candidateDigestBefore: "tree-sha-pa",
			candidateDigestAfter: "tree-sha-pa",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
		};

		const assessment = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha-pa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria["c-pa-1"].status).toBe("satisfied");
	});

	it("source deletion/revocation makes evidence unavailable", () => {
		const stdoutRef = artifactStore.putText("Will be deleted\n");
		expect(artifactStore.has(stdoutRef.sha256)).toBe(true);

		const criterion: Criterion = {
			id: "c-pa-1",
			version: 1,
			statement: "Tests pass",
			evidenceClass: "functional-check",
			requiredAt: "completion",
		};

		const run: VerificationRun = {
			runId: "run-deleted-art",
			request: createMockRequest(),
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: stdoutRef.sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree-sha-pa",
			candidateDigestAfter: "tree-sha-pa",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
		};

		// Delete the artifact file from store
		unlinkSync(stdoutRef.path);
		expect(artifactStore.has(stdoutRef.sha256)).toBe(false);

		// Now assess: must NOT be satisfied!
		const assessment = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha-pa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-pa-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-pa-1"].reason).toContain("deleted or revoked");
	});

	it("inspection evidence cannot satisfy automated-test criteria by label substitution", () => {
		const criterion: Criterion = {
			id: "c-auto-1",
			version: 1,
			statement: "API response adheres to OpenAPI spec",
			evidenceClass: "functional-check", // automated class!
			requiredAt: "completion",
		};

		// Run fabricated or human signoff claiming passed
		const inspectionRun: VerificationRun = {
			runId: "run-human-signoff",
			request: createMockRequest({ criterionId: "c-auto-1" }),
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree-sha-pa",
			candidateDigestAfter: "tree-sha-pa",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "human-reviewer", // inspection producer
		};

		const assessment = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha-pa",
			criteria: [criterion],
			runs: [inspectionRun],
			artifactStore,
		});

		// Must be rejected!
		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["c-auto-1"].status).toBe("inconclusive");
		expect(assessment.criteria["c-auto-1"].reason).toContain(
			"Inspection evidence cannot satisfy automated criterion 'c-auto-1' with evidence class 'functional-check'",
		);
	});

	it("inspection criterion accepts valid inspection provenance", () => {
		const criterion: Criterion = {
			id: "c-inspect-1",
			version: 1,
			statement: "UX design review approved by product designer",
			evidenceClass: "inspection", // inspection class!
			requiredAt: "completion",
		};

		const inspectionRun: VerificationRun = {
			runId: "run-ux-signoff",
			request: createMockRequest({ criterionId: "c-inspect-1", authority: "reviewer:alice" }),
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree-sha-pa",
			candidateDigestAfter: "tree-sha-pa",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "reviewer:alice",
		};

		const assessment = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha-pa",
			criteria: [criterion],
			runs: [inspectionRun],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria["c-inspect-1"].status).toBe("satisfied");
	});

	it("populates ProjectEvidenceView in projectEvidenceProjection and ProjectService", async () => {
		await service.createProject({
			commandId: "cmd-p-ev",
			expectedRevision: null,
			actor: "tester",
			input: { id: "proj-ev", objective: "Evidence view test" },
		});

		const prop = await service.proposeRevision({
			commandId: "cmd-prop-ev",
			expectedRevision: 1,
			actor: "tester",
			projectId: "proj-ev",
			input: {
				basedOnRevision: 0,
				rationale: "Initial plan",
				proposedDelta: {
					milestones: [
						{
							id: "m-ev-1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-ev-1",
									version: 1,
									statement: "Build compiles",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});

		await service.acceptRevision({
			commandId: "cmd-acc-ev",
			expectedRevision: 2,
			actor: "tester",
			projectId: "proj-ev",
			proposalId: prop.result.id,
		});

		// 1. Initial evidence view shows status: unavailable
		const initialEvidence = await service.getProjectEvidence("proj-ev", { artifactStore });
		expect(initialEvidence?.criteriaEvidence).toHaveLength(1);
		expect(initialEvidence?.criteriaEvidence[0].status).toBe("unavailable");

		// 2. Record a verification run
		const stdoutRef = artifactStore.putText("Build completed with 0 errors\n");
		await service.recordVerificationRun({
			runId: "run-build-ok",
			request: {
				projectId: "proj-ev",
				milestoneId: "m-ev-1",
				taskId: "t-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-ev-1",
				criterionVersion: 1,
				candidateTreeDigest: "tree-sha-ev",
				verifierDigest: "v-digest-ev",
				command: "tsc",
				args: [],
				workingDirectory: tempDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: stdoutRef.sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree-sha-ev",
			candidateDigestAfter: "tree-sha-ev",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
		});

		// 3. Evidence view now shows status: satisfied with artifact hash
		const updatedEvidence = await service.getProjectEvidence("proj-ev", { artifactStore });
		expect(updatedEvidence?.criteriaEvidence).toHaveLength(1);
		expect(updatedEvidence?.criteriaEvidence[0].status).toBe("satisfied");
		expect(updatedEvidence?.criteriaEvidence[0].stdoutArtifactHash).toBe(stdoutRef.sha256);
		expect(updatedEvidence?.criteriaEvidence[0].evidenceRunId).toBe("run-build-ok");
	});

	it("candidate change invalidates earlier runs for current assessment while preserving historical runs", async () => {
		const criterion: Criterion = {
			id: "c-inv-1",
			version: 1,
			statement: "Tests pass on candidate",
			evidenceClass: "functional-check",
			requiredAt: "completion",
		};

		const runCandidateA: VerificationRun = {
			runId: "run-cand-a",
			request: createMockRequest({
				criterionId: "c-inv-1",
				candidateTreeDigest: "candidate-digest-A",
			}),
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: "candidate-digest-A",
			candidateDigestAfter: "candidate-digest-A",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
		};

		// 1. Candidate A is satisfied
		const assessmentA = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "candidate-digest-A",
			criteria: [criterion],
			runs: [runCandidateA],
		});
		expect(assessmentA.overallStatus).toBe("satisfied");
		expect(assessmentA.criteria["c-inv-1"].status).toBe("satisfied");

		// 2. Candidate changes to B: earlier run is preserved but marked stale
		const assessmentB = assessMilestone({
			projectId: "proj-pa",
			milestoneId: "m-pa-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "candidate-digest-B",
			criteria: [criterion],
			runs: [runCandidateA], // Historical run preserved in query
		});
		expect(assessmentB.overallStatus).toBe("unverified");
		expect(assessmentB.criteria["c-inv-1"].status).toBe("stale");
		expect(assessmentB.criteria["c-inv-1"].reason).toContain(
			"Verification run bound to candidate digest 'candidate-digest-A', current candidate digest is 'candidate-digest-B'",
		);
	});

	it("human review satisfies inspection criteria but cannot override automated criteria", async () => {
		await service.createProject({
			commandId: "cmd-p-hr",
			expectedRevision: null,
			actor: "lead",
			input: { id: "proj-hr", objective: "Human review test" },
		});

		const prop = await service.proposeRevision({
			commandId: "cmd-prop-hr",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-hr",
			input: {
				basedOnRevision: 0,
				rationale: "Milestone with mixed criteria",
				proposedDelta: {
					milestones: [
						{
							id: "m-hr-1",
							title: "UX and Functional Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-ux-inspect",
									version: 1,
									statement: "Visual design matches spec",
									evidenceClass: "inspection",
									requiredAt: "completion",
								},
								{
									id: "c-api-test",
									version: 1,
									statement: "API test suite passes",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});

		await service.acceptRevision({
			commandId: "cmd-acc-hr",
			expectedRevision: 2,
			actor: "lead",
			projectId: "proj-hr",
			proposalId: prop.result.id,
		});

		// 1. Record human review approving the inspection criterion
		const inspectRun = await service.recordHumanReview({
			projectId: "proj-hr",
			milestoneId: "m-hr-1",
			criterionId: "c-ux-inspect",
			reviewer: "designer-alice",
			decision: "approved",
			notes: "Visual design and responsive layouts verified",
			candidateTreeDigest: "tree-sha-hr",
		});
		expect(inspectRun.producerIdentity).toBe("human-reviewer");
		expect(inspectRun.status).toBe("passed");

		// 2. Assess milestone: inspection is satisfied, automated is missing -> overall unverified
		let assessment = await service.getMilestoneAssessment({
			projectId: "proj-hr",
			milestoneId: "m-hr-1",
			candidateTreeDigest: "tree-sha-hr",
		});
		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["c-ux-inspect"].status).toBe("satisfied");
		expect(assessment.criteria["c-api-test"].status).toBe("missing");

		// 3. Human reviewer tries to approve the automated criterion: CANNOT override
		await service.recordHumanReview({
			projectId: "proj-hr",
			milestoneId: "m-hr-1",
			criterionId: "c-api-test",
			reviewer: "designer-alice",
			decision: "approved",
			notes: "I tried to approve the API check manually",
			candidateTreeDigest: "tree-sha-hr",
		});

		assessment = await service.getMilestoneAssessment({
			projectId: "proj-hr",
			milestoneId: "m-hr-1",
			candidateTreeDigest: "tree-sha-hr",
		});
		// c-api-test becomes inconclusive because inspection evidence cannot satisfy automated checks
		expect(assessment.criteria["c-api-test"].status).toBe("inconclusive");
		expect(assessment.criteria["c-api-test"].reason).toContain(
			"Inspection evidence cannot satisfy automated criterion 'c-api-test' with evidence class 'functional-check'",
		);
		// Overall status remains inconclusive/unverified, never satisfied
		expect(assessment.overallStatus).toBe("inconclusive");
	});
});
