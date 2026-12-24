import { describe, expect, it } from "vitest";
import { previewRevision } from "../src/project/impact.ts";
import { ValidationError } from "../src/project/service.ts";
import type { PlanProposal, ProjectSnapshot } from "../src/project/types.ts";
import type { VerificationRun } from "../src/verification/types.ts";

function createMockProject(): ProjectSnapshot {
	return {
		schemaVersion: 1,
		id: "proj-impact-1",
		ownerReference: "lead",
		objective: "Build resilient impact preview",
		lifecycle: "active",
		aggregateRevision: 4,
		acceptedPlanRevision: 1,
		repositoryIdentity: "local",
		createdAt: "2026-09-23T10:00:00.000Z",
		updatedAt: "2026-09-23T10:00:00.000Z",
		brief: {
			version: 1,
			objective: "Build resilient impact preview",
			constraints: ["Deterministic offline analysis"],
			nonGoals: ["Real provider calls"],
			unresolvedAssumptions: ["Performance acceptable for large graphs", "All tasks retain historical links"],
			proposer: "lead",
			createdAt: "2026-09-23T10:00:00.000Z",
		},
		sources: {},
		decisions: {},
		milestones: {
			"ms-1": {
				id: "ms-1",
				title: "Setup Foundation",
				acceptedScopeRevision: 1,
				lifecycle: "ready",
				criteria: [
					{
						id: "crit-1",
						statement: "Baseline database schema migrated",
						evidenceClass: "functional-check",
						version: 1,
						requiredAt: "completion",
					},
					{
						id: "crit-2",
						statement: "All unit tests pass",
						evidenceClass: "functional-check",
						version: 1,
						requiredAt: "completion",
					},
				],
				dependencies: [],
				budgetAllocation: {
					tokens: 1000,
					wallTimeMs: 5000,
					amount: 10,
				},
			},
			"ms-2": {
				id: "ms-2",
				title: "Core Execution Engine",
				acceptedScopeRevision: 1,
				lifecycle: "ready",
				criteria: [
					{
						id: "crit-3",
						statement: "Worker protocol passes",
						evidenceClass: "functional-check",
						version: 1,
						requiredAt: "completion",
					},
				],
				dependencies: ["ms-1"],
				budgetAllocation: {
					tokens: 2000,
					wallTimeMs: 10000,
					amount: 20,
				},
			},
		},
		taskLinks: {
			"task-link-1": {
				taskId: "task-101",
				projectId: "proj-impact-1",
				milestoneId: "ms-1",
				taskRevision: 1,
				declaredDependencies: [],
				criteriaIds: ["crit-1", "crit-2"],
				disposition: "active",
			},
			"task-link-2": {
				taskId: "task-102",
				projectId: "proj-impact-1",
				milestoneId: "ms-2",
				taskRevision: 1,
				declaredDependencies: [],
				criteriaIds: ["crit-3"],
				disposition: "active",
			},
		},
		proposals: {},
	};
}

