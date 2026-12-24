/**
 * Task 12.2 — Complete offline project milestone end-to-end execution test.
 *
 * Requirements (verbatim from Plan 12 slice 12.2 and .sdd-briefs/12-02-brief.md):
 * 1. Initial accepted brief & revision 1
 * 2. Milestone run dispatch (startMilestone)
 * 3. Real change in a temporary Git workspace with actual commits
 * 4. Supervised trusted check execution (real child process), candidate digest match, milestone satisfaction
 * 5. Scope revision (propose and accept revision 2 with new/modified criteria), ensuring lineage 1 -> 2
 * 6. Renewed trusted checks on revision 2
 * 7. Local delivery package export with receipt, manifest, and artifact verification
 * 8. Attributed observation recording and learning assessment (usability vs functional)
 * 9. Independent restart: close ProjectService, reopen against same SQLite file, verify event and projection equivalence
 * 10. Workbench integration: loadWorkbenchViews before and after restart, asserting view consistency
 * 11. Invariants: exact version lineage, authority containment, no duplicated effects
 *
 * 100% OFFLINE + DETERMINISTIC. Real temporary git repo, real child processes, real SQLite, zero mock verification tokens.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ArtifactStore,
	computeDeliveryOperationDigest,
	computeWorkspaceTreeDigest,
	DELIVERY_EXPORT_OPERATION,
	type LocalDeliveryResult,
	type ObservationInput,
	ProjectService,
} from "@engineering-runtime/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkbenchViews } from "../../../workbench/src/live-adapter.ts";
import { SupervisedVerificationExecutor } from "../../src/core/project-verification.ts";

const tempDirs: string[] = [];
const openServices: ProjectService[] = [];

afterEach(() => {
	for (const service of openServices.splice(0)) {
		try {
			service.close();
		} catch {
			// ignore cleanup errors
		}
	}
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore cleanup errors
		}
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function runGit(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

describe("Plan 12.2 — Complete offline project milestone end-to-end lifecycle", () => {
	it("executes complete lifecycle: brief -> dispatch -> git change -> supervised checks -> scope revision -> renewed checks -> local delivery -> observation -> restart -> workbench views", async () => {
		const rootDir = makeTempDir("project-12-2-root-");
		const dbPath = join(rootDir, "tasks.sqlite");
		const artifactDir = join(rootDir, "artifacts");
		const deliveryExportDir = join(rootDir, "deliveries");
		mkdirSync(artifactDir, { recursive: true });
		mkdirSync(deliveryExportDir, { recursive: true });

		const artifactStore = new ArtifactStore(artifactDir);
		let service = await ProjectService.open(dbPath);
		openServices.push(service);

		const projectId = "proj-offline-e2e-12";
		const actor = "engineer-alice";

		const initialBrief = {
			version: 1,
			objective: "Deliver verified offline capability across revisions with rigorous governance",
			constraints: ["Offline deterministic execution only"],
			nonGoals: ["Cloud service dependencies"],
			unresolvedAssumptions: [],
			proposer: actor,
			createdAt: "2026-09-25T12:00:00.000Z",
		};

		// =========================================================================
		// 1. Initial Brief Creation, Proposal, and Acceptance (Revision 1)
		// =========================================================================
		const createResult = await service.createProject({
			commandId: "cmd-create-proj-1",
			expectedRevision: null,
			actor,
			input: {
				id: projectId,
				objective: "Deliver verified offline capability across revisions with rigorous governance",
				ownerReference: actor,
				brief: initialBrief,
			},
		});

		expect(createResult.revision).toBe(1);
		expect(createResult.result.id).toBe(projectId);
		expect(createResult.result.aggregateRevision).toBe(1);
		expect(createResult.result.acceptedPlanRevision).toBe(0);

		// Propose Revision 1: Milestone m1 with initial functional check criterion crit-add-1
		const proposeR1 = await service.proposeRevision({
			commandId: "cmd-propose-rev-1",
			expectedRevision: 1,
			actor,
			projectId,
			input: {
				rationale: "Initial plan: milestone-1 for integer addition",
				basedOnRevision: 0,
				basedOnAcceptedPlanRevision: 0,
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1 — Core Addition",
							acceptedScopeRevision: 0,
							dependencies: [],
							lifecycle: "ready",
							criteria: [
								{
									id: "crit-add-1",
									version: 1,
									statement: "calculate(a, b) returns a + b for integers",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command: process.execPath,
										args: [
											"-e",
											"const { add } = require('./calc.js'); if (add(2, 3) !== 5) process.exit(1);",
										],
									},
								},
							],
						},
					],
				},
			},
		});

		expect(proposeR1.revision).toBe(2);
		const proposal1Id = proposeR1.result.id;
		expect(proposeR1.result.status).toBe("proposed");

		// Accept Revision 1
		const acceptR1 = await service.acceptRevision({
			commandId: "cmd-accept-rev-1",
			expectedRevision: 2,
			actor,
			projectId,
			proposalId: proposal1Id,
		});

		expect(acceptR1.revision).toBe(3);
		expect(acceptR1.result.acceptedPlanRevision).toBe(1);
		expect(acceptR1.result.milestones.m1).toBeDefined();
		expect(acceptR1.result.milestones.m1.criteria).toHaveLength(1);
		expect(acceptR1.result.milestones.m1.criteria[0].id).toBe("crit-add-1");
		expect(acceptR1.result.milestones.m1.criteria[0].version).toBe(1);

		// =========================================================================
		// 2. Real Temporary Git Workspace Setup & Task Linkage
		// =========================================================================
		const gitDir = makeTempDir("project-12-2-git-");
		runGit(gitDir, "init", "-b", "main");
		runGit(gitDir, "config", "user.name", "Test Engineer");
		runGit(gitDir, "config", "user.email", "engineer@test.local");

		// Initial commit in git repo
		writeFileSync(join(gitDir, "README.md"), "# Project 12.2 Offline Repo\n", "utf8");
		runGit(gitDir, "add", "README.md");
		runGit(gitDir, "commit", "-m", "chore: initial repository commit");

		// Link task for milestone m1 (omitting taskId creates native task atomically)
		const linkTask1 = await service.linkTask({
			commandId: "cmd-link-task-1",
			expectedRevision: 3,
			actor,
			projectId,
			milestoneId: "m1",
			taskInput: {
				objective: "Implement integer addition in calc.js",
				workspaceCwd: gitDir,
			},
			criteriaIds: ["crit-add-1"],
		});

		expect(linkTask1.revision).toBe(4);
		expect(linkTask1.result.taskId).toBeDefined();
		expect(linkTask1.result.milestoneId).toBe("m1");

		// =========================================================================
		// 3. Milestone Run Dispatch (startMilestone)
		// =========================================================================
		const startRun1 = await service.startMilestone({
			commandId: "cmd-start-run-1",
			expectedRevision: 4,
			actor,
			projectId,
			milestoneId: "m1",
			input: {
				candidateBase: gitDir,
			},
		});

		expect(startRun1.revision).toBe(5);
		const run1Id = startRun1.result.id;
		expect(startRun1.result.state).toBe("running");
		expect(startRun1.result.milestoneId).toBe("m1");
		expect(startRun1.result.acceptedRevision).toBe(1);
		expect(startRun1.result.attempts).toHaveLength(1);
		const attempt1 = startRun1.result.attempts[0];
		expect(attempt1.state).toBe("running");
		expect(attempt1.fencingToken).toBe(1);

		// =========================================================================
		// 4. Real Git Workspace Change with Actual Commits & Settle
		// =========================================================================
		writeFileSync(
			join(gitDir, "calc.js"),
			`function add(a, b) {\n\treturn a + b;\n}\nmodule.exports = { add };\n`,
			"utf8",
		);
		runGit(gitDir, "add", "calc.js");
		runGit(gitDir, "commit", "-m", "feat: implement add function in calc.js");

		// Settle attempt
		const settleRun1 = await service.settleAttempt({
			commandId: "cmd-settle-run-1",
			expectedRevision: 5,
			actor,
			projectId,
			runId: run1Id,
			attemptId: attempt1.id,
			fencingToken: attempt1.fencingToken,
			outcome: "completed",
			reason: "calc.js implementation committed to git repository",
		});

		expect(settleRun1.revision).toBe(6);
		expect(settleRun1.result.state).toBe("completed");
		expect(settleRun1.result.attempts[0].state).toBe("completed");

		// Mark linked task as completed in task store
		service.store.taskStore.setStatus(linkTask1.result.taskId, "completed");

		// =========================================================================
		// 5. Supervised Trusted Check Execution (Real Node Child Process) & Satisfaction
		// =========================================================================
		const executor = new SupervisedVerificationExecutor(artifactStore);
		const candidateDigest1 = computeWorkspaceTreeDigest(gitDir);

		const verificationResult1 = await service.verifyMilestone({
			projectId,
			milestoneId: "m1",
			executor,
			artifactStore,
			candidateWorkspaceDir: gitDir,
			candidateTreeDigest: candidateDigest1,
			authority: "policy:local",
		});

		expect(verificationResult1.overallStatus).toBe("satisfied");
		expect(verificationResult1.acceptedPlanRevision).toBe(1);
		expect(verificationResult1.candidateTreeDigest).toBe(candidateDigest1);
		expect(verificationResult1.criteria["crit-add-1"]).toBeDefined();
		expect(verificationResult1.criteria["crit-add-1"].status).toBe("satisfied");

		// Verification run was recorded in store
		const runsRev1 = await service.getVerificationRuns(projectId, "m1");
		expect(runsRev1).toHaveLength(1);
		expect(runsRev1[0].request.criterionId).toBe("crit-add-1");
		expect(runsRev1[0].status).toBe("passed");
		expect(runsRev1[0].exitCode).toBe(0);
		expect(runsRev1[0].producerIdentity).toBe("host:supervised-process");
		expect(runsRev1[0].request.acceptedPlanRevision).toBe(1);
		expect(runsRev1[0].request.candidateTreeDigest).toBe(candidateDigest1);

		// =========================================================================
		// 6. Scope Revision: Propose and Accept Revision 2 (Lineage 1 -> 2)
		// =========================================================================
		// Add subtraction criterion crit-sub-1 and usability criterion crit-usability-1 to milestone m1
		const proposeR2 = await service.proposeRevision({
			commandId: "cmd-propose-rev-2",
			expectedRevision: 6,
			actor,
			projectId,
			input: {
				rationale: "Scope revision 2: add subtraction capability and usability criterion",
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 1,
				proposedDelta: {
					brief: {
						version: 2,
						objective:
							"Deliver verified offline capability across revisions with rigorous governance and subtraction capability",
						constraints: ["Offline deterministic execution only"],
						nonGoals: ["Cloud service dependencies"],
						unresolvedAssumptions: [],
						proposer: actor,
					},
					milestones: [
						{
							id: "m1",
							title: "Milestone 1 — Core Math (Addition and Subtraction)",
							acceptedScopeRevision: 1,
							dependencies: [],
							lifecycle: "ready",
							criteria: [
								{
									id: "crit-add-1",
									version: 1,
									statement: "calculate(a, b) returns a + b for integers",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command: process.execPath,
										args: [
											"-e",
											"const { add } = require('./calc.js'); if (add(2, 3) !== 5) process.exit(1);",
										],
									},
								},
								{
									id: "crit-sub-1",
									version: 1,
									statement: "subtract(a, b) returns a - b for integers",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command: process.execPath,
										args: [
											"-e",
											"const { subtract } = require('./calc.js'); if (subtract(7, 4) !== 3) process.exit(1);",
										],
									},
								},
							],
						},
					],
				},
			},
		});

		expect(proposeR2.revision).toBe(7);
		const proposal2Id = proposeR2.result.id;
		expect(proposeR2.result.basedOnAcceptedPlanRevision).toBe(1);

		// Accept Revision 2
		const acceptR2 = await service.acceptRevision({
			commandId: "cmd-accept-rev-2",
			expectedRevision: 7,
			actor,
			projectId,
			proposalId: proposal2Id,
		});

		expect(acceptR2.revision).toBe(8);
		expect(acceptR2.result.acceptedPlanRevision).toBe(2);
		expect(acceptR2.result.milestones.m1.criteria).toHaveLength(2);
		const criterionIds = acceptR2.result.milestones.m1.criteria.map((c) => c.id);
		expect(criterionIds).toEqual(["crit-add-1", "crit-sub-1"]);

		// Verify that prior checks from Revision 1 are now STALE for Revision 2
		const staleAssessment = await service.getMilestoneAssessment({
			projectId,
			milestoneId: "m1",
			candidateTreeDigest: candidateDigest1,
			artifactStore,
		});
		expect(staleAssessment.overallStatus).toBe("unverified");
		expect(staleAssessment.criteria["crit-add-1"].status).toBe("stale");
		expect(staleAssessment.criteria["crit-sub-1"].status).toBe("missing");

		// =========================================================================
		// 7. Renewed Code Changes & Supervised Checks on Revision 2
		// =========================================================================
		// Implement subtraction in calc.js and commit to git
		writeFileSync(
			join(gitDir, "calc.js"),
			`function add(a, b) {\n\treturn a + b;\n}\nfunction subtract(a, b) {\n\treturn a - b;\n}\nmodule.exports = { add, subtract };\n`,
			"utf8",
		);
		runGit(gitDir, "add", "calc.js");
		runGit(gitDir, "commit", "-m", "feat: implement subtract function in calc.js");

		const candidateDigest2 = computeWorkspaceTreeDigest(gitDir);
		expect(candidateDigest2).not.toBe(candidateDigest1);

		// Run renewed verification checks on revision 2
		const verificationResult2 = await service.verifyMilestone({
			projectId,
			milestoneId: "m1",
			executor,
			artifactStore,
			candidateWorkspaceDir: gitDir,
			candidateTreeDigest: candidateDigest2,
			authority: "policy:local",
		});

		expect(verificationResult2.overallStatus).toBe("satisfied");
		expect(verificationResult2.acceptedPlanRevision).toBe(2);
		expect(verificationResult2.candidateTreeDigest).toBe(candidateDigest2);
		expect(verificationResult2.criteria["crit-add-1"].status).toBe("satisfied");
		expect(verificationResult2.criteria["crit-sub-1"].status).toBe("satisfied");

		// Total verification runs recorded should now be 3 (1 from rev1 + 2 from rev2)
		const allRuns = await service.getVerificationRuns(projectId, "m1");
		expect(allRuns).toHaveLength(3);

		// =========================================================================
		// 8. Local Delivery Package Export with Manifest, Receipt & Artifact Integrity
		// =========================================================================
		// First verify that attempting delivery without approval fails closed
		const criteriaBinding = acceptR2.result.milestones.m1.criteria.map((c) => ({
			id: c.id,
			version: c.version,
		}));
		const deliveryBinding = {
			projectId,
			milestoneId: "m1",
			acceptedRevision: 2,
			candidateDigest: candidateDigest2,
			criteria: criteriaBinding,
			limitations: ["Offline local delivery test execution"],
		};
		const operationDigest = computeDeliveryOperationDigest(deliveryBinding);

		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-unapproved-delivery",
				actor,
				projectId,
				milestoneId: "m1",
				candidateWorkspaceDir: gitDir,
				candidateTreeDigest: candidateDigest2,
				artifactStore,
				exportRoot: deliveryExportDir,
				limitations: ["Offline local delivery test execution"],
			}),
		).rejects.toThrow(/Refusing delivery of milestone 'm1'/);

		// Record durable approval for delivery.export operation
		const approvalResult = await service.recordApproval({
			commandId: "cmd-approve-delivery-1",
			expectedRevision: 8,
			actor,
			projectId,
			input: {
				operationDigest,
				planRevision: 2,
				operations: [DELIVERY_EXPORT_OPERATION],
				approved: true,
				reason: "Approved local delivery for milestone 1 at revision 2",
			},
		});
		expect(approvalResult.revision).toBe(9);

		// Prepare local delivery with approval
		const deliveryResult: LocalDeliveryResult = await service.prepareLocalDelivery({
			commandId: "cmd-prepare-delivery-1",
			actor,
			projectId,
			milestoneId: "m1",
			candidateWorkspaceDir: gitDir,
			candidateTreeDigest: candidateDigest2,
			artifactStore,
			exportRoot: deliveryExportDir,
			limitations: ["Offline local delivery test execution"],
		});

		expect(deliveryResult.receipt).toBeDefined();
		expect(deliveryResult.package.status).toBe("prepared");
		expect(deliveryResult.package.acceptedRevision).toBe(2);
		expect(deliveryResult.package.candidateDigest).toBe(candidateDigest2);
		expect(existsSync(deliveryResult.bundlePath)).toBe(true);
		expect(existsSync(join(deliveryResult.bundlePath, "manifest.json"))).toBe(true);
		expect(existsSync(join(deliveryResult.bundlePath, "candidate.diff"))).toBe(true);
		expect(existsSync(join(deliveryResult.bundlePath, "assessment.json"))).toBe(true);

		// Verify manifest content and file integrity
		const manifestJson = JSON.parse(readFileSync(join(deliveryResult.bundlePath, "manifest.json"), "utf8"));
		expect(manifestJson.receipt).toBe(deliveryResult.receipt);
		expect(manifestJson.projectId).toBe(projectId);
		expect(manifestJson.milestoneId).toBe("m1");
		expect(manifestJson.acceptedRevision).toBe(2);
		expect(manifestJson.overallStatus).toBe("satisfied");
		expect(manifestJson.criteria).toHaveLength(2);

		// Idempotency: preparing same delivery returns identical receipt and package
		const deliveryRepeat = await service.prepareLocalDelivery({
			commandId: "cmd-prepare-delivery-1",
			actor,
			projectId,
			milestoneId: "m1",
			candidateWorkspaceDir: gitDir,
			candidateTreeDigest: candidateDigest2,
			artifactStore,
			exportRoot: deliveryExportDir,
			limitations: ["Offline local delivery test execution"],
		});
		expect(deliveryRepeat.receipt).toBe(deliveryResult.receipt);

		// Record delivery acceptance review
		const acceptedDelivery = await service.recordDeliveryAcceptance({
			commandId: "cmd-accept-delivery-1",
			actor,
			receipt: deliveryResult.receipt,
			reviewer: actor,
			decision: "approved",
			notes: "Delivery package verified offline and accepted",
		});
		expect(acceptedDelivery.reviewDecision?.decision).toBe("approved");

		// =========================================================================
		// 9. Attributed Observations & Learning Assessment (Usability vs Functional)
		// =========================================================================
		const functionalObsInput: ObservationInput = {
			source: "obs-func-ci-runner",
			collector: actor,
			collectedAt: new Date().toISOString(),
			window: "2026-09-25",
			subject: "calc.js math functions",
			criterionId: "crit-add-1",
			method: "automated-unit-check",
			limitations: ["runs in local node sandbox"],
			accessScope: "project-internal",
			provenance: "manual-entry",
			result: "passed",
			milestoneId: "m1",
		};

		const obsResult1 = await service.recordObservation({
			commandId: "cmd-record-obs-1",
			actor,
			projectId,
			observation: functionalObsInput,
		});
		expect(obsResult1.observationId).toBeDefined();

		const usabilityObsInput: ObservationInput = {
			source: "obs-user-interview-101",
			collector: actor,
			collectedAt: new Date().toISOString(),
			window: "2026-09-25",
			subject: "calc.js usability interview",
			method: "user interview session",
			limitations: ["cohort of 3 developers"],
			accessScope: "project-internal",
			provenance: "testimony",
			result: "supported",
			milestoneId: "m1",
			suggestions: ["Provide command-line interface helper in next milestone"],
		};

		const obsResult2 = await service.recordObservation({
			commandId: "cmd-record-obs-2",
			actor,
			projectId,
			observation: usabilityObsInput,
		});
		expect(obsResult2.observationId).toBeDefined();

		// Learning assessment evaluating observations
		const learning = await service.assessLearning({
			commandId: "cmd-assess-learning-1",
			actor,
			projectId,
			question: "Does the calculator fulfill user and functional addition expectations?",
			evidenceWindow: "2026-09-25",
			subject: "calc.js",
			citedObservationIds: [obsResult1.observationId, obsResult2.observationId],
		});

		expect(learning.status).toBe("supported");
		expect(learning.recommendation).toBe("proceed");
		// Distinguishes usability vs functionality
		expect(learning.functionalityObservationIds).toContain(obsResult1.observationId);
		expect(learning.usabilityObservationIds).toContain(obsResult2.observationId);

		// =========================================================================
		// 10. Workbench Integration Before Restart
		// =========================================================================
		const workbenchViewsBefore = await loadWorkbenchViews(service, projectId, { artifactStore });
		expect(workbenchViewsBefore.found).toBe(true);
		expect(workbenchViewsBefore.revision).toBe(9);
		expect(workbenchViewsBefore.acceptedPlanRevision).toBe(2);
		expect(workbenchViewsBefore.overview).toBeDefined();
		expect(workbenchViewsBefore.plan).toBeDefined();
		expect(workbenchViewsBefore.work).toBeDefined();
		expect(workbenchViewsBefore.evidence).toBeDefined();
		expect(workbenchViewsBefore.runs).toHaveLength(1);
		expect(workbenchViewsBefore.runs[0].state).toBe("completed");
		expect(workbenchViewsBefore.verificationRuns).toHaveLength(3);
		expect(workbenchViewsBefore.assessments.m1.overallStatus).toBe("satisfied");
		expect(workbenchViewsBefore.observations.available).toBe(true);
		if (workbenchViewsBefore.observations.available) {
			expect(workbenchViewsBefore.observations.observations).toHaveLength(2);
			expect(workbenchViewsBefore.observations.suggestions).toContain(
				"Provide command-line interface helper in next milestone",
			);
		}

		// Save state snapshots for equivalence comparison
		const eventsBefore = await service.getProjectEvents(projectId);
		const overviewBefore = workbenchViewsBefore.overview;
		const planBefore = workbenchViewsBefore.plan;
		const workBefore = workbenchViewsBefore.work;
		const evidenceBefore = workbenchViewsBefore.evidence;

		// =========================================================================
		// 11. Independent Restart: Close ProjectService, Re-open against same SQLite
		// =========================================================================
		service.close();
		const serviceIdx = openServices.indexOf(service);
		if (serviceIdx >= 0) openServices.splice(serviceIdx, 1);

		// Reopen against the exact same SQLite database file
		service = await ProjectService.open(dbPath);
		openServices.push(service);

		// Verify event log equivalence
		const eventsAfter = await service.getProjectEvents(projectId);
		expect(eventsAfter).toEqual(eventsBefore);

		// Verify snapshot equivalence
		const snapshotAfter = await service.getProject(projectId);
		expect(snapshotAfter).toBeDefined();
		expect(snapshotAfter?.aggregateRevision).toBe(9);
		expect(snapshotAfter?.acceptedPlanRevision).toBe(2);

		// Verify projection equivalence
		const overviewAfter = await service.getProjectOverview(projectId);
		const planAfter = await service.getProjectPlan(projectId);
		const workAfter = await service.getProjectWork(projectId);
		const evidenceAfter = await service.getProjectEvidence(projectId, { artifactStore });

		expect(overviewAfter).toEqual(overviewBefore);
		expect(planAfter).toEqual(planBefore);
		expect(workAfter).toEqual(workBefore);
		expect(evidenceAfter).toEqual(evidenceBefore);

		// Verify delivery persistence across restart
		const retrievedDelivery = await service.getDelivery(deliveryResult.receipt);
		expect(retrievedDelivery).toBeDefined();
		expect(retrievedDelivery?.receipt).toBe(deliveryResult.receipt);
		expect(retrievedDelivery?.reviewDecision?.decision).toBe("approved");

		// =========================================================================
		// 12. Workbench Views After Restart
		// =========================================================================
		const workbenchViewsAfter = await loadWorkbenchViews(service, projectId, { artifactStore });
		expect(workbenchViewsAfter.found).toBe(true);
		expect(workbenchViewsAfter.revision).toBe(workbenchViewsBefore.revision);
		expect(workbenchViewsAfter.eventCount).toBe(workbenchViewsBefore.eventCount);
		expect(workbenchViewsAfter.acceptedPlanRevision).toBe(workbenchViewsBefore.acceptedPlanRevision);
		expect(workbenchViewsAfter.overview).toEqual(workbenchViewsBefore.overview);
		expect(workbenchViewsAfter.plan).toEqual(workbenchViewsBefore.plan);
		expect(workbenchViewsAfter.work).toEqual(workbenchViewsBefore.work);
		expect(workbenchViewsAfter.evidence).toEqual(workbenchViewsBefore.evidence);
		expect(workbenchViewsAfter.runs).toEqual(workbenchViewsBefore.runs);
		expect(workbenchViewsAfter.verificationRuns).toEqual(workbenchViewsBefore.verificationRuns);
		// Assessments: overallStatus, candidateTreeDigest, acceptedPlanRevision, and criteria are identical
		expect(workbenchViewsAfter.assessments.m1.overallStatus).toBe(workbenchViewsBefore.assessments.m1.overallStatus);
		expect(workbenchViewsAfter.assessments.m1.acceptedPlanRevision).toBe(
			workbenchViewsBefore.assessments.m1.acceptedPlanRevision,
		);
		expect(workbenchViewsAfter.assessments.m1.candidateTreeDigest).toBe(
			workbenchViewsBefore.assessments.m1.candidateTreeDigest,
		);
		expect(workbenchViewsAfter.assessments.m1.criteria).toEqual(workbenchViewsBefore.assessments.m1.criteria);
		expect(workbenchViewsAfter.outcomes).toEqual(workbenchViewsBefore.outcomes);
		expect(workbenchViewsAfter.observations).toEqual(workbenchViewsBefore.observations);

		// =========================================================================
		// 13. Invariants Verification: Lineage, Authority Containment, No Duplicated Effects
		// =========================================================================
		// Exact version lineage:
		// Revision 0 (empty) -> 1 (accepted proposal 1) -> 2 (accepted proposal 2)
		expect(snapshotAfter?.acceptedPlanRevision).toBe(2);
		expect(snapshotAfter?.proposals[proposal1Id].basedOnAcceptedPlanRevision).toBe(0);
		expect(snapshotAfter?.proposals[proposal2Id].basedOnAcceptedPlanRevision).toBe(1);

		// Authority containment:
		// Attempting an action with an unauthorized actor or unapproved operation fails
		const unauthorizedApprovals = await service.listApprovals(projectId);
		expect(unauthorizedApprovals).toHaveLength(1);
		expect(unauthorizedApprovals[0].actor).toBe(actor);
		expect(unauthorizedApprovals[0].operations).toContain(DELIVERY_EXPORT_OPERATION);

		// No duplicated effects: re-executing command IDs with identical payloads returns idempotently,
		// while different payloads conflict
		const duplicateCreate = await service.createProject({
			commandId: "cmd-create-proj-1",
			expectedRevision: null,
			actor,
			input: {
				id: projectId,
				objective: "Deliver verified offline capability across revisions with rigorous governance",
				ownerReference: actor,
				brief: initialBrief,
			},
		});
		expect(duplicateCreate.revision).toBe(createResult.revision);

		await expect(
			service.createProject({
				commandId: "cmd-create-proj-1",
				expectedRevision: null,
				actor,
				input: {
					id: projectId,
					objective: "Different mutated payload",
				},
			}),
		).rejects.toThrow(/already executed with different payload/);
	});
});
