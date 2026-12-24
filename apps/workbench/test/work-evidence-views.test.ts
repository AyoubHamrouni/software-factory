import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
	ArtifactStore,
	CandidateIntegrationService,
	type ObservationInput,
	type ProjectRunView,
	ProjectService,
	type VerificationRun,
} from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_LABEL } from "../src/fixtures.ts";
import { loadWorkbenchViews } from "../src/live-adapter.ts";
import { LiveEvidenceView, LiveWorkView } from "../src/live-views.tsx";

const tempDirs: string[] = [];
const openServices: ProjectService[] = [];

afterEach(() => {
	for (const service of openServices.splice(0)) {
		service.close();
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempRoot(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function currentRevision(service: ProjectService, projectId: string): Promise<number> {
	const project = await service.getProject(projectId);
	if (!project) throw new Error(`seed project '${projectId}' missing`);
	return project.aggregateRevision;
}

async function currentAcceptedRevision(service: ProjectService, projectId: string): Promise<number> {
	const project = await service.getProject(projectId);
	if (!project) throw new Error(`seed project '${projectId}' missing`);
	return project.acceptedPlanRevision;
}

/**
 * Seeds the Plan 10.4 probe project from live service state only.
 *
 * Milestones: m-ship (c-auto + c-review functional-check, c-look inspection),
 * m-hold (c-stale functional-check), m-logs (c-logs functional-check).
 *
 * Runs: Rs on m-ship settled completed; Rh on m-hold held at
 * needs-reconciliation by a scope-changing accept (interrupted); Rf on
 * m-logs with its only attempt settled blocked with a reason (failed run).
 */
async function seedWorkEvidenceProject(dbPath: string, artifactDir: string): Promise<void> {
	const service = await ProjectService.open(dbPath);
	openServices.push(service);
	const projectId = "wb-104";
	const store = new ArtifactStore(artifactDir);
	const stdoutRef = store.putText("check one ok\ncheck two ok\n");

	await service.createProject({
		commandId: "cmd-10-4-create",
		expectedRevision: null,
		actor: "workbench-test",
		input: { id: projectId, objective: "Work and evidence probe objective" },
	});
	const milestoneDelta = [
		{
			id: "m-ship",
			title: "Ship milestone",
			acceptedScopeRevision: 0,
			lifecycle: "draft" as const,
			dependencies: [],
			criteria: [
				{
					id: "c-auto",
					version: 1,
					statement: "Automated gate passes offline",
					evidenceClass: "functional-check" as const,
					requiredAt: "completion" as const,
				},
				{
					id: "c-review",
					version: 1,
					statement: "Second automated gate passes offline",
					evidenceClass: "functional-check" as const,
					requiredAt: "completion" as const,
				},
				{
					id: "c-look",
					version: 1,
					statement: "Manual look confirms the staged copy",
					evidenceClass: "inspection" as const,
					requiredAt: "completion" as const,
				},
			],
		},
		{
			id: "m-hold",
			title: "Hold milestone",
			acceptedScopeRevision: 0,
			lifecycle: "draft" as const,
			dependencies: [],
			criteria: [
				{
					id: "c-stale",
					version: 1,
					statement: "Held gate passes offline",
					evidenceClass: "functional-check" as const,
					requiredAt: "completion" as const,
				},
			],
		},
		{
			id: "m-logs",
			title: "Logs milestone",
			acceptedScopeRevision: 0,
			lifecycle: "draft" as const,
			dependencies: [],
			criteria: [
				{
					id: "c-logs",
					version: 1,
					statement: "Log-backed gate passes offline",
					evidenceClass: "functional-check" as const,
					requiredAt: "completion" as const,
				},
			],
		},
	];
	await service.proposeRevision({
		commandId: "cmd-10-4-propose",
		expectedRevision: 1,
		actor: "workbench-test",
		projectId,
		input: {
			id: "prop-10-4",
			basedOnRevision: 1,
			basedOnAcceptedPlanRevision: 0,
			rationale: "work and evidence probe scope",
			proposedDelta: { milestones: milestoneDelta },
		},
	});
	await service.acceptRevision({
		commandId: "cmd-10-4-accept",
		expectedRevision: 2,
		actor: "workbench-test",
		projectId,
		proposalId: "prop-10-4",
	});

	async function linkAndGrant(tag: string, milestoneId: string): Promise<string> {
		const rev = await currentRevision(service, projectId);
		const linked = await service.linkTask({
			commandId: `cmd-10-4-link-${tag}`,
			expectedRevision: rev,
			actor: "workbench-test",
			projectId,
			milestoneId,
			taskInput: { objective: `task ${tag}`, workspaceCwd: "/workspace" },
			declaredDependencies: [],
		});
		const taskId = linked.result.taskId;
		service.store.taskStore.recordGrant(taskId, {
			taskId,
			capabilities: new Set(["filesystem.read", "process.execute"]),
			issuedBy: "external-authority",
		});
		return taskId;
	}

	await linkAndGrant("ship", "m-ship");
	await linkAndGrant("hold", "m-hold");
	await linkAndGrant("logs", "m-logs");

	async function startRun(tag: string, milestoneId: string): Promise<ProjectRunView> {
		const rev = await currentRevision(service, projectId);
		const started = await service.startMilestone({
			commandId: `cmd-10-4-run-${tag}`,
			expectedRevision: rev,
			actor: "workbench-test",
			projectId,
			milestoneId,
			input: {
				candidateBase: `cand-10-4-${tag}`,
				pendingEffects: [{ operation: "deploy.preview", operationDigest: `digest-${tag}` }],
			},
		});
		return started.result;
	}

	const runShip = await startRun("ship", "m-ship");
	await startRun("hold", "m-hold");

	// Rs settles completed while its milestone stays unaccepted.
	{
		const rev = await currentRevision(service, projectId);
		const live = await service.getRun(projectId, runShip.id);
		await service.settleAttempt({
			commandId: "cmd-10-4-settle-ship",
			expectedRevision: rev,
			actor: "workbench-test",
			projectId,
			runId: runShip.id,
			attemptId: live.attempts[0]?.id ?? "",
			fencingToken: live.fencingToken,
			outcome: "completed",
			reason: "candidate built offline",
		});
	}

	// Scope-changing accept holds the still-active Rh at needs-reconciliation.
	{
		const rev = await currentRevision(service, projectId);
		await service.proposeRevision({
			commandId: "cmd-10-4-propose-touch",
			expectedRevision: rev,
			actor: "workbench-test",
			projectId,
			input: {
				id: "prop-10-4-touch",
				basedOnRevision: rev,
				basedOnAcceptedPlanRevision: await currentAcceptedRevision(service, projectId),
				rationale: "retitle the held milestone without touching criteria",
				proposedDelta: {
					milestones: [
						{
							id: "m-hold",
							title: "Hold milestone retitled",
							acceptedScopeRevision: 0,
							lifecycle: "ready",
							dependencies: [],
							criteria: [
								{
									id: "c-stale",
									version: 1,
									statement: "Held gate passes offline",
									evidenceClass: "functional-check" as const,
									requiredAt: "completion" as const,
								},
							],
						},
					],
				},
			},
		});
		const afterPropose = await currentRevision(service, projectId);
		await service.acceptRevision({
			commandId: "cmd-10-4-accept-touch",
			expectedRevision: afterPropose,
			actor: "workbench-test",
			projectId,
			proposalId: "prop-10-4-touch",
		});
	}

	const acceptedRevision = await currentAcceptedRevision(service, projectId);
	const staleRevision = acceptedRevision - 1;

	function verificationRow(input: {
		runId: string;
		milestoneId: string;
		criterionId: string;
		revision: number;
		digest: string;
		status: VerificationRun["status"];
		stdoutArtifactHash?: string | null;
	}): VerificationRun {
		return {
			runId: input.runId,
			request: {
				projectId,
				milestoneId: input.milestoneId,
				taskId: "t-live",
				attempt: 1,
				acceptedPlanRevision: input.revision,
				criterionId: input.criterionId,
				criterionVersion: 1,
				candidateTreeDigest: input.digest,
				verifierDigest: "verifier-10-4",
				command: "npm-test",
				args: ["--offline"],
				workingDirectory: "/tmp/candidate-10-4",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			producerIdentity: "host:supervised-process",
			status: input.status,
			exitCode: input.status === "passed" ? 0 : 1,
			signal: null,
			stdoutArtifactHash: input.stdoutArtifactHash ?? null,
			stderrArtifactHash: null,
			candidateDigestBefore: input.digest,
			candidateDigestAfter: input.digest,
			startedAt: "2026-09-24T00:00:00.000Z",
			completedAt: "2026-09-24T00:00:00.000Z",
		};
	}

	// c-auto: bound automated pass (satisfied) with a present log artifact.
	service.store.recordVerificationRun(
		verificationRow({
			runId: "ev-10-4-auto",
			milestoneId: "m-ship",
			criterionId: "c-auto",
			revision: acceptedRevision,
			digest: "digest-ship",
			status: "passed",
			stdoutArtifactHash: stdoutRef.sha256,
		}),
	);
	// c-review: automated pass superseded by a later approved human review
	// (latest binds) — inspection cannot satisfy an automated criterion.
	service.store.recordVerificationRun(
		verificationRow({
			runId: "ev-10-4-review-auto",
			milestoneId: "m-ship",
			criterionId: "c-review",
			revision: acceptedRevision,
			digest: "digest-ship",
			status: "passed",
		}),
	);
	// c-stale: pass pinned to the superseded revision.
	service.store.recordVerificationRun(
		verificationRow({
			runId: "ev-10-4-stale",
			milestoneId: "m-hold",
			criterionId: "c-stale",
			revision: staleRevision,
			digest: "digest-hold",
			status: "passed",
		}),
	);
	// c-logs: pass bound to the current revision but referencing a log
	// artifact that was never stored (missing artifact).
	service.store.recordVerificationRun(
		verificationRow({
			runId: "ev-10-4-logs",
			milestoneId: "m-logs",
			criterionId: "c-logs",
			revision: acceptedRevision,
			digest: "digest-logs",
			status: "passed",
			stdoutArtifactHash: "deadbeef".repeat(8),
		}),
	);

	// Human reviews: approved inspection on the automated c-review (cannot
	// satisfy it) and on the inspection c-look (satisfies it).
	await service.recordHumanReview({
		projectId,
		milestoneId: "m-ship",
		criterionId: "c-review",
		reviewer: "reviewer-10-4",
		decision: "approved",
		notes: "looks correct to a human",
		candidateTreeDigest: "digest-ship",
	});
	await service.recordHumanReview({
		projectId,
		milestoneId: "m-ship",
		criterionId: "c-look",
		reviewer: "reviewer-10-4",
		decision: "approved",
		notes: "staged copy reads well",
		candidateTreeDigest: "digest-ship",
	});

	// Rf on m-logs: its only attempt settles blocked with a reason.
	const runLogs = await startRun("logs", "m-logs");
	{
		const rev = await currentRevision(service, projectId);
		const live = await service.getRun(projectId, runLogs.id);
		await service.settleAttempt({
			commandId: "cmd-10-4-settle-logs",
			expectedRevision: rev,
			actor: "workbench-test",
			projectId,
			runId: runLogs.id,
			attemptId: live.attempts[0]?.id ?? "",
			fencingToken: live.fencingToken,
			outcome: "blocked",
			reason: "waiting on the device lab",
		});
	}
	service.close();
	openServices.splice(openServices.indexOf(service), 1);
}

function makeLiveCandidateDirs(tag: string): { baseDir: string; candidateDir: string } {
	const root = makeTempRoot(`workbench-10-4-patch-${tag}-`);
	const baseDir = join(root, "base");
	const candidateDir = join(root, "candidate");
	mkdirSync(baseDir, { recursive: true });
	git(baseDir, "init", "-q", "-b", "main");
	git(baseDir, "config", "user.email", "test@local");
	git(baseDir, "config", "user.name", "test");
	writeFileSync(join(baseDir, "ship.txt"), "base content\n");
	git(baseDir, "add", "-A");
	git(baseDir, "commit", "-qm", "init");
	cpSync(baseDir, candidateDir, {
		recursive: true,
		filter: (src) => !src.split(sep).includes(".git"),
	});
	writeFileSync(join(candidateDir, "ship.txt"), "candidate content\n");
	writeFileSync(join(candidateDir, "added.txt"), "new file\n");
	return { baseDir, candidateDir };
}

describe("workbench Work and Evidence live views (Plan 10.4)", () => {
	it("adapter carries runs, verification, assessments, outcomes, and the observations absence marker", async () => {
		const root = makeTempRoot("workbench-10-4-adapter-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			expect(views.found).toBe(true);
			expect(views.acceptedPlanRevision).toBe(await currentAcceptedRevision(service, "wb-104"));

			// Runs discovered from live RunStarted events, states verbatim.
			const states = new Map(views.runs.map((run) => [run.milestoneId, run.state]));
			expect(states.get("m-ship")).toBe("completed");
			expect(states.get("m-hold")).toBe("needs-reconciliation");
			expect(states.get("m-logs")).toBe("failed");
			for (const run of views.runs) {
				expect(run.attempts.length).toBeGreaterThan(0);
			}

			// Verification runs and per-milestone assessments from live state.
			expect(views.verificationRuns.length).toBeGreaterThan(0);
			expect(Object.keys(views.assessments).sort()).toEqual(["m-hold", "m-logs", "m-ship"]);
			expect(views.assessments["m-ship"]?.overallStatus).toBe("inconclusive");

			// Outcomes keyed by run id carry the distinct 09.6 causes.
			expect(Object.keys(views.outcomes)).toHaveLength(views.runs.length);

			// Plan 11.4 observations come from the real store: explicit empty
			// projection here (no observations recorded yet), never invented entries.
			expect(views.observations).toEqual({ available: true, observations: [], eligible: [], suggestions: [] });

			// Restarting the UI changes no state. Assessments carry a fresh
			// assessedAt timestamp per read, so compare with it normalized.
			const reread = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			const normalize = (views: typeof reread): unknown =>
				JSON.parse(JSON.stringify(views, (key, value: unknown) => (key === "assessedAt" ? "assessedAt" : value)));
			expect(normalize(reread)).toEqual(normalize(views));
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("missing projects surface explicit unknown states across the new adapter fields", async () => {
		const root = makeTempRoot("workbench-10-4-missing-");
		const dbPath = join(root, "runtime.sqlite");
		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const missing = await loadWorkbenchViews(service, "wb-104-does-not-exist");
			expect(missing.found).toBe(false);
			expect(missing.runs).toEqual([]);
			expect(missing.verificationRuns).toEqual([]);
			expect(missing.assessments).toEqual({});
			expect(missing.outcomes).toEqual({});
			expect(missing.observations).toEqual({ available: false });
			expect(missing.acceptedPlanRevision).toBeUndefined();
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("Work renders run timelines, attempts, outcomes, candidate diff, and the read-only boundary", async () => {
		const root = makeTempRoot("workbench-10-4-work-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			const shipRun = views.runs.find((run) => run.milestoneId === "m-ship");
			if (!shipRun) throw new Error("seed run for m-ship missing");
			const seeded = makeLiveCandidateDirs("ship");
			const integrator = new CandidateIntegrationService();
			const patch = await integrator.captureCandidatePatch({
				commandId: "cmd-10-4-capture",
				actor: "workbench-test",
				baseRepoPath: seeded.baseDir,
				candidatePath: seeded.candidateDir,
				sourceAttempt: {
					projectId: "wb-104",
					runId: shipRun.id,
					attemptId: shipRun.attempts[0]?.id ?? "attempt-unknown",
				},
			});
			const html = renderToString(
				createElement(LiveWorkView, {
					view: views.work,
					runs: views.runs,
					outcomes: views.outcomes,
					candidatePatches: { [shipRun.id]: patch },
					acceptedPlanRevision: views.acceptedPlanRevision,
				}),
			);

			// Run state and attempt timeline from live state.
			expect(html).toContain(shipRun.id);
			expect(html).toContain("cand-10-4-ship");
			expect(html).toContain("attempt-1");
			expect(html).toContain("candidate built offline");
			// Interrupted run with its permitted recovery, never auto-reconciled.
			expect(html).toMatch(/needs-reconciliation/);
			expect(html).toMatch(/reconcile/i);
			// Blocked attempt keeps its reason.
			expect(html).toContain("waiting on the device lab");
			// Pending effects stay pending with their operation named.
			expect(html).toContain("deploy.preview");
			// Candidate diff from the live captured patch.
			expect(html).toContain("ship.txt");
			expect(html).toContain(patch.patchDigest.slice(0, 12));
			// Runs without a captured patch say so and name a permitted step.
			expect(html).toMatch(/No captured candidate patch recorded/);
			// Separate meanings: a completed run is not acceptance.
			expect(html).toMatch(/not .*acceptance|never .*accept/i);
			// Unsupported operations are named as unavailable here, with no
			// command surface: nothing auto-sends or auto-runs.
			expect(html).toMatch(/not supported|not available|read-only/i);
			expect(html).not.toMatch(/<button|<form|<input/);
			expect(html).not.toContain(FIXTURE_LABEL);
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("Work renders an explicit empty state naming a permitted next step", () => {
		const html = renderToString(createElement(LiveWorkView, { view: undefined }));
		expect(html).toMatch(/unknown/i);
		expect(html).not.toContain(FIXTURE_LABEL);

		const emptyHtml = renderToString(
			createElement(LiveWorkView, {
				view: { projectId: "wb-empty", aggregateRevision: 1, taskLinks: [] },
				runs: [],
				outcomes: {},
				candidatePatches: {},
				acceptedPlanRevision: 0,
			}),
		);
		expect(emptyHtml).toMatch(/No runs recorded/);
		expect(emptyHtml).toMatch(/permitted|next step|governed/i);
		expect(emptyHtml).not.toMatch(/<button|<form|<input/);
	});

	it("Evidence connects assessments, command and content binding, logs, and human review", async () => {
		const root = makeTempRoot("workbench-10-4-evidence-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			const html = renderToString(
				createElement(LiveEvidenceView, {
					view: views.evidence,
					verificationRuns: views.verificationRuns,
					assessments: views.assessments,
					logExcerpts: views.logExcerpts,
					observations: views.observations,
				}),
			);

			// Criterion assessment states stay verbatim from live data.
			expect(html).toContain("c-auto");
			expect(html).toContain("c-review");
			expect(html).toMatch(/satisfied/);
			expect(html).toMatch(/stale/);
			// Missing log artifact renders as unavailable, never invented.
			expect(html).toContain("c-logs");
			expect(html).toMatch(/unavailable|missing/i);
			// Verification command and content binding from the live run row.
			expect(html).toContain("npm-test");
			expect(html).toContain("--offline");
			expect(html).toContain("digest-ship");
			expect(html).toContain("host:supervised-process");
			// Present log excerpt from the live artifact store.
			expect(html).toContain("check one ok");
			// Human review renders as inspection only, never as automated proof.
			expect(html).toContain("reviewer-10-4");
			expect(html).toMatch(/inspection only|does not satisfy automated/i);
			// Observations: explicit empty state, never invented entries.
			expect(html).toMatch(/no observations recorded/i);
			expect(html).toMatch(/unknown/i);
			expect(html).not.toMatch(/<button|<form|<input/);
			expect(html).not.toContain(FIXTURE_LABEL);
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("keeps run status, criterion assessment, human review, and observation meanings separate", async () => {
		const root = makeTempRoot("workbench-10-4-meanings-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			// The m-ship run completed, but its milestone is not accepted.
			const shipRun = views.runs.find((run) => run.milestoneId === "m-ship");
			expect(shipRun?.state).toBe("completed");
			const snapshot = await service.getProject("wb-104");
			expect(snapshot?.milestones["m-ship"]?.lifecycle).not.toBe("accepted");

			// Approved inspection on the automated c-review leaves it unsatisfied.
			const assessment = views.assessments["m-ship"];
			expect(assessment?.criteria["c-review"]?.status).toBe("inconclusive");
			expect(assessment?.criteria["c-review"]?.reason).toMatch(/Inspection evidence cannot satisfy/);

			const workHtml = renderToString(
				createElement(LiveWorkView, {
					view: views.work,
					runs: views.runs,
					outcomes: views.outcomes,
					acceptedPlanRevision: views.acceptedPlanRevision,
				}),
			);
			const evidenceHtml = renderToString(
				createElement(LiveEvidenceView, {
					view: views.evidence,
					verificationRuns: views.verificationRuns,
					assessments: views.assessments,
					logExcerpts: views.logExcerpts,
					observations: views.observations,
				}),
			);
			for (const html of [workHtml, evidenceHtml]) {
				expect(html).not.toMatch(/succeeded|successfully/);
				expect(html).not.toContain(FIXTURE_LABEL);
			}
			// Approval wording never claims automated satisfaction.
			expect(evidenceHtml).not.toMatch(/human approval satisfies|approved.*satisfies automated/i);
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});
});

describe("workbench observations live section (Plan 11.4)", () => {
	const observationInput: ObservationInput = {
		source: "user-interview-7",
		collector: "field-team",
		collectedAt: "2026-09-01T10:00:00.000Z",
		window: "2026-08-25/2026-09-01",
		subject: "checkout-flow",
		cohort: "beta-cohort-3",
		criterionId: "c-auto",
		method: "moderated usability session with timed task completion",
		artifactRef: "artifact:session-recording-7",
		limitations: ["n=5 participants", "lab network, not production"],
		accessScope: "project-local",
		provenance: "testimony",
		result: "unknown",
	};

	it("renders real store observations with provenance, verbatim method/limitations, and suggestions", async () => {
		const root = makeTempRoot("workbench-11-4-render-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			await service.recordObservation({
				commandId: "cmd-11-4-obs-1",
				actor: "workbench-test",
				projectId: "wb-104",
				observation: { ...observationInput, suggestions: ["consider a follow-up study"] },
			});
			await service.recordObservation({
				commandId: "cmd-11-4-obs-2",
				actor: "workbench-test",
				projectId: "wb-104",
				observation: {
					...observationInput,
					source: "field-notes-3",
					method: "automated regression suite",
					provenance: "manual-entry",
					result: "38s median",
				},
			});
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			expect(views.observations.available).toBe(true);
			if (!views.observations.available) throw new Error("observations unavailable");
			expect(views.observations.observations).toHaveLength(2);
			expect(views.observations.eligible).toHaveLength(2);
			expect(views.observations.suggestions).toEqual(["consider a follow-up study"]);

			const html = renderToString(
				createElement(LiveEvidenceView, {
					view: views.evidence,
					verificationRuns: views.verificationRuns,
					assessments: views.assessments,
					logExcerpts: views.logExcerpts,
					observations: views.observations,
				}),
			);
			// The 10.4 dead branch is gone: no placeholder, real store data instead.
			expect(html).not.toMatch(/rendering not yet wired/);
			expect(html).toContain("checkout-flow");
			expect(html).toContain("moderated usability session with timed task completion");
			expect(html).toContain("n=5 participants");
			expect(html).toContain("lab network, not production");
			expect(html).toMatch(/attributed testimony/);
			expect(html).toMatch(/not independently measured/);
			expect(html).toContain("38s median");
			expect(html).toContain("consider a follow-up study");
			expect(html).toContain("[USABILITY OBSERVATION]");
			expect(html).toContain("[FUNCTIONAL CHECK]");
			expect(html).toContain("Relevant objective:");
			expect(html).not.toContain(FIXTURE_LABEL);
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("derives revocation cascades in the live projection while preserving rows", async () => {
		const root = makeTempRoot("workbench-11-4-revoke-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		try {
			const revision = await currentRevision(service, "wb-104");
			const sourceOutcome = await service.recordSourceReference({
				commandId: "cmd-11-4-src-1",
				expectedRevision: revision,
				actor: "workbench-test",
				projectId: "wb-104",
				input: {
					id: "src-interview",
					uri: "file://interviews/7.md",
					content: "interview notes",
					provenance: "field-team",
					accessScope: "project-local",
				},
			});
			await service.recordObservation({
				commandId: "cmd-11-4-obs-3",
				actor: "workbench-test",
				projectId: "wb-104",
				observation: { ...observationInput, sourceIds: [sourceOutcome.result.id] },
			});
			const revisionAfter = await currentRevision(service, "wb-104");
			await service.revokeSourceReference({
				commandId: "cmd-11-4-src-revoke-1",
				expectedRevision: revisionAfter,
				actor: "workbench-test",
				projectId: "wb-104",
				sourceId: sourceOutcome.result.id,
				reason: "consent withdrawn",
			});
			const views = await loadWorkbenchViews(service, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			if (!views.observations.available) throw new Error("observations unavailable");
			// Row preserved in the listing, excluded from derived eligibility.
			expect(views.observations.observations).toHaveLength(1);
			expect(views.observations.eligible).toHaveLength(0);
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
	});

	it("keeps unknown results unknown across UI restart (reopen)", async () => {
		const root = makeTempRoot("workbench-11-4-restart-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");
		await seedWorkEvidenceProject(dbPath, artifactDir);

		const service = await ProjectService.open(dbPath);
		openServices.push(service);
		let observationId: string;
		try {
			const recorded = await service.recordObservation({
				commandId: "cmd-11-4-obs-4",
				actor: "workbench-test",
				projectId: "wb-104",
				observation: observationInput,
			});
			observationId = recorded.observationId;
		} finally {
			service.close();
			openServices.splice(openServices.indexOf(service), 1);
		}
		const reopened = await ProjectService.open(dbPath);
		openServices.push(reopened);
		try {
			const views = await loadWorkbenchViews(reopened, "wb-104", {
				artifactStore: new ArtifactStore(artifactDir),
			});
			if (!views.observations.available) throw new Error("observations unavailable");
			expect(views.observations.observations).toHaveLength(1);
			expect(views.observations.observations[0]?.id).toBe(observationId);
			expect(views.observations.observations[0]?.result).toBe("unknown");
		} finally {
			reopened.close();
			openServices.splice(openServices.indexOf(reopened), 1);
		}
	});
});
