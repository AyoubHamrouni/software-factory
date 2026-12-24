import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import type { ProjectApprovalEvaluation } from "../src/project/approvals.ts";
import {
	classifyRunOutcome,
	OUTCOME_RECOVERY_ACTIONS,
	outcomeCauseForBudgetRefusal,
	type ProjectOutcomeCause,
	pinVerificationRunsToRevision,
	type RecoveryAction,
	type RunOutcome,
} from "../src/project/index.ts";
import { CandidateIntegrationService } from "../src/project/integration.ts";
import type { ProjectRunView, RunAttemptView } from "../src/project/runs.ts";
import { ProjectService } from "../src/project/service.ts";
import type { Criterion } from "../src/project/types.ts";
import type { MilestoneAssessment, VerificationRequest, VerificationRun } from "../src/verification/types.ts";

function criterion(id: string): Criterion {
	return {
		id,
		version: 1,
		statement: `criterion ${id}`,
		evidenceClass: "functional-check",
		requiredAt: "completion",
	};
}

function attempt(taskId: string, grant: unknown): RunAttemptView {
	return {
		id: `attempt-${taskId}`,
		taskId,
		attemptNumber: 1,
		retryCount: 0,
		state: "running",
		workspacePath: `candidate:runs/run-1/${taskId}/attempt-1`,
		fencingToken: 1,
		grant,
		createdAt: "2026-09-23T00:00:00.000Z",
		updatedAt: "2026-09-23T00:00:00.000Z",
	};
}

function liveGrant(taskId: string): unknown {
	return { taskId, capabilities: ["filesystem.read"], issuedBy: "external-authority" };
}

function baseRun(overrides: Partial<ProjectRunView> = {}): ProjectRunView {
	return {
		id: "run-1",
		projectId: "proj-1",
		milestoneId: "m-1",
		state: "failed",
		acceptedRevision: 1,
		candidateBase: null,
		leaseOwner: "owner",
		fencingToken: 1,
		attemptIds: ["attempt-t-1"],
		reservationIds: [],
		pendingEffects: [],
		verificationRefs: [],
		suspendedTasks: [],
		attempts: [attempt("t-1", liveGrant("t-1"))],
		createdAt: "2026-09-23T00:00:00.000Z",
		updatedAt: "2026-09-23T00:00:00.000Z",
		...overrides,
	};
}

function satisfiedAssessment(criteriaIds: string[], revision = 1): MilestoneAssessment {
	return {
		projectId: "proj-1",
		milestoneId: "m-1",
		acceptedPlanRevision: revision,
		candidateTreeDigest: "digest-1",
		overallStatus: "satisfied",
		criteria: Object.fromEntries(
			criteriaIds.map((id) => [
				id,
				{ criterionId: id, version: 1, status: "satisfied", reason: "Verified by trusted check." },
			]),
		),
		assessedAt: "2026-09-23T00:00:00.000Z",
	};
}

function failedAssessment(criteriaIds: string[], revision = 1): MilestoneAssessment {
	return {
		projectId: "proj-1",
		milestoneId: "m-1",
		acceptedPlanRevision: revision,
		candidateTreeDigest: "digest-1",
		overallStatus: "failed",
		criteria: Object.fromEntries(
			criteriaIds.map((id) => [
				id,
				{ criterionId: id, version: 1, status: "failed", reason: "Latest verification run failed." },
			]),
		),
		assessedAt: "2026-09-23T00:00:00.000Z",
	};
}

function deniedEvaluation(): ProjectApprovalEvaluation {
	return {
		approved: false,
		outcome: "denied",
		reason: "Operation 'filesystem.write' was denied by owner",
	};
}

function expiredEvaluation(): ProjectApprovalEvaluation {
	return {
		approved: false,
		outcome: "needs-approval",
		reason: "Approval 'appr-1' expired at 2026-01-01T00:00:00.000Z and requires re-approval",
	};
}

