import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assessLearning,
	exportPrivacySafeLearningSummary,
	proposeFollowUpFromLearning,
} from "../src/project/learning.ts";
import { type ObservationInput, recordObservation } from "../src/project/observations.ts";
import { ProjectService } from "../src/project/service.ts";
import { ValidationError } from "../src/project/store.ts";

const tempRoots: string[] = [];
const services: ProjectService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) {
		service.close();
	}
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "project-learning-test-"));
	tempRoots.push(root);
	return root;
}

async function openService(): Promise<ProjectService> {
	const root = makeRoot();
	const service = await ProjectService.open(join(root, "runtime.sqlite"));
	services.push(service);
	return service;
}

async function setupProject(service: ProjectService, projectId: string): Promise<void> {
	await service.createProject({
		commandId: `cmd-learn-create-${projectId}`,
		expectedRevision: null,
		actor: "tester",
		input: { id: projectId, objective: `learning test objective for ${projectId}` },
	});
}

function sampleUsabilityObservation(overrides: Partial<ObservationInput> = {}): ObservationInput {
	return {
		source: "interview-usability-1",
		collector: "ux-researcher",
		collectedAt: "2026-09-01T10:00:00.000Z",
		window: "2026-08-25/2026-09-01",
		subject: "checkout-ux",
		cohort: "first-time-buyers",
		outcomeHypothesis: "one-click-checkout-reduces-friction",
		method: "moderated usability session with 5 users",
		limitations: ["small sample size n=5", "desktop only"],
		accessScope: "project-local",
		provenance: "testimony",
		result: "supported",
		suggestions: ["simplify address input field"],
		...overrides,
	};
}

function sampleFunctionalObservation(overrides: Partial<ObservationInput> = {}): ObservationInput {
	return {
		source: "load-test-runner",
		collector: "ci-pipeline",
		collectedAt: "2026-09-01T12:00:00.000Z",
		window: "2026-08-25/2026-09-01",
		subject: "api-gateway",
		criterionId: "c-throughput",
		method: "k6 1000 rps stress test",
		limitations: ["synthetic load", "staging database"],
		accessScope: "project-local",
		provenance: "manual-entry",
		result: "pass",
		...overrides,
	};
}

