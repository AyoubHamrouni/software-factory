import { describe, expect, it } from "vitest";
import {
	type ComparisonRunRecord,
	compareCohorts,
	getAllPilotScripts,
	getPilotScript,
	PILOT_SCRIPTS,
	validateComparisonEligibility,
} from "../src/comparison-protocol.ts";

function createMockRun(overrides: Partial<ComparisonRunRecord> = {}): ComparisonRunRecord {
	return {
		runId: "run-001",
		scenarioId: "clean-milestone-completion",
		cohort: "development",
		comparisonType: "same-model-runtime",
		model: "claude-3-7-sonnet",
		provider: "anthropic",
		environment: "linux-x64-node22",
		budgetTokens: 50_000,
		repoCommit: "a1b2c3d4e5f67890abcdef1234567890abcdef12",
		isPiBaseline: false,
		outcome: "satisfied",
		wallTimeMs: 1200,
		totalTokens: 15_000,
		costUsd: 0.05,
		...overrides,
	};
}

describe("Comparison Protocol (Plan 12, slice 12.4)", () => {
	describe("Eligibility & Incomparability Checks", () => {
		it("accepts identical configuration runs in same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1" });
			const treatment = createMockRun({ runId: "treat-1" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(true);
			expect(result.rejectionReasons).toEqual([]);
		});

		it("rejects runs with different models under same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1", model: "claude-3-7-sonnet" });
			const treatment = createMockRun({ runId: "treat-1", model: "gpt-4o" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain(
				"Incomparable runs: models differ ('claude-3-7-sonnet' vs 'gpt-4o')",
			);
		});

		it("rejects runs with different providers under same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1", provider: "anthropic" });
			const treatment = createMockRun({ runId: "treat-1", provider: "openrouter" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Incomparable runs: providers differ");
		});

		it("rejects runs with different environments under same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1", environment: "linux-x64-node22" });
			const treatment = createMockRun({ runId: "treat-1", environment: "darwin-arm64-node22" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Incomparable runs: environments differ");
		});

		it("rejects runs with different token budgets under same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1", budgetTokens: 50_000 });
			const treatment = createMockRun({ runId: "treat-1", budgetTokens: 100_000 });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Incomparable runs: budget tokens differ (50000 vs 100000)");
		});

		it("rejects runs with different repository commits under same-model-runtime", () => {
			const control = createMockRun({ runId: "ctrl-1", repoCommit: "commit-aaa" });
			const treatment = createMockRun({ runId: "treat-1", repoCommit: "commit-bbb" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Incomparable runs: repository commits differ");
		});

		it("rejects pairing runs from different cohorts (development vs held-out)", () => {
			const control = createMockRun({ runId: "ctrl-1", cohort: "development" });
			const treatment = createMockRun({ runId: "treat-1", cohort: "held-out" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Cohort mismatch");
		});

		it("rejects pairing runs from different scenarios", () => {
			const control = createMockRun({ runId: "ctrl-1", scenarioId: "scenario-a" });
			const treatment = createMockRun({ runId: "treat-1", scenarioId: "scenario-b" });

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("Scenario mismatch");
		});
	});

	describe("Pi Baseline Boundary Enforcement", () => {
		it("allows Pi baseline comparisons that test runtime behavior only", () => {
			const control = createMockRun({
				runId: "pi-base-1",
				isPiBaseline: true,
				claimsProductManagementSuperiority: false,
			});
			const treatment = createMockRun({
				runId: "runtime-1",
				isPiBaseline: false,
			});

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(true);
			expect(result.rejectionReasons).toEqual([]);
		});

		it("strictly rejects claims of product-management superiority for Pi baseline", () => {
			const control = createMockRun({
				runId: "pi-base-1",
				isPiBaseline: true,
				claimsProductManagementSuperiority: true,
			});
			const treatment = createMockRun({
				runId: "runtime-1",
				isPiBaseline: false,
			});

			const result = validateComparisonEligibility(control, treatment);
			expect(result.eligible).toBe(false);
			expect(result.rejectionReasons[0]).toContain("cannot validate product-management superiority");
		});
	});

	describe("Cohort Comparison & Complete Failure Disclosure", () => {
		it("preserves and discloses all failed, interrupted, errored, and missing attempts without dropping", () => {
			const pairs = [
				{
					control: createMockRun({ runId: "c1", outcome: "satisfied" }),
					treatment: createMockRun({ runId: "t1", outcome: "satisfied" }),
				},
				{
					control: createMockRun({ runId: "c2", outcome: "failed" }),
					treatment: createMockRun({ runId: "t2", outcome: "satisfied" }),
				},
				{
					control: createMockRun({ runId: "c3", outcome: "interrupted" }),
					treatment: createMockRun({ runId: "t3", outcome: "failed" }),
				},
				{
					control: createMockRun({ runId: "c4", outcome: "errored" }),
					treatment: createMockRun({ runId: "t4", outcome: "missing" }),
				},
			];

			const report = compareCohorts(pairs);

			expect(report.totalPairs).toBe(4);
			expect(report.eligiblePairs).toBe(4);
			expect(report.rejectedPairs).toHaveLength(0);

			// Control: 1 satisfied out of 4 = 0.25
			expect(report.controlPassRate).toBe(0.25);
			// Treatment: 2 satisfied out of 4 = 0.50
			expect(report.treatmentPassRate).toBe(0.5);
			expect(report.passRateLift).toBeCloseTo(0.25);

			// Complete failure disclosure verification:
			expect(report.completeFailureDisclosure.controlFailuresCount).toBe(3);
			expect(report.completeFailureDisclosure.treatmentFailuresCount).toBe(2);

			expect(report.completeFailureDisclosure.controlOutcomeCounts).toEqual({
				satisfied: 1,
				failed: 1,
				inconclusive: 0,
				interrupted: 1,
				errored: 1,
				missing: 0,
			});

			expect(report.completeFailureDisclosure.treatmentOutcomeCounts).toEqual({
				satisfied: 2,
				failed: 1,
				inconclusive: 0,
				interrupted: 0,
				errored: 0,
				missing: 1,
			});

			// Every single failure is explicitly disclosed with runId, system, and outcome
			const disclosed = report.completeFailureDisclosure.disclosedFailures;
			expect(disclosed).toHaveLength(5); // 3 control failures + 2 treatment failures
			expect(disclosed).toContainEqual({
				runId: "c2",
				scenarioId: "clean-milestone-completion",
				cohort: "development",
				system: "control",
				outcome: "failed",
			});
			expect(disclosed).toContainEqual({
				runId: "c3",
				scenarioId: "clean-milestone-completion",
				cohort: "development",
				system: "control",
				outcome: "interrupted",
			});
			expect(disclosed).toContainEqual({
				runId: "c4",
				scenarioId: "clean-milestone-completion",
				cohort: "development",
				system: "control",
				outcome: "errored",
			});
			expect(disclosed).toContainEqual({
				runId: "t3",
				scenarioId: "clean-milestone-completion",
				cohort: "development",
				system: "treatment",
				outcome: "failed",
			});
			expect(disclosed).toContainEqual({
				runId: "t4",
				scenarioId: "clean-milestone-completion",
				cohort: "development",
				system: "treatment",
				outcome: "missing",
			});
		});

		it("segregates rejected pairs and computes metrics only over eligible pairs", () => {
			const pairs = [
				{
					control: createMockRun({ runId: "c1", outcome: "satisfied" }),
					treatment: createMockRun({ runId: "t1", outcome: "satisfied" }),
				},
				{
					control: createMockRun({ runId: "c2", model: "model-x", outcome: "satisfied" }),
					treatment: createMockRun({ runId: "t2", model: "model-y", outcome: "satisfied" }), // rejected
				},
			];

			const report = compareCohorts(pairs);
			expect(report.totalPairs).toBe(2);
			expect(report.eligiblePairs).toBe(1);
			expect(report.rejectedPairs).toHaveLength(1);
			expect(report.rejectedPairs[0].controlRunId).toBe("c2");
			expect(report.rejectedPairs[0].treatmentRunId).toBe("t2");
			expect(report.controlPassRate).toBe(1.0);
			expect(report.treatmentPassRate).toBe(1.0);
		});
	});

	describe("Pilot Scripts Manifest & Definitions", () => {
		const requiredPilotScriptIds = [
			"objective-explanation",
			"blocker-discovery",
			"scope-decision",
			"evidence-review",
		] as const;

		it("defines all four required pilot scripts", () => {
			for (const id of requiredPilotScriptIds) {
				const script = getPilotScript(id);
				expect(script.id).toBe(id);
				expect(script.title).toBeTruthy();
				expect(script.purpose).toBeTruthy();
				expect(script.prerequisites.length).toBeGreaterThan(0);
				expect(script.steps.length).toBeGreaterThan(0);
				expect(script.expectedArtifacts.length).toBeGreaterThan(0);
				expect(script.passFailRubric.passCriteria.length).toBeGreaterThan(0);
				expect(script.passFailRubric.failCriteria.length).toBeGreaterThan(0);
			}
		});

		it("getAllPilotScripts returns complete collection", () => {
			const scripts = getAllPilotScripts();
			expect(scripts).toHaveLength(4);
			const ids = scripts.map((s) => s.id);
			expect(ids).toEqual(expect.arrayContaining([...requiredPilotScriptIds]));
		});

		it("throws when requesting an unknown pilot script ID", () => {
			expect(() => getPilotScript("unknown-script" as any)).toThrow("Unknown pilot script ID");
		});

		it("verifies sequential step numbering in all pilot scripts", () => {
			for (const script of Object.values(PILOT_SCRIPTS)) {
				script.steps.forEach((step, idx) => {
					expect(step.stepNumber).toBe(idx + 1);
					expect(step.instruction).toBeTruthy();
					expect(step.expectedOutput).toBeTruthy();
				});
			}
		});
	});
});
