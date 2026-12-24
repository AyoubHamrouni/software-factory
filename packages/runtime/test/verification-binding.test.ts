import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import type { Criterion } from "../src/project/types.ts";
import { TaskStore } from "../src/task-store.ts";
import { assessMilestone } from "../src/verification/assessment.ts";
import type { VerificationRequest, VerificationRun } from "../src/verification/types.ts";

describe("Verification Binding and Milestone Assessment (07.1)", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "verification-binding-test-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createMockCriterion(overrides: Partial<Criterion> = {}): Criterion {
		return {
			id: "crit-1",
			version: 1,
			statement: "Endpoint returns 200 OK",
			evidenceClass: "functional-check",
			requiredAt: "completion",
			...overrides,
		};
	}

	function createMockRun(
		overrides: Partial<VerificationRun> = {},
		requestOverrides: Partial<VerificationRequest> = {},
	): VerificationRun {
		const request: VerificationRequest = {
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "crit-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			verifierDigest: "verifier-sha256-111",
			command: "npm",
			args: ["test"],
			workingDirectory: "/workspace",
			environmentDescriptor: {},
			timeoutMs: 30000,
			authority: "policy:local",
			...requestOverrides,
		};

		return {
			runId: "run-1",
			request,
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: "tree-sha256-aaa",
			candidateDigestAfter: "tree-sha256-aaa",
			startedAt: new Date(1000).toISOString(),
			completedAt: new Date(2000).toISOString(),
			producerIdentity: "host:supervised-process",
			...overrides,
		};
	}

	it("satisfies criterion when trusted run matches exact binding", () => {
		const criterion = createMockCriterion();
		const ref = artifactStore.putText("all tests passed");
		const run = createMockRun({ stdoutArtifactHash: ref.sha256 });

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("satisfied");
		expect(assessment.criteria["crit-1"].status).toBe("satisfied");
		expect(assessment.criteria["crit-1"].reason).toContain("Verified by trusted check");
	});

	it("regression: detects stale passes when accepted plan revision changed", () => {
		const criterion = createMockCriterion();
		const run = createMockRun(); // bound to plan revision 1

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 2, // project is now at revision 2
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["crit-1"].status).toBe("stale");
		expect(assessment.criteria["crit-1"].reason).toContain("plan revision 1, current revision is 2");
	});

	it("regression: detects stale passes when criterion version changed", () => {
		const criterion = createMockCriterion({ version: 2 }); // criterion evolved to version 2
		const run = createMockRun(); // bound to criterion version 1

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["crit-1"].status).toBe("stale");
		expect(assessment.criteria["crit-1"].reason).toContain("criterion version 1, current version is 2");
	});

	it("regression: detects stale passes when candidate tree digest changed", () => {
		const criterion = createMockCriterion();
		const run = createMockRun(); // bound to tree-sha256-aaa

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-bbb", // code was changed/committed
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["crit-1"].status).toBe("stale");
		expect(assessment.criteria["crit-1"].reason).toContain("candidate digest 'tree-sha256-aaa'");
	});

	it("regression: rejects fabricated passed: true from untrusted or actor producer", () => {
		const criterion = createMockCriterion();
		const run = createMockRun({
			producerIdentity: "actor", // actor claim without host supervision
		});

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].status).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].reason).toContain("Untrusted producer identity 'actor'");
	});

	it("regression: rejects verification referencing nonexistent artifacts", () => {
		const criterion = createMockCriterion();
		const run = createMockRun({
			stdoutArtifactHash: "nonexistent-sha256-999999",
		});

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].status).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].reason).toContain("missing from artifact store");
	});

	it("regression: ignores runs from wrong tasks, milestones, or projects", () => {
		const criterion = createMockCriterion();
		const wrongRun = createMockRun(
			{ runId: "wrong-run" },
			{ milestoneId: "other-milestone", criterionId: "other-criterion" },
		);

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [wrongRun],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("unverified");
		expect(assessment.criteria["crit-1"].status).toBe("missing");
	});

	it("regression: fails closed on empty requirements (0 criteria)", () => {
		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-empty",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [], // empty requirements
			runs: [],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("failed");
	});

	it("regression: an old pass cannot mask a later failing rerun", () => {
		const criterion = createMockCriterion();
		const passRun = createMockRun(
			{
				runId: "run-pass-1",
				status: "passed",
				startedAt: new Date(1000).toISOString(),
			},
			{ attempt: 1 },
		);

		const failRun = createMockRun(
			{
				runId: "run-fail-2",
				status: "failed",
				exitCode: 1,
				startedAt: new Date(2000).toISOString(),
			},
			{ attempt: 2 },
		);

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [passRun, failRun],
			artifactStore,
		});

		// The later run is failed, so the criterion must be failed!
		expect(assessment.overallStatus).toBe("failed");
		expect(assessment.criteria["crit-1"].status).toBe("failed");
		expect(assessment.criteria["crit-1"].reason).toContain("Latest verification run failed");
		expect(assessment.criteria["crit-1"].evidenceRunId).toBe("run-fail-2");
	});

	it("regression: detects candidate dirty drift during verification run", () => {
		const criterion = createMockCriterion();
		const run = createMockRun({
			candidateDigestBefore: "tree-sha256-aaa",
			candidateDigestAfter: "tree-sha256-aaa-modified", // drifted during test
		});

		const assessment = assessMilestone({
			projectId: "proj-1",
			milestoneId: "m-1",
			acceptedPlanRevision: 1,
			candidateTreeDigest: "tree-sha256-aaa",
			criteria: [criterion],
			runs: [run],
			artifactStore,
		});

		expect(assessment.overallStatus).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].status).toBe("inconclusive");
		expect(assessment.criteria["crit-1"].reason).toContain("dirty drift");
	});

	it("regression: distinguishes legacy task status from milestone assessment", async () => {
		// A task in TaskStore can be marked "completed", but milestone assessment evaluates evidence
		const dbPath = join(tempDir, "tasks.sqlite");
		const store = await TaskStore.open(dbPath);

		try {
			const task = store.createTask({
				objective: "Build feature",
				workspaceCwd: tempDir,
			});
			store.setStatus(task.id, "completed");

			const updatedTask = store.getTask(task.id);
			expect(updatedTask?.status).toBe("completed");

			// Milestone assessment without trusted verification runs is still unverified!
			const criterion = createMockCriterion();
			const assessment = assessMilestone({
				projectId: "proj-1",
				milestoneId: "m-1",
				acceptedPlanRevision: 1,
				candidateTreeDigest: "tree-sha256-aaa",
				criteria: [criterion],
				runs: [], // no trusted runs
				artifactStore,
			});

			expect(assessment.overallStatus).toBe("unverified");
			expect(assessment.criteria["crit-1"].status).toBe("missing");
		} finally {
			store.close();
		}
	});
});