describe("Learning to decisions (Plan 11, slice 11.5)", () => {
	describe("assessment status and question/window scoping", () => {
		it("evaluates unmeasured status when no eligible observations exist in the window", async () => {
			const service = await openService();
			await setupProject(service, "p-unmeasured");

			const assessment = await assessLearning({
				projectId: "p-unmeasured",
				projectStore: service.store,
				question: "Does the new search indexing reduce query latency?",
				evidenceWindow: "2026-08-01/2026-08-15",
				subject: "search-indexing",
				actor: "evaluator",
				commandId: "cmd-eval-1",
			});

			expect(assessment.status).toBe("unmeasured");
			expect(assessment.recommendation).toBe("investigate");
			expect(assessment.supportingObservationIds).toEqual([]);
			expect(assessment.contradictedObservationIds).toEqual([]);
			expect(assessment.question).toBe("Does the new search indexing reduce query latency?");
			expect(assessment.evidenceWindow).toBe("2026-08-01/2026-08-15");
			expect(assessment.rationale).toContain("No eligible observations found");
		});

		it("evaluates supported status when observations validate hypothesis", async () => {
			const service = await openService();
			await setupProject(service, "p-supported");

			const rec = await recordObservation({
				commandId: "cmd-rec-1",
				actor: "tester",
				projectId: "p-supported",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					result: "supported",
					outcomeHypothesis: "h-faster-checkout",
				}),
			});

			const assessment = await assessLearning({
				projectId: "p-supported",
				projectStore: service.store,
				question: "Does one-click checkout reduce buyer friction?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "checkout-ux",
				outcomeHypothesis: "h-faster-checkout",
				actor: "evaluator",
				commandId: "cmd-eval-2",
			});

			expect(assessment.status).toBe("supported");
			expect(assessment.recommendation).toBe("proceed");
			expect(assessment.supportingObservationIds).toContain(rec.observationId);
			expect(assessment.contradictedObservationIds).toEqual([]);
			expect(assessment.citedObservationIds).toContain(rec.observationId);
		});

		it("evaluates contradicted status and issues a stop/revise recommendation", async () => {
			const service = await openService();
			await setupProject(service, "p-contradicted");

			const rec = await recordObservation({
				commandId: "cmd-rec-fail",
				actor: "tester",
				projectId: "p-contradicted",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					result: "contradicted",
					outcomeHypothesis: "h-mobile-flow",
					limitations: ["participants encountered modal freeze"],
				}),
			});

			const assessment = await assessLearning({
				projectId: "p-contradicted",
				projectStore: service.store,
				question: "Does the mobile modal flow improve completion rate?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "checkout-ux",
				outcomeHypothesis: "h-mobile-flow",
				actor: "evaluator",
				commandId: "cmd-eval-3",
			});

			expect(assessment.status).toBe("contradicted");
			expect(["stop", "revise"]).toContain(assessment.recommendation);
			expect(assessment.contradictedObservationIds).toContain(rec.observationId);
			expect(assessment.supportingObservationIds).toEqual([]);
			expect(assessment.limitations).toContain("participants encountered modal freeze");
		});

		it("evaluates inconclusive status when observations conflict", async () => {
			const service = await openService();
			await setupProject(service, "p-conflicting");

			const recPos = await recordObservation({
				commandId: "cmd-rec-pos",
				actor: "tester",
				projectId: "p-conflicting",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					result: "supported",
					outcomeHypothesis: "h-search-ranking",
				}),
			});

			const recNeg = await recordObservation({
				commandId: "cmd-rec-neg",
				actor: "tester",
				projectId: "p-conflicting",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					source: "interview-usability-2",
					result: "contradicted",
					outcomeHypothesis: "h-search-ranking",
				}),
			});

			const assessment = await assessLearning({
				projectId: "p-conflicting",
				projectStore: service.store,
				question: "Is new search ranking improving user engagement?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "checkout-ux",
				outcomeHypothesis: "h-search-ranking",
				actor: "evaluator",
				commandId: "cmd-eval-4",
			});

			expect(assessment.status).toBe("inconclusive");
			expect(assessment.recommendation).toBe("investigate");
			expect(assessment.supportingObservationIds).toContain(recPos.observationId);
			expect(assessment.contradictedObservationIds).toContain(recNeg.observationId);
			expect(assessment.rationale).toMatch(/conflict|inconclusive/i);
		});
	});

	describe("distinguishing usability from functionality", () => {
		it("separates usability observations from functional checks", async () => {
			const service = await openService();
			await setupProject(service, "p-distinguish");

			const usabilityObs = await recordObservation({
				commandId: "cmd-rec-u",
				actor: "tester",
				projectId: "p-distinguish",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					subject: "release-v1",
					criterionId: "crit-ux",
					result: "supported",
				}),
			});

			const functionalObs = await recordObservation({
				commandId: "cmd-rec-f",
				actor: "tester",
				projectId: "p-distinguish",
				projectStore: service.store,
				observation: sampleFunctionalObservation({
					subject: "release-v1",
					criterionId: "crit-api",
					result: "pass",
				}),
			});

			const assessment = await assessLearning({
				projectId: "p-distinguish",
				projectStore: service.store,
				question: "What did release testing establish across UX and API?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "release-v1",
				actor: "evaluator",
				commandId: "cmd-eval-distinguish",
			});

			expect(assessment.usabilityObservationIds).toContain(usabilityObs.observationId);
			expect(assessment.usabilityObservationIds).not.toContain(functionalObs.observationId);
			expect(assessment.functionalityObservationIds).toContain(functionalObs.observationId);
			expect(assessment.functionalityObservationIds).not.toContain(usabilityObs.observationId);
		});
	});

	describe("hallucination prevention and participant verification", () => {
		it("refuses model summaries citing non-existent observation IDs", async () => {
			const service = await openService();
			await setupProject(service, "p-hallucinate");

			await expect(
				assessLearning({
					projectId: "p-hallucinate",
					projectStore: service.store,
					question: "Did users find the workflow intuitive?",
					evidenceWindow: "2026-08-25/2026-09-01",
					subject: "workflow",
					actor: "evaluator",
					commandId: "cmd-eval-bad-cite",
					citedObservationIds: ["non-existent-obs-id-1234"],
				}),
			).rejects.toThrow(ValidationError);
		});

		it("refuses summaries inventing participants or cohorts not in real observations", async () => {
			const service = await openService();
			await setupProject(service, "p-participants");

			await recordObservation({
				commandId: "cmd-rec-real",
				actor: "tester",
				projectId: "p-participants",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					cohort: "first-time-buyers",
					result: "supported",
				}),
			});

			await expect(
				assessLearning({
					projectId: "p-participants",
					projectStore: service.store,
					question: "Did enterprise users adopt the tool?",
					evidenceWindow: "2026-08-25/2026-09-01",
					subject: "checkout-ux",
					actor: "evaluator",
					commandId: "cmd-eval-bad-cohort",
					assertedParticipants: ["invented-enterprise-cohort"],
				}),
			).rejects.toThrow(ValidationError);
		});
	});

	describe("confidentiality and access scope", () => {
		it("does not leak confidential observations outside project access scope", async () => {
			const service = await openService();
			await setupProject(service, "p-scope-a");
			await setupProject(service, "p-scope-b");

			const recA = await recordObservation({
				commandId: "cmd-rec-secret-a",
				actor: "tester",
				projectId: "p-scope-a",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					accessScope: "restricted-executive",
					result: "supported",
				}),
			});

			// Trying to evaluate project B using an observation from project A must be rejected
			await expect(
				assessLearning({
					projectId: "p-scope-b",
					projectStore: service.store,
					question: "Cross project question",
					evidenceWindow: "2026-08-25/2026-09-01",
					subject: "checkout-ux",
					actor: "evaluator",
					commandId: "cmd-eval-leak",
					citedObservationIds: [recA.observationId],
				}),
			).rejects.toThrow(ValidationError);

			// Caller with public scope does not see restricted-executive observations
			const publicAssessment = await assessLearning({
				projectId: "p-scope-a",
				projectStore: service.store,
				question: "What public feedback exists?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "checkout-ux",
				actor: "evaluator",
				commandId: "cmd-eval-public-scope",
				callerAccessScope: "public",
			});
			expect(publicAssessment.status).toBe("unmeasured");
			expect(publicAssessment.citedObservationIds).not.toContain(recA.observationId);

			// Privacy-safe export redacts restricted observations
			const fullAssessment = await assessLearning({
				projectId: "p-scope-a",
				projectStore: service.store,
				question: "Internal review",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "checkout-ux",
				actor: "evaluator",
				commandId: "cmd-eval-internal",
			});
			const exported = exportPrivacySafeLearningSummary(fullAssessment, "public", service.store);
			expect(exported.exportScope).toBe("public");
			expect(exported.redactedObservationCount).toBe(1);
			expect(exported.rationale).toContain("redacted for scope 'public'");
		});

		it("rejects unsupported causal assertions and universal confidence percentages", async () => {
			const service = await openService();
			await setupProject(service, "p-causal");

			await expect(
				assessLearning({
					projectId: "p-causal",
					projectStore: service.store,
					question: "Does button color cause higher conversion?",
					evidenceWindow: "2026-08-25/2026-09-01",
					subject: "checkout-ux",
					actor: "evaluator",
					commandId: "cmd-causal-1",
					assertedCausalClaim: true,
				}),
			).rejects.toThrow(/causal/i);

			await expect(
				assessLearning({
					projectId: "p-causal",
					projectStore: service.store,
					question: "Does button color cause higher conversion?",
					evidenceWindow: "2026-08-25/2026-09-01",
					subject: "checkout-ux",
					actor: "evaluator",
					commandId: "cmd-causal-2",
					assertedConfidencePercentage: 95.5,
				}),
			).rejects.toThrow(/confidence/i);
		});
	});

	describe("connect learning to 08 proposals (follow-up proposals)", () => {
		it("offers stop/revise proposal when hypothesis is contradicted", async () => {
			const service = await openService();
			await setupProject(service, "p-proposal-stop");

			// Add a milestone to the project
			let proj = (await service.getProject("p-proposal-stop"))!;
			const prop = await service.proposeRevision({
				commandId: "cmd-prop-m1",
				expectedRevision: proj.aggregateRevision,
				actor: "architect",
				projectId: "p-proposal-stop",
				input: {
					basedOnRevision: proj.aggregateRevision,
					rationale: "initialize milestone 1",
					proposedDelta: {
						milestones: [
							{
								id: "m-mobile",
								title: "Mobile checkout overhaul",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								criteria: [
									{
										id: "crit-mobile-ux",
										statement: "Users complete mobile checkout in under 60s",
										version: 1,
										evidenceClass: "usability-observation",
										requiredAt: "completion",
									},
								],
								dependencies: [],
							},
						],
					},
				},
			});

			// Accept the proposal
			proj = (await service.getProject("p-proposal-stop"))!;
			await service.acceptRevision({
				commandId: "cmd-dec-m1",
				expectedRevision: proj.aggregateRevision,
				actor: "approver",
				projectId: "p-proposal-stop",
				proposalId: prop.result.id,
			});

			// Record contradicted observation
			const obs = await recordObservation({
				commandId: "cmd-rec-m-contra",
				actor: "tester",
				projectId: "p-proposal-stop",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					milestoneId: "m-mobile",
					criterionId: "crit-mobile-ux",
					result: "contradicted",
					limitations: ["severe drop-off at payment step"],
				}),
			});

			// Assess learning
			const assessment = await assessLearning({
				projectId: "p-proposal-stop",
				projectStore: service.store,
				question: "Did mobile checkout overhaul meet UX criteria?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "m-mobile",
				criterionId: "crit-mobile-ux",
				actor: "evaluator",
				commandId: "cmd-eval-stop",
			});

			expect(assessment.status).toBe("contradicted");
			expect(assessment.recommendation).toBe("revise");

			// Offer follow-up proposal
			const followUp = proposeFollowUpFromLearning({
				project: (await service.getProject("p-proposal-stop"))!,
				assessment,
				action: "revise",
				rationale: "Drop failed criterion and revise mobile milestone based on field observations",
			});

			expect(followUp.proposedDelta).toBeDefined();
			expect(followUp.rationale).toContain(obs.observationId);

			// Submitting followUp to service.proposeRevision succeeds cleanly
			proj = (await service.getProject("p-proposal-stop"))!;
			const followUpResult = await service.proposeRevision({
				commandId: "cmd-prop-followup",
				expectedRevision: proj.aggregateRevision,
				actor: "lead",
				projectId: "p-proposal-stop",
				input: followUp,
			});

			expect(followUpResult.result.id).toBeDefined();
			expect(followUpResult.result.rationale).toContain(obs.observationId);
		});

		it("offers stop proposal to remove milestone when hypothesis fails critically", async () => {
			const service = await openService();
			await setupProject(service, "p-proposal-remove");

			// Setup project milestone
			let proj = (await service.getProject("p-proposal-remove"))!;
			const prop = await service.proposeRevision({
				commandId: "cmd-prop-m-bad",
				expectedRevision: proj.aggregateRevision,
				actor: "architect",
				projectId: "p-proposal-remove",
				input: {
					basedOnRevision: proj.aggregateRevision,
					rationale: "add experimental milestone",
					proposedDelta: {
						milestones: [
							{
								id: "m-experimental",
								title: "Experimental payment method",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								criteria: [
									{
										id: "crit-crypto",
										statement: "Supports crypto payment",
										version: 1,
										evidenceClass: "usability-observation",
										requiredAt: "completion",
									},
								],
								dependencies: [],
							},
						],
					},
				},
			});

			proj = (await service.getProject("p-proposal-remove"))!;
			await service.acceptRevision({
				commandId: "cmd-dec-m-bad",
				expectedRevision: proj.aggregateRevision,
				actor: "approver",
				projectId: "p-proposal-remove",
				proposalId: prop.result.id,
			});

			const obs = await recordObservation({
				commandId: "cmd-rec-crypto-fail",
				actor: "tester",
				projectId: "p-proposal-remove",
				projectStore: service.store,
				observation: sampleUsabilityObservation({
					milestoneId: "m-experimental",
					criterionId: "crit-crypto",
					result: "contradicted",
					limitations: ["zero adoption, regulatory non-compliance"],
				}),
			});

			const assessment = await assessLearning({
				projectId: "p-proposal-remove",
				projectStore: service.store,
				question: "Should experimental crypto milestone continue?",
				evidenceWindow: "2026-08-25/2026-09-01",
				subject: "m-experimental",
				actor: "evaluator",
				commandId: "cmd-eval-stop-crit",
			});

			expect(assessment.recommendation).toBe("stop");

			const stopProposal = proposeFollowUpFromLearning({
				project: (await service.getProject("p-proposal-remove"))!,
				assessment,
				action: "stop",
				targetMilestoneId: "m-experimental",
			});

			expect(stopProposal.proposedDelta.removedMilestoneIds).toContain("m-experimental");
			expect(stopProposal.rationale).toContain(obs.observationId);

			proj = (await service.getProject("p-proposal-remove"))!;
			const stopPropResult = await service.proposeRevision({
				commandId: "cmd-prop-stop-m",
				expectedRevision: proj.aggregateRevision,
				actor: "lead",
				projectId: "p-proposal-remove",
				input: stopProposal,
			});
			expect(stopPropResult.result.proposedDelta.removedMilestoneIds).toContain("m-experimental");
		});
	});
});
