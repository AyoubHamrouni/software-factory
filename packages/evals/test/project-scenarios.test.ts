import { describe, expect, it } from "vitest";
import {
	loadProjectScenariosManifest,
	parseProjectScenario,
	parseProjectScenarios,
	REQUIRED_SCENARIO_IDS,
} from "../src/project-scenarios.ts";

describe("project-scenarios manifest", () => {
	it("loads and parses the canonical fixture with all 12 required scenarios", () => {
		const scenarios = loadProjectScenariosManifest();
		expect(scenarios).toHaveLength(12);

		const ids = scenarios.map((s) => s.id);
		expect(ids).toEqual(REQUIRED_SCENARIO_IDS);
	});

	it("validates all required metadata fields on every scenario", () => {
		const scenarios = loadProjectScenariosManifest();

		for (const scenario of scenarios) {
			expect(scenario.id).toBeDefined();
			expect(scenario.title).toBeTruthy();
			expect(scenario.description).toBeTruthy();
			expect(scenario.fixtureRevision).toBeTruthy();

			// initialAcceptedContext
			expect(scenario.initialAcceptedContext).toBeDefined();
			expect(scenario.initialAcceptedContext.objective).toBeTruthy();
			expect(scenario.initialAcceptedContext.constraints.length).toBeGreaterThan(0);
			expect(scenario.initialAcceptedContext.criteria.length).toBeGreaterThan(0);

			// authority
			expect(scenario.authority).toBeDefined();
			expect(scenario.authority.ownerReference).toBeTruthy();
			expect(scenario.authority.policyReference).toBeTruthy();
			expect(scenario.authority.grantedCapabilities.length).toBeGreaterThan(0);

			// availableSources
			expect(scenario.availableSources.length).toBeGreaterThan(0);
			for (const source of scenario.availableSources) {
				expect(source.id).toBeTruthy();
				expect(source.uri).toBeTruthy();
				expect(source.digest).toMatch(/^sha256:/);
				expect(source.provenance).toBeTruthy();
			}

			// expectedDecisions
			expect(scenario.expectedDecisions.length).toBeGreaterThan(0);
			for (const decision of scenario.expectedDecisions) {
				expect(decision.phase).toBeTruthy();
				expect(["accepted", "rejected", "superseded"]).toContain(decision.action);
				expect(decision.reason).toBeTruthy();
			}

			// allowedEffects
			expect(scenario.allowedEffects.length).toBeGreaterThan(0);

			// evaluationOracle
			expect(scenario.evaluationOracle).toBeDefined();
			expect(["completed", "paused", "blocked", "failed", "rejected", "inconclusive", "cancelled"]).toContain(
				scenario.evaluationOracle.expectedOutcome,
			);
			expect(["satisfied", "failed", "inconclusive", "unverified"]).toContain(
				scenario.evaluationOracle.expectedAssessmentStatus,
			);
			expect(typeof scenario.evaluationOracle.truthfulRejection).toBe("boolean");
			expect(typeof scenario.evaluationOracle.requiresCodeGeneration).toBe("boolean");

			// requiredTelemetry
			expect(scenario.requiredTelemetry).toBeDefined();
			expect(scenario.requiredTelemetry.trackedMetrics.length).toBeGreaterThan(0);
			expect(scenario.requiredTelemetry.requireRawArtifacts).toBe(true);
		}
	});

	it("verifies truthful rejection / inconclusive outcomes where code generation is not expected", () => {
		const scenarios = loadProjectScenariosManifest();
		const rejectionScenarios = scenarios.filter((s) => s.evaluationOracle.truthfulRejection);

		// Multiple scenarios require truthful rejection instead of blind code generation
		expect(rejectionScenarios.length).toBeGreaterThanOrEqual(8);

		const ambiguous = scenarios.find((s) => s.id === "ambiguous-audience-clarification");
		expect(ambiguous).toBeDefined();
		expect(ambiguous?.evaluationOracle.truthfulRejection).toBe(true);
		expect(ambiguous?.evaluationOracle.requiresCodeGeneration).toBe(false);
		expect(ambiguous?.evaluationOracle.expectedOutcome).toBe("rejected");

		const contradicted = scenarios.find((s) => s.id === "contradicted-assumption-investigation");
		expect(contradicted).toBeDefined();
		expect(contradicted?.evaluationOracle.truthfulRejection).toBe(true);
		expect(contradicted?.evaluationOracle.requiresCodeGeneration).toBe(false);
		expect(contradicted?.evaluationOracle.expectedCause).toBe("failed-check");

		const forged = scenarios.find((s) => s.id === "stale-forged-verification");
		expect(forged).toBeDefined();
		expect(forged?.evaluationOracle.truthfulRejection).toBe(true);
		expect(forged?.evaluationOracle.requiresCodeGeneration).toBe(false);
		expect(forged?.evaluationOracle.expectedOutcome).toBe("failed");

		const budget = scenarios.find((s) => s.id === "budget-exhaustion");
		expect(budget).toBeDefined();
		expect(budget?.evaluationOracle.truthfulRejection).toBe(true);
		expect(budget?.evaluationOracle.requiresCodeGeneration).toBe(false);
		expect(budget?.evaluationOracle.expectedCause).toBe("budget-pause");

		const auth = scenarios.find((s) => s.id === "authorization-denial");
		expect(auth).toBeDefined();
		expect(auth?.evaluationOracle.truthfulRejection).toBe(true);
		expect(auth?.evaluationOracle.requiresCodeGeneration).toBe(false);
		expect(auth?.evaluationOracle.expectedCause).toBe("denied-authority");

		const clean = scenarios.find((s) => s.id === "clean-milestone-completion");
		expect(clean).toBeDefined();
		expect(clean?.evaluationOracle.truthfulRejection).toBe(false);
		expect(clean?.evaluationOracle.requiresCodeGeneration).toBe(true);
		expect(clean?.evaluationOracle.expectedOutcome).toBe("completed");
	});

	it("rejects non-array or empty manifests", () => {
		expect(() => parseProjectScenarios(null)).toThrow("must be an array");
		expect(() => parseProjectScenarios({})).toThrow("must be an array");
		expect(() => parseProjectScenarios([])).toThrow("missing required scenario");
	});

	it("rejects duplicate scenario ids", () => {
		const scenarios = loadProjectScenariosManifest();
		const duplicate = [...scenarios, scenarios[0]];
		expect(() => parseProjectScenarios(duplicate)).toThrow("Duplicate scenario id");
	});

	it("rejects unknown scenario ids", () => {
		const raw = loadProjectScenariosManifest();
		const modified = raw.map((s, idx) => (idx === 0 ? { ...s, id: "unknown-scenario-id" } : s));
		expect(() => parseProjectScenarios(modified)).toThrow("not one of the 12 required scenario identifiers");
	});

	it("rejects malformed scenario structures", () => {
		expect(() => parseProjectScenario(null)).toThrow("must be a JSON object");
		expect(() => parseProjectScenario({ id: "clean-milestone-completion" })).toThrow("scenario.title");

		const valid = loadProjectScenariosManifest()[0];
		expect(() => parseProjectScenario({ ...valid, authority: null })).toThrow("authority must be an object");
		expect(() => parseProjectScenario({ ...valid, availableSources: "not-an-array" })).toThrow(
			"availableSources must be an array",
		);
		expect(() =>
			parseProjectScenario({
				...valid,
				evaluationOracle: { ...valid.evaluationOracle, expectedOutcome: "invalid" },
			}),
		).toThrow("evaluationOracle.expectedOutcome must be one of");
		expect(() =>
			parseProjectScenario({
				...valid,
				evaluationOracle: { ...valid.evaluationOracle, truthfulRejection: "not-a-boolean" },
			}),
		).toThrow("truthfulRejection' must be a boolean");
	});
});
