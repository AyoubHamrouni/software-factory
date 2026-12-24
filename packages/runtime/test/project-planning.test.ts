import { describe, expect, it } from "vitest";
import {
	compilePlanningRequest,
	compilePlanProposal,
	DeterministicPlannerDouble,
	executePlanning,
	PlanningValidationError,
	type StructuredPlanProposal,
	validatePlanProposal,
} from "../src/project/planning.ts";
import type { ProjectSnapshot } from "../src/project/types.ts";

function createMockProjectSnapshot(): ProjectSnapshot {
	return {
		schemaVersion: 1,
		id: "proj-plan-test",
		ownerReference: "lead",
		objective: "Build a verified planning engine",
		lifecycle: "active",
		aggregateRevision: 3,
		acceptedPlanRevision: 1,
		repositoryIdentity: "local",
		createdAt: "2026-09-23T10:00:00.000Z",
		updatedAt: "2026-09-23T10:00:00.000Z",
		brief: {
			version: 1,
			objective: "Build a verified planning engine",
			constraints: ["Offline execution only", "Deterministic test doubles"],
			nonGoals: ["External LLM spending", "Cloud deployment"],
			unresolvedAssumptions: [
				"Deterministic planner meets PM requirements",
				"Single project lock prevents concurrent edits",
			],
			proposer: "lead",
			createdAt: "2026-09-23T10:00:00.000Z",
		},
		sources: {
			"src-arch": {
				id: "src-arch",
				uri: "file://docs/arch.md",
				digest: "a1b2c3d4e5f67890",
				provenance: "architecture-team",
				accessScope: "project:proj-plan-test",
				collectedAt: "2026-09-23T10:00:00.000Z",
				revoked: false,
			},
			"src-revoked": {
				id: "src-revoked",
				uri: "file://docs/old.md",
				digest: "oldhash123",
				provenance: "legacy",
				accessScope: "project:proj-plan-test",
				collectedAt: "2026-09-23T10:00:00.000Z",
				revoked: true,
			},
		},
		decisions: {
			"dec-1": {
				id: "dec-1",
				action: "accepted",
				actor: "lead",
				reason: "Use SQLite embedded store",
				scopeDigest: "",
				targetRevision: 2,
				timestamp: "2026-09-23T10:00:00.000Z",
			},
			"dec-2": {
				id: "dec-2",
				action: "rejected",
				actor: "lead",
				reason: "Do not use in-memory mock only",
				scopeDigest: "",
				targetRevision: 2,
				timestamp: "2026-09-23T10:00:00.000Z",
			},
		},
		milestones: {},
		proposals: {},
		taskLinks: {},
	};
}

