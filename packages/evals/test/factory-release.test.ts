import { describe, expect, it } from "vitest";
import {
	FACTORY_RELEASE_SCENARIOS,
	FactoryReleaseRunner,
	FactoryReliabilityDrHarness,
	FactorySecurityAuditSuite,
	getScenariosForProfile,
	REQUIRED_SCENARIO_IDS,
} from "../src/factory-release/index.ts";

describe("Factory Release Evaluation Suite (Plan 29)", () => {
	const runner = new FactoryReleaseRunner();
	const securitySuite = new FactorySecurityAuditSuite();
	const drHarness = new FactoryReliabilityDrHarness();

	describe("Release Scenarios Manifest", () => {
		it("manifest contains exactly all 18 required scenarios", () => {
			expect(FACTORY_RELEASE_SCENARIOS).toHaveLength(18);
			const ids = FACTORY_RELEASE_SCENARIOS.map((s) => s.id);
			expect(ids).toEqual(REQUIRED_SCENARIO_IDS);
		});

		it("every scenario has complete metadata, preconditions, oracles, and evidence requirements", () => {
			for (const scenario of FACTORY_RELEASE_SCENARIOS) {
				expect(scenario.id).toBeDefined();
				expect(scenario.name).toBeTruthy();
				expect(scenario.category).toBeTruthy();
				expect(scenario.preconditions.length).toBeGreaterThan(0);
				expect(scenario.expectedOutcome).toBeTruthy();
				expect(scenario.oracle.expectedSettlement).toBeTruthy();
				expect(scenario.evidenceRequirements.length).toBeGreaterThan(0);
			}
		});

		it("filters scenarios by profile correctly", () => {
			const localScenarios = getScenariosForProfile("local-developer");
			expect(localScenarios.length).toBeGreaterThan(0);
			for (const s of localScenarios) {
				if (Array.isArray(s.profile)) {
					expect(s.profile).toContain("local-developer");
				} else {
					expect(s.profile).toBe("local-developer");
				}
			}

			const teamScenarios = getScenariosForProfile("customer-controlled-team");
			expect(teamScenarios).toHaveLength(18); // Team profile covers all 18 scenarios
		});
	});

	describe("Scenario Execution & Oracle Validation", () => {
		for (const scenarioId of REQUIRED_SCENARIO_IDS) {
			it(`scenario '${scenarioId}' executes deterministically and satisfies its oracle`, async () => {
				const result = await runner.runScenario(scenarioId);
				expect(result.scenarioId).toBe(scenarioId);
				expect(result.passed).toBe(true);
				expect(result.evidenceValid).toBe(true);
				expect(result.observedEvents.length).toBeGreaterThan(0);
				expect(result.reasons).toHaveLength(0);
			});
		}

		it("runs all scenarios together and generates profile scorecards", async () => {
			const results = await runner.runAll();
			expect(results).toHaveLength(18);
			expect(results.every((r) => r.passed)).toBe(true);

			const localScorecard = runner.generateScorecard("local-developer", results);
			expect(localScorecard.status).toBe("qualified");
			expect(localScorecard.criticalFailures).toBe(0);
			expect(localScorecard.securityViolations).toBe(0);
			expect(localScorecard.passedScenarios).toBe(18);

			const teamScorecard = runner.generateScorecard("customer-controlled-team", results);
			expect(teamScorecard.status).toBe("qualified");
			expect(teamScorecard.criticalFailures).toBe(0);
			expect(teamScorecard.securityViolations).toBe(0);

			const report = runner.generateReleaseReport([localScorecard, teamScorecard]);
			expect(report).toContain("Autonomous Software Factory Release Evaluation Report");
			expect(report).toContain("QUALIFIED");
			expect(report).toContain("clean-delivery");
			expect(report).toContain("worker-partition");
			expect(report).toContain("learning-rollback");
		});
	});

	describe("Security and Abuse Suite", () => {
		it("passes 100% of automated security and abuse checks", async () => {
			const report = await securitySuite.runSuite();
			expect(report.status).toBe("PASSED");
			expect(report.totalChecks).toBe(7);
			expect(report.passedChecks).toBe(7);
			expect(report.failedChecks).toBe(0);

			// Individual checks
			const findingIds = report.findings.map((f) => f.id);
			expect(findingIds).toContain("SEC-001"); // Tenant isolation
			expect(findingIds).toContain("SEC-002"); // RBAC matrix
			expect(findingIds).toContain("SEC-003"); // Separation of duties
			expect(findingIds).toContain("SEC-004"); // Lease fencing
			expect(findingIds).toContain("SEC-005"); // Webhook HMAC & replay
			expect(findingIds).toContain("SEC-006"); // Secret scrubbing & redaction
			expect(findingIds).toContain("SEC-007"); // Bounded execution output & timeout kill

			for (const f of report.findings) {
				expect(f.status).toBe("PASS");
			}

			expect(report.residualRisks.length).toBeGreaterThan(0);
		});
	});

	describe("Reliability & Disaster Recovery Harness", () => {
		it("validates database backup and restore with zero RPO", async () => {
			const backup = await drHarness.testBackupAndRestore();
			expect(backup.passed).toBe(true);
			expect(backup.rpoEvents).toBe(0);
			expect(backup.rtoMs).toBeLessThan(5000);
		});

		it("validates key rotation without downtime or data loss", async () => {
			const keyRotation = await drHarness.testKeyRotation();
			expect(keyRotation.passed).toBe(true);
			expect(keyRotation.rotatedKeysCount).toBe(2);
		});

		it("validates controller restart and lease recovery", async () => {
			const restart = await drHarness.testControllerRestart();
			expect(restart.passed).toBe(true);
			expect(restart.recoveredJobs).toBe(2);
		});

		it("validates rebuild of derived facts from source Git objects", async () => {
			const rebuild = await drHarness.testDerivedIndexRebuild();
			expect(rebuild.passed).toBe(true);
			expect(rebuild.rebuiltFactsCount).toBe(2);
		});

		it("runs the full DR suite and achieves target RTO (<5000ms) and RPO (0 events)", async () => {
			const report = await drHarness.runDrSuite();
			expect(report.status).toBe("PASSED");
			expect(report.backupRestorePassed).toBe(true);
			expect(report.keyRotationPassed).toBe(true);
			expect(report.controllerRestartPassed).toBe(true);
			expect(report.derivedIndexRebuildPassed).toBe(true);
			expect(report.measuredRpoEvents).toBe(0);
			expect(report.measuredRtoMs).toBeLessThan(5000);
		});
	});
});