describe("outcome cause taxonomy", () => {
	it("covers exactly the six distinct causes, each with permitted recovery actions", () => {
		const causes = Object.keys(OUTCOME_RECOVERY_ACTIONS).sort();
		expect(causes).toEqual(
			[
				"budget-pause",
				"denied-authority",
				"expired-approval",
				"failed-check",
				"missing-credential",
				"uncertain-effect",
			].sort(),
		);
		for (const cause of causes as ProjectOutcomeCause[]) {
			expect(OUTCOME_RECOVERY_ACTIONS[cause].length).toBeGreaterThan(0);
		}
	});

	it("surfaces denied authority distinctly with a re-approval recovery action", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun(),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: failedAssessment(["c-1"]),
			approval: deniedEvaluation(),
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("denied-authority");
		expect(outcome.permittedActions).toContain("record-approval");
		expect(outcome.detail).toContain("denied");
	});

	it("surfaces expired approval distinctly from denied authority", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun(),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: failedAssessment(["c-1"]),
			approval: expiredEvaluation(),
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("expired-approval");
		expect(outcome.cause).not.toBe("denied-authority");
		expect(outcome.permittedActions).toContain("re-approve");
	});

	it("surfaces budget pause distinctly with budget recovery actions", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ state: "paused" }),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: failedAssessment(["c-1"]),
			approval: null,
			budgetRefusal: { code: "exceeds-available" },
			missingCredential: false,
		});
		expect(outcome.cause).toBe("budget-pause");
		expect(outcome.permittedActions).toContain("allocate-budget");
		expect(outcome.permittedActions).toContain("reconcile-budget");
	});

	it("surfaces missing credential distinctly with a grant recovery action", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ attempts: [attempt("t-1", null)] }),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: null,
			approval: null,
			budgetRefusal: null,
			missingCredential: true,
		});
		expect(outcome.cause).toBe("missing-credential");
		expect(outcome.permittedActions).toContain("resolve-grant");
	});

	it("surfaces failed checks distinctly with retry and reviewed-revision actions", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun(),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: failedAssessment(["c-1"]),
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("failed-check");
		expect(outcome.permittedActions).toContain("retry-attempt");
		expect(outcome.permittedActions).toContain("propose-revision");
	});

	it("surfaces uncertain effects distinctly, never as a pass", () => {
		const inconclusive: MilestoneAssessment = {
			...failedAssessment(["c-1"]),
			overallStatus: "inconclusive",
			criteria: {
				"c-1": { criterionId: "c-1", version: 1, status: "inconclusive", reason: "Verification run timed out." },
			},
		};
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun(),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: inconclusive,
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("uncertain-effect");
		expect(outcome.permittedActions).toContain("re-verify");
	});

	it("reports the first blocking cause in precedence order instead of lumping", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ attempts: [attempt("t-1", null)] }),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: failedAssessment(["c-1"]),
			approval: deniedEvaluation(),
			budgetRefusal: { code: "exceeds-available" },
			missingCredential: true,
		});
		expect(outcome.cause).toBe("denied-authority");
	});

	it("reports no cause for completed and cancelled runs, with preservation detail", () => {
		for (const state of ["completed", "cancelled"] as const) {
			const outcome: RunOutcome = classifyRunOutcome({
				run: baseRun({ state, attempts: [attempt("t-1", null)] }),
				currentRevision: 1,
				criteria: [criterion("c-1")],
				assessment: failedAssessment(["c-1"]),
				approval: deniedEvaluation(),
				budgetRefusal: { code: "exceeds-available" },
				missingCredential: true,
			});
			expect(outcome.cause).toBeNull();
			expect(outcome.permittedActions).toEqual([]);
			expect(outcome.detail).toMatch(/preserv/i);
		}
	});

	it("reports no cause for a run with no blocking signal", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ state: "running" }),
			currentRevision: 1,
			criteria: [criterion("c-1")],
			assessment: satisfiedAssessment(["c-1"]),
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBeNull();
	});

	it("refuses a stale revision pin as uncertain, with reconcile guidance", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ state: "needs-reconciliation", acceptedRevision: 1 }),
			currentRevision: 2,
			criteria: [criterion("c-1")],
			assessment: satisfiedAssessment(["c-1"], 1),
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("uncertain-effect");
		expect(outcome.permittedActions).toContain("reconcile-run");
		expect(outcome.detail).toMatch(/revision/i);
	});

	it("refuses a scope-reduced assessment without a reviewed revision (no auto-weakening)", () => {
		// The presented assessment covers only criterion A (all satisfied) while
		// the current accepted scope still requires A and B: the pass is refused.
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun(),
			currentRevision: 1,
			criteria: [criterion("c-a"), criterion("c-b")],
			assessment: satisfiedAssessment(["c-a"]),
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("uncertain-effect");
		expect(outcome.cause).not.toBeNull();
	});

	it("refuses an assessment bound to a stale revision", () => {
		const outcome: RunOutcome = classifyRunOutcome({
			run: baseRun({ acceptedRevision: 2 }),
			currentRevision: 2,
			criteria: [criterion("c-1")],
			assessment: satisfiedAssessment(["c-1"], 1),
			approval: null,
			budgetRefusal: null,
			missingCredential: false,
		});
		expect(outcome.cause).toBe("uncertain-effect");
	});
});