describe("Planning Compiler and Boundary (08.2)", () => {
	it("compiles a bounded PlanningRequest from durable project state", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot, {
			purpose: "Milestone planning slice 2",
			milestoneBudget: { tokens: 10000, wallTimeMs: 60000, amount: 50 },
			allowedCapabilities: ["filesystem.read", "process.execute"],
		});

		expect(request.projectId).toBe("proj-plan-test");
		expect(request.currentRevision).toBe(3);
		expect(request.objective).toBe("Build a verified planning engine");
		expect(request.purpose).toBe("Milestone planning slice 2");
		expect(request.constraints).toEqual(["Offline execution only", "Deterministic test doubles"]);
		expect(request.nonGoals).toEqual(["External LLM spending", "Cloud deployment"]);
		expect(request.unresolvedAssumptions).toHaveLength(2);
		expect(request.sourceReferences).toHaveLength(1);
		expect(request.sourceReferences[0].id).toBe("src-arch"); // revoked source excluded
		expect(request.acceptedDecisions).toHaveLength(1);
		expect(request.acceptedDecisions?.[0].id).toBe("dec-1");
		expect(request.allowedCapabilities).toEqual(["filesystem.read", "process.execute"]);
	});

	it("generates a valid schema-compliant proposal using DeterministicPlannerDouble", async () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot, {
			milestoneBudget: { tokens: 5000, wallTimeMs: 10000 },
			allowedCapabilities: ["filesystem.read"],
		});

		const planner = new DeterministicPlannerDouble();
		const draft = await planner.plan(request);

		const validation = validatePlanProposal(draft, request);
		expect(validation.valid).toBe(true);

		// Proposal creates investigation tasks for unresolved assumptions
		expect(draft.proposedDelta.investigationTasks).toHaveLength(2);
		expect(draft.proposedDelta.investigationTasks?.[0].relatedAssumption).toBe(
			"Deterministic planner meets PM requirements",
		);

		// Sealing into PlanProposal
		const sealed = compilePlanProposal(draft, request, "offline-planner");
		expect(sealed.id).toBeDefined();
		expect(sealed.status).toBe("proposed");
		expect(sealed.basedOnRevision).toBe(3);
		expect(sealed.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(sealed.proposer).toBe("offline-planner");
	});

	it("rejects proposal with empty criteria on a milestone", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot);

		const invalidDraft: StructuredPlanProposal = {
			rationale: "Empty criteria proposal",
			proposedDelta: {
				milestones: [
					{
						id: "m-empty",
						title: "Empty Milestone",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [], // Empty criteria
					},
				],
			},
		};

		const validation = validatePlanProposal(invalidDraft, request);
		expect(validation.valid).toBe(false);
		if (!validation.valid) {
			expect(validation.errors.some((e) => e.includes("empty criteria"))).toBe(true);
		}

		expect(() => compilePlanProposal(invalidDraft, request)).toThrow(PlanningValidationError);
	});

	it("rejects proposal citing invented source references", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot);

		const invalidDraft: StructuredPlanProposal = {
			rationale: "Invented source proposal",
			proposedDelta: {
				sourceReferences: ["src-arch", "unregistered-source-99"],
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
								statement: "Statement 1",
								evidenceClass: "functional-check",
								requiredAt: "completion",
								specification: { sourceId: "phantom-spec-source" },
							},
						],
					},
				],
			},
		};

		const validation = validatePlanProposal(invalidDraft, request);
		expect(validation.valid).toBe(false);
		if (!validation.valid) {
			expect(validation.errors.some((e) => e.includes("unregistered-source-99"))).toBe(true);
			expect(validation.errors.some((e) => e.includes("phantom-spec-source"))).toBe(true);
		}
	});

	it("rejects cyclic work in milestone dependencies", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot);

		const planner = new DeterministicPlannerDouble({
			faults: { simulateCycle: true },
		});

		return planner.plan(request).then((draft) => {
			const validation = validatePlanProposal(draft, request);
			expect(validation.valid).toBe(false);
			if (!validation.valid) {
				expect(validation.errors.some((e) => e.includes("Cyclic work detected"))).toBe(true);
			}
		});
	});

	it("rejects capability expansion beyond granted policy", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot, {
			allowedCapabilities: ["filesystem.read"], // network not allowed
		});

		const planner = new DeterministicPlannerDouble({
			faults: { simulateCapabilityExpansion: true },
		});

		return planner.plan(request).then((draft) => {
			const validation = validatePlanProposal(draft, request);
			expect(validation.valid).toBe(false);
			if (!validation.valid) {
				expect(validation.errors.some((e) => e.includes("Capability expansion requested"))).toBe(true);
			}
		});
	});

	it("rejects unbounded estimates and estimates exceeding budget", () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot, {
			milestoneBudget: { tokens: 5000, wallTimeMs: 10000, amount: 20 },
		});

		// 1. Missing basis
		const missingBasisDraft: StructuredPlanProposal = {
			rationale: "Missing basis",
			proposedDelta: {
				milestones: [
					{
						id: "m1",
						title: "M1",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "c1",
								version: 1,
								statement: "All tests green",
								evidenceClass: "functional-check",
								requiredAt: "completion",
							},
						],
					},
				],
			},
			estimates: {
				items: [
					{
						milestoneId: "m1",
						basis: "", // missing basis
						uncertainty: "low",
					},
				],
			},
		};

		const res1 = validatePlanProposal(missingBasisDraft, request);
		expect(res1.valid).toBe(false);
		if (!res1.valid) {
			expect(res1.errors.some((e) => e.includes("lacks an explicit basis"))).toBe(true);
		}

		// 2. Exceeding token budget
		const exceedingDraft: StructuredPlanProposal = {
			rationale: "Exceeding budget",
			proposedDelta: {
				milestones: [
					{
						id: "m1",
						title: "M1",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "c1",
								version: 1,
								statement: "All tests green",
								evidenceClass: "functional-check",
								requiredAt: "completion",
							},
						],
					},
				],
			},
			estimates: {
				items: [
					{
						milestoneId: "m1",
						basis: "Measured history",
						uncertainty: "medium",
						tokens: 8000,
					},
				],
				totalTokens: 8000, // Budget is 5000
			},
		};

		const res2 = validatePlanProposal(exceedingDraft, request);
		expect(res2.valid).toBe(false);
		if (!res2.valid) {
			expect(res2.errors.some((e) => e.includes("exceeds milestone budget tokens"))).toBe(true);
		}
	});

	it("executes planning with bounded retry policy recovering from transient fault", async () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot);

		// Fails on attempt 1, recovers on attempt 2
		const planner = new DeterministicPlannerDouble({
			faults: { failUntilAttempt: 2 },
		});

		const result = await executePlanning(planner, request, { maxRetries: 2 });
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.attempts).toBe(2);
			expect(result.proposal.status).toBe("proposed");
		}
	});

	it("produces editable draft and error list when retries are exhausted without modifying storage", async () => {
		const snapshot = createMockProjectSnapshot();
		const request = compilePlanningRequest(snapshot);

		// Always fails with empty criteria
		const planner = new DeterministicPlannerDouble({
			faults: { simulateEmptyCriteria: true },
		});

		const result = await executePlanning(planner, request, { maxRetries: 1 });
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.attempts).toBe(2); // Attempt 1 + 1 retry
			expect(result.errors.length).toBeGreaterThan(0);
			expect(result.draft).toBeDefined();
			expect(result.draft?.rationale).toBe("Milestone with empty criteria");
		}
	});
});