describe("project impact preview", () => {
	it("throws ValidationError when proposal is not found", () => {
		const project = createMockProject();
		expect(() => previewRevision(project, "non-existent-prop")).toThrow(ValidationError);
	});

	it("computes milestone work diff (added, kept, modified, dropped)", () => {
		const project = createMockProject();
		const proposal: PlanProposal = {
			id: "prop-1",
			basedOnRevision: 4,
			rationale: "Refactor milestones and introduce validation",
			payloadDigest: "digest-123",
			status: "proposed",
			proposedDelta: {
				milestones: [
					// ms-1 is kept but modified (title and criteria)
					{
						id: "ms-1",
						title: "Setup Foundation (Refined)",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-1",
								statement: "Baseline database schema migrated and validated",
								evidenceClass: "functional-check",
								version: 2,
								requiredAt: "completion",
							},
							{
								id: "crit-2",
								statement: "All unit tests pass",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
						],
						dependencies: [],
						budgetAllocation: {
							tokens: 1500,
							wallTimeMs: 6000,
							amount: 15,
						},
					},
					// ms-3 is brand new
					{
						id: "ms-3",
						title: "Extended Verification",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-4",
								statement: "End to end integration test succeeds",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
						],
						dependencies: ["ms-1"],
						budgetAllocation: {
							tokens: 500,
							wallTimeMs: 2000,
							amount: 5,
						},
					},
					// ms-2 is omitted, so it will be dropped
				],
			},
			proposer: "lead",
			createdAt: "2026-09-23T10:10:00.000Z",
		};
		project.proposals["prop-1"] = proposal;

		const impact = previewRevision(project, "prop-1");

		expect(impact.workDiff.added.map((m) => m.id)).toEqual(["ms-3"]);
		expect(impact.workDiff.modified.map((m) => m.id)).toEqual(["ms-1"]);
		expect(impact.workDiff.modified[0].changes).toContain(
			"Title changed: 'Setup Foundation' -> 'Setup Foundation (Refined)'",
		);
		expect(impact.workDiff.modified[0].changes).toContain("Criteria modified");
		expect(impact.workDiff.dropped.map((m) => m.id)).toEqual(["ms-2"]);
	});

	it("detects criteria diff and invalidates evidence on version bump or removal", () => {
		const project = createMockProject();
		const proposal: PlanProposal = {
			id: "prop-2",
			basedOnRevision: 4,
			rationale: "Update criteria statements and bump version",
			payloadDigest: "digest-456",
			status: "proposed",
			proposedDelta: {
				milestones: [
					{
						id: "ms-1",
						title: "Setup Foundation",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-1",
								statement: "Baseline database schema migrated and hardened",
								evidenceClass: "functional-check",
								version: 2,
								requiredAt: "completion", // version bump
							},
							// crit-2 removed from ms-1
						],
						dependencies: [],
					},
					{
						id: "ms-2",
						title: "Core Execution Engine",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-3",
								statement: "Worker protocol passes",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion", // unmodified
							},
							{
								id: "crit-5",
								statement: "Worker timeout handled",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion", // newly added
							},
						],
						dependencies: ["ms-1"],
					},
				],
			},
			proposer: "lead",
			createdAt: "2026-09-23T10:15:00.000Z",
		};
		project.proposals["prop-2"] = proposal;

		const mockRuns: VerificationRun[] = [
			{
				runId: "run-1",
				request: {
					projectId: "proj-impact-1",
					milestoneId: "ms-1",
					taskId: "task-101",
					attempt: 1,
					acceptedPlanRevision: 1,
					criterionId: "crit-1",
					criterionVersion: 1,
					candidateTreeDigest: "sha256:aaa",
					verifierDigest: "sha256:verifier",
					command: "npm",
					args: ["test"],
					workingDirectory: "/tmp/candidate",
					environmentDescriptor: {},
					timeoutMs: 60000,
					authority: "host",
				},
				status: "passed",
				exitCode: 0,
				signal: null,
				stdoutArtifactHash: null,
				stderrArtifactHash: null,
				candidateDigestBefore: "sha256:aaa",
				candidateDigestAfter: "sha256:aaa",
				startedAt: "2026-09-23T10:02:00.000Z",
				completedAt: "2026-09-23T10:03:00.000Z",
				producerIdentity: "host-executor",
			},
			{
				runId: "run-2",
				request: {
					projectId: "proj-impact-1",
					milestoneId: "ms-1",
					taskId: "task-101",
					attempt: 1,
					acceptedPlanRevision: 1,
					criterionId: "crit-2",
					criterionVersion: 1,
					candidateTreeDigest: "sha256:aaa",
					verifierDigest: "sha256:verifier",
					command: "npm",
					args: ["test"],
					workingDirectory: "/tmp/candidate",
					environmentDescriptor: {},
					timeoutMs: 60000,
					authority: "host",
				},
				status: "passed",
				exitCode: 0,
				signal: null,
				stdoutArtifactHash: null,
				stderrArtifactHash: null,
				candidateDigestBefore: "sha256:aaa",
				candidateDigestAfter: "sha256:aaa",
				startedAt: "2026-09-23T10:04:00.000Z",
				completedAt: "2026-09-23T10:05:00.000Z",
				producerIdentity: "host-executor",
			},
		];

		const impact = previewRevision(project, "prop-2", {
			verificationRuns: mockRuns,
		});

		// Added criteria: crit-5
		expect(impact.criteriaDiff.added.map((c) => c.id)).toEqual(["crit-5"]);
		// Modified criteria: crit-1 (v1 -> v2)
		expect(impact.criteriaDiff.modified.map((c) => c.id)).toEqual(["crit-1"]);
		expect(impact.criteriaDiff.modified[0].oldVersion).toBe(1);
		expect(impact.criteriaDiff.modified[0].newVersion).toBe(2);
		expect(impact.criteriaDiff.modified[0].statementChanged).toBe(true);

		// Removed criteria: crit-2
		expect(impact.criteriaDiff.removed.map((c) => c.id)).toEqual(["crit-2"]);

		// Evidence invalidations:
		// crit-1 changed version and statement -> 1 affected prior run
		const invCrit1 = impact.evidenceInvalidations.find((i) => i.criterionId === "crit-1");
		expect(invCrit1).toBeDefined();
		expect(invCrit1?.affectedPriorRuns).toBe(1);
		expect(invCrit1?.reason).toContain("v2");

		// crit-2 removed -> 1 affected prior run
		const invCrit2 = impact.evidenceInvalidations.find((i) => i.criterionId === "crit-2");
		expect(invCrit2).toBeDefined();
		expect(invCrit2?.affectedPriorRuns).toBe(1);
		expect(invCrit2?.reason).toContain("removed");
	});

	it("handles dropped milestones without erasing task history and flags task dispositions", () => {
		const project = createMockProject();
		const proposal: PlanProposal = {
			id: "prop-3",
			basedOnRevision: 4,
			rationale: "Drop ms-2",
			payloadDigest: "digest-789",
			status: "proposed",
			proposedDelta: {
				milestones: [
					{
						id: "ms-1",
						title: "Setup Foundation (Updated)",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-1",
								statement: "Baseline database schema migrated",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
							{
								id: "crit-2",
								statement: "All unit tests pass",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
						],
						dependencies: [],
					},
					// ms-2 dropped
				],
			},
			proposer: "lead",
			createdAt: "2026-09-23T10:20:00.000Z",
		};
		project.proposals["prop-3"] = proposal;

		const impact = previewRevision(project, "prop-3");

		// Task linked to ms-2 is marked as dropped but retained in historical log
		const task2Impact = impact.taskImpacts.find((t) => t.taskId === "task-102");
		expect(task2Impact).toBeDefined();
		expect(task2Impact?.disposition).toBe("dropped");
		expect(task2Impact?.reason).toContain("retained in historical audit log");

		// Task linked to ms-1 (modified) is kept
		const task1Impact = impact.taskImpacts.find((t) => t.taskId === "task-101");
		expect(task1Impact).toBeDefined();
		expect(task1Impact?.disposition).toBe("kept");
	});

	it("generates coverage warnings for unaddressed assumptions and missing dependencies", () => {
		const project = createMockProject();
		const proposal: PlanProposal = {
			id: "prop-4",
			basedOnRevision: 4,
			rationale: "Proposal with missing dependency and unaddressed assumptions",
			payloadDigest: "digest-abc",
			status: "proposed",
			proposedDelta: {
				milestones: [
					{
						id: "ms-new",
						title: "Orphaned Step",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-x",
								statement: "Step works",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
						],
						dependencies: ["ms-nonexistent"],
					},
				],
			},
			proposer: "lead",
			createdAt: "2026-09-23T10:25:00.000Z",
		};
		project.proposals["prop-4"] = proposal;

		const impact = previewRevision(project, "prop-4");

		expect(impact.coverageWarnings.some((w) => w.includes("dependency on 'ms-nonexistent'"))).toBe(true);
		expect(
			impact.coverageWarnings.some((w) =>
				w.includes("Unresolved assumption 'Performance acceptable for large graphs'"),
			),
		).toBe(true);
		expect(
			impact.coverageWarnings.some((w) => w.includes("Unresolved assumption 'All tasks retain historical links'")),
		).toBe(true);
	});

	it("computes accurate budget deltas and summaries", () => {
		const project = createMockProject();
		// current budget: ms-1 (1000 tokens, 5000ms, $10) + ms-2 (2000 tokens, 10000ms, $20) = 3000 tokens, 15000ms, $30
		const proposal: PlanProposal = {
			id: "prop-5",
			basedOnRevision: 4,
			rationale: "Budget reduction",
			payloadDigest: "digest-def",
			status: "proposed",
			proposedDelta: {
				milestones: [
					{
						id: "ms-1",
						title: "Setup Foundation",
						acceptedScopeRevision: 1,
						lifecycle: "draft",
						criteria: [
							{
								id: "crit-1",
								statement: "Baseline database schema migrated",
								evidenceClass: "functional-check",
								version: 1,
								requiredAt: "completion",
							},
						],
						dependencies: [],
						budgetAllocation: {
							tokens: 1200,
							wallTimeMs: 6000,
							amount: 12,
						},
					},
				],
			},
			estimates: {
				totalTokens: 1200,
				totalWallTimeMs: 6000,
				totalCost: 12,
			},
			proposer: "lead",
			createdAt: "2026-09-23T10:30:00.000Z",
		};
		project.proposals["prop-5"] = proposal;

		const impact = previewRevision(project, "prop-5");

		expect(impact.budgetDiff.currentTokens).toBe(3000);
		expect(impact.budgetDiff.proposedTokens).toBe(1200);
		expect(impact.budgetDiff.tokensDelta).toBe(-1800);

		expect(impact.budgetDiff.currentWallTimeMs).toBe(15000);
		expect(impact.budgetDiff.proposedWallTimeMs).toBe(6000);
		expect(impact.budgetDiff.wallTimeDelta).toBe(-9000);

		expect(impact.budgetDiff.currentCost).toBe(30);
		expect(impact.budgetDiff.proposedCost).toBe(12);
		expect(impact.budgetDiff.costDelta).toBe(-18);

		expect(impact.deterministicImpact.length).toBeGreaterThan(0);
	});
});