describe("outcomeCauseForBudgetRefusal", () => {
	it("maps every refusal code to budget-pause with budget recovery actions", () => {
		const actionsByCode: Record<string, RecoveryAction[]> = {};
		for (const code of ["no-allocation", "unknown-upper-bound", "exceeds-available"] as const) {
			const mapped = outcomeCauseForBudgetRefusal(code);
			expect(mapped.cause).toBe("budget-pause");
			expect(mapped.permittedActions).toContain("allocate-budget");
			actionsByCode[code] = mapped.permittedActions;
		}
		expect(actionsByCode["no-allocation"]).toContain("allocate-budget");
	});
});

describe("pinVerificationRunsToRevision", () => {
	function verificationRow(runId: string, revision: number, startedAt: string): VerificationRun {
		return {
			runId,
			request: {
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "t-1",
				attempt: 1,
				acceptedPlanRevision: revision,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "digest-1",
				verifierDigest: "verifier-1",
				command: "check",
				args: [],
				workingDirectory: "/tmp/candidate",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			producerIdentity: "host:supervised-process",
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: "digest-1",
			candidateDigestAfter: "digest-1",
			startedAt,
			completedAt: startedAt,
		};
	}

	it("keeps only rows pinned to the requested revision", () => {
		const rows = [
			verificationRow("r-old", 0, "2026-09-23T00:00:00.000Z"),
			verificationRow("r-new", 1, "2026-09-23T00:01:00.000Z"),
		];
		const pinned = pinVerificationRunsToRevision(rows, 1);
		expect(pinned.map((row) => row.runId)).toEqual(["r-new"]);
	});

	it("drops a late row recorded against a superseded revision", () => {
		const rows = [
			verificationRow("r-current", 1, "2026-09-23T00:00:00.000Z"),
			verificationRow("r-late-stale", 0, "2026-09-23T00:05:00.000Z"),
		];
		const pinned = pinVerificationRunsToRevision(rows, 1);
		expect(pinned.map((row) => row.runId)).toEqual(["r-current"]);
	});
});

const serviceTempDirs: string[] = [];
const openServices: ProjectService[] = [];

afterEach(() => {
	for (const service of openServices.splice(0)) {
		service.close();
	}
	for (const directory of serviceTempDirs.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function makeServiceRoot(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-outcomes-test-"));
	serviceTempDirs.push(directory);
	return directory;
}

async function openService(): Promise<{ service: ProjectService; root: string }> {
	const root = makeServiceRoot();
	const service = await ProjectService.open(join(root, "runtime.sqlite"));
	openServices.push(service);
	return { service, root };
}

async function currentRevision(service: ProjectService, projectId: string): Promise<number> {
	const project = await service.getProject(projectId);
	if (!project) throw new Error(`fixture project '${projectId}' missing`);
	return project.aggregateRevision;
}

interface CriterionFixture {
	id: string;
}

async function setupProject(
	service: ProjectService,
	projectId: string,
	milestones: { id: string; criteria: CriterionFixture[] }[],
): Promise<void> {
	await service.createProject({
		commandId: `cmd-create-${projectId}`,
		expectedRevision: null,
		actor: "owner",
		input: { id: projectId, objective: `Objective for ${projectId}` },
	});
	await service.proposeRevision({
		commandId: `cmd-propose-${projectId}`,
		expectedRevision: 1,
		actor: "owner",
		projectId,
		input: {
			id: `prop-${projectId}`,
			basedOnRevision: 1,
			basedOnAcceptedPlanRevision: 0,
			rationale: "initial scope",
			proposedDelta: {
				milestones: milestones.map((milestone) => ({
					id: milestone.id,
					title: `Milestone ${milestone.id}`,
					acceptedScopeRevision: 0,
					lifecycle: "draft" as const,
					dependencies: [],
					criteria: milestone.criteria.map((criterion) => ({
						id: criterion.id,
						version: 1,
						statement: `criterion ${criterion.id}`,
						evidenceClass: "functional-check" as const,
						requiredAt: "completion" as const,
					})),
				})),
			},
		},
	});
	await service.acceptRevision({
		commandId: `cmd-accept-${projectId}`,
		expectedRevision: 2,
		actor: "owner",
		projectId,
		proposalId: `prop-${projectId}`,
	});
}

async function linkMilestoneTask(
	service: ProjectService,
	projectId: string,
	tag: string,
	milestoneId: string,
): Promise<string> {
	const rev = await currentRevision(service, projectId);
	const linked = await service.linkTask({
		commandId: `cmd-link-${tag}`,
		expectedRevision: rev,
		actor: "owner",
		projectId,
		milestoneId,
		taskInput: { objective: `task ${tag}`, workspaceCwd: "/workspace" },
		declaredDependencies: [],
	});
	return linked.result.taskId;
}

function recordLiveGrant(service: ProjectService, taskId: string): void {
	service.store.taskStore.recordGrant(taskId, {
		taskId,
		capabilities: new Set(["filesystem.read", "process.execute"]),
		issuedBy: "external-authority",
	});
}

async function startRun(
	service: ProjectService,
	tag: string,
	projectId: string,
	milestoneId: string,
	input: {
		candidateBase?: string;
		reservationIds?: string[];
		pendingEffects?: Array<{ operation: string; operationDigest: string }>;
	} = {},
): Promise<ProjectRunView> {
	const rev = await currentRevision(service, projectId);
	const started = await service.startMilestone({
		commandId: `cmd-run-${tag}`,
		expectedRevision: rev,
		actor: "owner",
		projectId,
		milestoneId,
		input,
	});
	return started.result;
}

function verificationRow(input: {
	runId: string;
	projectId: string;
	milestoneId: string;
	criterionId: string;
	revision: number;
	digest: string;
	status: VerificationRun["status"];
	startedAt: string;
}): VerificationRun {
	return {
		runId: input.runId,
		request: {
			projectId: input.projectId,
			milestoneId: input.milestoneId,
			taskId: "t-1",
			attempt: 1,
			acceptedPlanRevision: input.revision,
			criterionId: input.criterionId,
			criterionVersion: 1,
			candidateTreeDigest: input.digest,
			verifierDigest: "verifier-1",
			command: "check",
			args: [],
			workingDirectory: "/tmp/candidate",
			environmentDescriptor: {},
			timeoutMs: 1000,
			authority: "policy:local",
		},
		producerIdentity: "host:supervised-process",
		status: input.status,
		exitCode: input.status === "passed" ? 0 : 1,
		signal: null,
		stdoutArtifactHash: null,
		stderrArtifactHash: null,
		candidateDigestBefore: input.digest,
		candidateDigestAfter: input.digest,
		startedAt: input.startedAt,
		completedAt: input.startedAt,
	};
}

describe("getRunOutcome over durable state", () => {
	it("surfaces failed-check end to end from a bound failed verification run", async () => {
		const { service } = await openService();
		await setupProject(service, "po-fail", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		const failTask = await linkMilestoneTask(service, "po-fail", "fail-a", "m-1");
		recordLiveGrant(service, failTask);
		const run = await startRun(service, "fail-1", "po-fail", "m-1");
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-fail-1",
				projectId: "po-fail",
				milestoneId: "m-1",
				criterionId: "c-1",
				revision: 1,
				digest: "digest-d",
				status: "failed",
				startedAt: "2026-09-23T00:00:00.000Z",
			}),
		);

		const outcome = await service.getRunOutcome("po-fail", run.id, { candidateTreeDigest: "digest-d" });
		expect(outcome.cause).toBe("failed-check");
		expect(outcome.permittedActions).toContain("retry-attempt");
		expect(outcome.permittedActions).toContain("propose-revision");
	});

	it("surfaces uncertain-effect when no verification evidence is bound", async () => {
		const { service } = await openService();
		await setupProject(service, "po-empty", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		const emptyTask = await linkMilestoneTask(service, "po-empty", "empty-a", "m-1");
		recordLiveGrant(service, emptyTask);
		const run = await startRun(service, "empty-1", "po-empty", "m-1");

		const outcome = await service.getRunOutcome("po-empty", run.id, { candidateTreeDigest: "digest-d" });
		expect(outcome.cause).toBe("uncertain-effect");
		expect(outcome.permittedActions).toContain("re-verify");
	});

	it("refuses late verification rows pinned to a superseded revision (stale pinning regression)", async () => {
		const { service } = await openService();
		await setupProject(service, "po-stale", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-pass-old",
				projectId: "po-stale",
				milestoneId: "m-1",
				criterionId: "c-1",
				revision: 1,
				digest: "digest-d",
				status: "passed",
				startedAt: "2026-09-23T00:00:00.000Z",
			}),
		);

		// Advance the accepted plan revision with a brief-only change (no scope touch).
		let rev = await currentRevision(service, "po-stale");
		await service.proposeRevision({
			commandId: "cmd-propose-brief",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-stale",
			input: {
				id: "prop-brief",
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: 1,
				rationale: "brief touch-up",
				proposedDelta: { brief: { objective: "touched-up objective" } },
			},
		});
		rev = await currentRevision(service, "po-stale");
		const project = await service.getProject("po-stale");
		const proposalId = Object.keys(project?.proposals ?? {}).find((id) => id === "prop-brief") as string;
		await service.acceptRevision({
			commandId: "cmd-accept-brief",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-stale",
			proposalId,
		});

		// A late worker result arrives pinned to the superseded revision.
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-late-stale",
				projectId: "po-stale",
				milestoneId: "m-1",
				criterionId: "c-1",
				revision: 1,
				digest: "digest-d",
				status: "passed",
				startedAt: "2026-09-23T00:05:00.000Z",
			}),
		);

		const assessment = await service.getMilestoneAssessment({
			projectId: "po-stale",
			milestoneId: "m-1",
			candidateTreeDigest: "digest-d",
		});
		expect(assessment.overallStatus).not.toBe("satisfied");

		const staleTask = await linkMilestoneTask(service, "po-stale", "stale-a", "m-1");
		recordLiveGrant(service, staleTask);
		const run = await startRun(service, "stale-1", "po-stale", "m-1");
		const outcome = await service.getRunOutcome("po-stale", run.id, { candidateTreeDigest: "digest-d" });
		expect(outcome.cause).toBe("uncertain-effect");
		expect(outcome.cause).not.toBeNull();
	});

	it("passes reduced scope only through a reviewed revision, never automatically", async () => {
		const { service } = await openService();
		await setupProject(service, "po-scope", [{ id: "m-1", criteria: [{ id: "c-good" }, { id: "c-bad" }] }]);
		const scopeTask = await linkMilestoneTask(service, "po-scope", "scope-a", "m-1");
		recordLiveGrant(service, scopeTask);
		const run1 = await startRun(service, "scope-1", "po-scope", "m-1");
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-good-1",
				projectId: "po-scope",
				milestoneId: "m-1",
				criterionId: "c-good",
				revision: 1,
				digest: "digest-d",
				status: "passed",
				startedAt: "2026-09-23T00:00:00.000Z",
			}),
		);
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-bad-1",
				projectId: "po-scope",
				milestoneId: "m-1",
				criterionId: "c-bad",
				revision: 1,
				digest: "digest-d",
				status: "failed",
				startedAt: "2026-09-23T00:01:00.000Z",
			}),
		);

		const before = await service.getRunOutcome("po-scope", run1.id, { candidateTreeDigest: "digest-d" });
		expect(before.cause).toBe("failed-check");

		// Reviewed scope reduction via 08: drop the failed criterion.
		let rev = await currentRevision(service, "po-scope");
		await service.proposeRevision({
			commandId: "cmd-propose-drop",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-scope",
			input: {
				id: "prop-drop",
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: 1,
				rationale: "drop unachievable criterion",
				proposedDelta: { removedCriterionIds: ["c-bad"] },
			},
		});
		rev = await currentRevision(service, "po-scope");
		await service.acceptRevision({
			commandId: "cmd-accept-drop",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-scope",
			proposalId: "prop-drop",
		});

		// The held run keeps its stale pin: still uncertain, history preserved.
		const held = await service.getRunOutcome("po-scope", run1.id, { candidateTreeDigest: "digest-d" });
		expect(held.cause).toBe("uncertain-effect");

		// Fresh evidence on the new revision over the reviewed criteria passes.
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-good-2",
				projectId: "po-scope",
				milestoneId: "m-1",
				criterionId: "c-good",
				revision: 2,
				digest: "digest-d",
				status: "passed",
				startedAt: "2026-09-23T00:10:00.000Z",
			}),
		);
		const run2 = await startRun(service, "scope-2", "po-scope", "m-1");
		const after = await service.getRunOutcome("po-scope", run2.id, { candidateTreeDigest: "digest-d" });
		expect(after.cause).toBeNull();
	});

	it("preserves spent usage, evidence, and decision history across cancel and scope reduction", async () => {
		const { service } = await openService();
		await setupProject(service, "po-preserve", [
			{ id: "m-1", criteria: [{ id: "c-1" }] },
			{ id: "m-2", criteria: [] },
		]);
		await linkMilestoneTask(service, "po-preserve", "keep-a", "m-1");
		await service.allocateBudget({
			actor: "owner",
			projectId: "po-preserve",
			amountMinor: 10000,
			currency: "USD",
			pricingVersion: "v1",
		});
		await service.reserveBudget({
			actor: "owner",
			projectId: "po-preserve",
			reservationId: "res-keep",
			upperBoundMinor: 6000,
		});
		await service.recordUsage({
			usageId: "use-keep",
			reservationId: "res-keep",
			amountMinor: 1500,
			outcome: "completed",
		});
		await service.settleReservation({ actor: "owner", reservationId: "res-keep" });
		service.store.recordVerificationRun(
			verificationRow({
				runId: "ev-keep",
				projectId: "po-preserve",
				milestoneId: "m-1",
				criterionId: "c-1",
				revision: 1,
				digest: "digest-d",
				status: "passed",
				startedAt: "2026-09-23T00:00:00.000Z",
			}),
		);
		let rev = await currentRevision(service, "po-preserve");
		await service.recordDecision({
			commandId: "cmd-decision-keep",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-preserve",
			input: { action: "accepted", reason: "keep this decision" },
		});

		const spentBefore = (await service.getBudgetView("po-preserve")).settledSpentMinor;
		const evidenceBefore = (await service.getVerificationRuns("po-preserve")).map((row) => row.runId);
		const decisionsBefore = Object.keys((await service.getProject("po-preserve"))?.decisions ?? {});
		const eventsBefore = (await service.getProjectEvents("po-preserve")).length;
		expect(spentBefore).toBe(1500);

		const run = await startRun(service, "keep-1", "po-preserve", "m-1");

		// Reduce work: remove the second milestone while the run is active.
		rev = await currentRevision(service, "po-preserve");
		await service.proposeRevision({
			commandId: "cmd-propose-trim",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-preserve",
			input: {
				id: "prop-trim",
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: 1,
				rationale: "trim milestone",
				proposedDelta: { removedMilestoneIds: ["m-2"] },
			},
		});
		rev = await currentRevision(service, "po-preserve");
		await service.acceptRevision({
			commandId: "cmd-accept-trim",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-preserve",
			proposalId: "prop-trim",
		});

		rev = await currentRevision(service, "po-preserve");
		await service.cancelRun({
			commandId: "cmd-cancel-keep",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-preserve",
			runId: run.id,
			input: { reason: "plan cancelled" },
		});

		expect((await service.getBudgetView("po-preserve")).settledSpentMinor).toBe(spentBefore);
		expect((await service.getVerificationRuns("po-preserve")).map((row) => row.runId)).toEqual(evidenceBefore);
		expect(Object.keys((await service.getProject("po-preserve"))?.decisions ?? {})).toEqual(decisionsBefore);
		expect((await service.getProjectEvents("po-preserve")).length).toBeGreaterThan(eventsBefore);

		const outcome = await service.getRunOutcome("po-preserve", run.id);
		expect(outcome.cause).toBeNull();
		expect(outcome.detail).toMatch(/preserv/i);
	});

	it("derives denied and expired authority from pending effects and durable approvals", async () => {
		const { service } = await openService();
		await setupProject(service, "po-auth", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		const authTask = await linkMilestoneTask(service, "po-auth", "auth-a", "m-1");
		recordLiveGrant(service, authTask);
		const run = await startRun(service, "auth-1", "po-auth", "m-1", {
			pendingEffects: [{ operation: "deploy", operationDigest: "digest-deploy" }],
		});

		const missing = await service.getRunOutcome("po-auth", run.id);
		expect(missing.cause).toBe("denied-authority");
		expect(missing.detail).toMatch(/no durable approval/i);

		let rev = await currentRevision(service, "po-auth");
		await service.recordApproval({
			commandId: "cmd-appr-deny",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-auth",
			input: {
				operationDigest: "digest-deploy",
				planRevision: 1,
				operations: ["deploy"],
				approved: false,
				reason: "owner denied the deploy",
			},
		});
		const denied = await service.getRunOutcome("po-auth", run.id);
		expect(denied.cause).toBe("denied-authority");

		rev = await currentRevision(service, "po-auth");
		await service.recordApproval({
			commandId: "cmd-appr-expired",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-auth",
			input: {
				operationDigest: "digest-deploy",
				planRevision: 1,
				operations: ["deploy"],
				approved: true,
				reason: "stale approval",
				expiresAt: "2020-01-01T00:00:00.000Z",
			},
		});
		const expired = await service.getRunOutcome("po-auth", run.id);
		expect(expired.cause).toBe("expired-approval");
		expect(expired.permittedActions).toContain("re-approve");

		rev = await currentRevision(service, "po-auth");
		await service.recordApproval({
			commandId: "cmd-appr-fresh",
			expectedRevision: rev,
			actor: "owner",
			projectId: "po-auth",
			input: {
				operationDigest: "digest-deploy",
				planRevision: 1,
				operations: ["deploy"],
				approved: true,
				reason: "fresh approval",
			},
		});
		const cleared = await service.getRunOutcome("po-auth", run.id, { candidateTreeDigest: "digest-d" });
		expect(cleared.cause).toBe("uncertain-effect");
	});

	it("derives missing credential from attempts with no recorded live grant", async () => {
		const { service } = await openService();
		await setupProject(service, "po-cred", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		await linkMilestoneTask(service, "po-cred", "cred-a", "m-1");
		const run = await startRun(service, "cred-1", "po-cred", "m-1");

		const outcome = await service.getRunOutcome("po-cred", run.id);
		expect(outcome.cause).toBe("missing-credential");
		expect(outcome.permittedActions).toContain("resolve-grant");
	});

	it("derives budget pause from an exhausted allocation and honors an observed refusal", async () => {
		const { service } = await openService();
		await setupProject(service, "po-budget", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		await service.allocateBudget({
			actor: "owner",
			projectId: "po-budget",
			amountMinor: 1000,
			currency: "USD",
			pricingVersion: "v1",
		});
		await service.reserveBudget({
			actor: "owner",
			projectId: "po-budget",
			reservationId: "res-b",
			upperBoundMinor: 1000,
		});
		await linkMilestoneTask(service, "po-budget", "budget-a", "m-1");
		const run = await startRun(service, "budget-1", "po-budget", "m-1", { reservationIds: ["res-b"] });

		const exhausted = await service.getRunOutcome("po-budget", run.id);
		expect(exhausted.cause).toBe("budget-pause");
		expect(exhausted.permittedActions).toContain("allocate-budget");

		// A caller-observed refusal surfaces the same cause without ledger derivation.
		const { service: bare } = await openService();
		await setupProject(bare, "po-bare", [{ id: "m-1", criteria: [{ id: "c-1" }] }]);
		await linkMilestoneTask(bare, "po-bare", "bare-a", "m-1");
		const bareRun = await startRun(bare, "bare-1", "po-bare", "m-1");
		let observedCode: "no-allocation" | "unknown-upper-bound" | "exceeds-available" | undefined;
		try {
			await bare.reserveBudget({
				actor: "owner",
				projectId: "po-bare",
				reservationId: "res-x",
				upperBoundMinor: 10,
			});
		} catch (error) {
			observedCode = (error as { code?: typeof observedCode }).code;
		}
		expect(observedCode).toBe("no-allocation");
		const observed = await bare.getRunOutcome("po-bare", bareRun.id, { observedBudgetRefusal: observedCode });
		expect(observed.cause).toBe("budget-pause");
	});
});

function gitCli(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(dir: string): string {
	mkdirSync(dir, { recursive: true });
	gitCli(dir, "init", "-q", "-b", "main");
	gitCli(dir, "config", "user.email", "test@local");
	gitCli(dir, "config", "user.name", "test");
	writeFileSync(join(dir, "a.txt"), "hello\n");
	gitCli(dir, "add", "-A");
	gitCli(dir, "commit", "-qm", "init");
	return gitCli(dir, "rev-parse", "HEAD");
}

function liveGrantFor(taskId: string): unknown {
	return { taskId, capabilities: new Set(["filesystem.read"]), issuedBy: "external-authority" };
}

describe("integrate-candidate run-table binding (09.4 follow-up)", () => {
	it("records a sourceAttempt bound to a durable run attempt as provenance", async () => {
		const { service, root } = await openService();
		await service.createProject({
			commandId: "cmd-bind-proj",
			expectedRevision: null,
			actor: "owner",
			input: { id: "po-bound", objective: "bound integration" },
		});
		await service.proposeRevision({
			commandId: "cmd-bind-prop",
			expectedRevision: 1,
			actor: "owner",
			projectId: "po-bound",
			input: {
				id: "prop-bind",
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 0,
				rationale: "initial scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-1",
							title: "bound milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 1,
									statement: "checks pass",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: { command: "node", args: ["-e", "process.exit(0)"], timeoutMs: 5000 },
								},
							],
						},
					],
				},
			},
		});
		await service.acceptRevision({
			commandId: "cmd-bind-acc",
			expectedRevision: 2,
			actor: "owner",
			projectId: "po-bound",
			proposalId: "prop-bind",
		});
		await linkMilestoneTask(service, "po-bound", "bound-a", "m-1");
		const run = await startRun(service, "bound-1", "po-bound", "m-1");
		const sourceAttempt = { projectId: "po-bound", runId: run.id, attemptId: run.attemptIds[0] as string };

		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		cpSync(base, cand, { recursive: true, filter: (src) => !src.split(sep).includes(".git") });
		writeFileSync(join(cand, "a.txt"), "modified\n");

		const integrations = new CandidateIntegrationService();
		const patch = await integrations.captureCandidatePatch({
			commandId: "bind-cap",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
			sourceAttempt,
		});
		const artifactStore = new ArtifactStore(join(root, "artifacts"));
		const record = await integrations.integrateCandidate({
			commandId: "bind-int",
			actor: "owner",
			patch,
			projectId: "po-bound",
			milestoneId: "m-1",
			branchName: "candidate/bind-ok",
			worktreeParentDir: join(root, "worktrees"),
			verifier: {
				executor: {
					async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
						const ref = artifactStore.putText("ok\n");
						const now = new Date().toISOString();
						return {
							runId: `run-${request.attempt}`,
							request,
							status: "passed",
							exitCode: 0,
							signal: null,
							stdoutArtifactHash: ref.sha256,
							stderrArtifactHash: null,
							candidateDigestBefore: request.candidateTreeDigest,
							candidateDigestAfter: request.candidateTreeDigest,
							startedAt: now,
							completedAt: now,
							producerIdentity: "host:supervised-process",
						};
					},
				},
				artifactStore,
				projectStore: service.store,
			},
			liveGrant: liveGrantFor("t-1"),
			sourceAttempt,
		});
		expect(record.sourceAttempt).toEqual(sourceAttempt);
		expect(record.assessment.overallStatus).toBe("satisfied");
	});
});
