/**
 * Plan 10 closeout — offline end-to-end browser trail (headless, no Playwright).
 *
 * BROWSER TEST (per plan §Tests): real project API → accepted plan →
 * scripted executor with real checks → visible evidence, including a FAILED
 * path with no optimistic success.
 *
 * OFFLINE + DETERMINISTIC: everything below runs against real temp
 * SQLite/artifact storage, a real temp git repo, and real child processes —
 * but nothing leaves loopback and nothing calls a live model or provider.
 * "Scripted" here means the candidate content and check scripts are fixed
 * inline strings (scripted model output); the checks themselves really
 * execute (`node -e` child processes) and the recorded pass/fail outcomes
 * derive from the real exit codes, never from an assumed success.
 *
 * HEADLESS (offline constraint — no Playwright/browser download): the test
 * drives the workbench's server routes over loopback HTTP through the real
 * UI command client (`../src/commands.ts`: handshake → accept → run) and
 * renders every live view to a string (`react-dom/server`), asserting the
 * evidence trail end to end. A real browser is not needed for any assertion
 * below; all asserted content is server-committed state rendered to HTML.
 *
 * KEYBOARD + RESPONSIVE INSPECTION (per plan §Tests last lines): no browser
 * means no hands-on keyboard walkthrough and no viewport rendering. What
 * was inspected instead, and how:
 * - Static render assertions on the e2e HTML: skip-link target, focusable
 *   named log scroll regions (`tabindex="0"` + accessible name), no
 *   positive tabindex, no fixed-width styling, no interactive elements in
 *   the read-only trail (the command surface lives only in MutationPanel).
 * - Reasoning: views are unstyled semantic HTML in normal block flow, so
 *   keyboard reachability reduces to the asserted focus attributes and
 *   responsive behavior reduces to the asserted absence of fixed widths;
 *   both are recorded as static checks here, not as a browser session.
 *   A hands-on browser pass remains out of scope for this offline gate.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore, ProjectService, type VerificationRun } from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectServer, type ProjectServer } from "../../cli/src/project-server/server.ts";
import { SkipLink } from "../src/accessibility.tsx";
import {
	acceptEnvelope,
	openOwnerSession,
	runEnvelope,
	sendProjectCommand,
	type WorkbenchSession,
} from "../src/commands.ts";
import { FIXTURE_LABEL } from "../src/fixtures.ts";
import { loadWorkbenchViews } from "../src/live-adapter.ts";
import { LiveEvidenceView, LiveOverviewView, LivePlanView, LiveWorkView } from "../src/live-views.tsx";
import { MutationPanel } from "../src/mutation-views.tsx";

const tempDirs: string[] = [];
const servers: ProjectServer[] = [];
const openServices: ProjectService[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close();
	}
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

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Run a real check process offline; resolve with exit code + captured output. */
function runRealCheck(cwd: string, script: string): { exitCode: number; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync(process.execPath, ["-e", script], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { exitCode: 0, stdout, stderr: "" };
	} catch (error) {
		const failure = error as { status?: number; stdout?: string; stderr?: string };
		return {
			exitCode: typeof failure.status === "number" ? failure.status : 1,
			stdout: failure.stdout ?? "",
			stderr: failure.stderr ?? "",
		};
	}
}

describe("workbench offline browser trail (Plan 10 closeout e2e)", () => {
	it("accepts a plan, runs real checks, and renders the pass + FAILED evidence trail", async () => {
		const projectId = "wb-e2e";
		const root = makeTempRoot("workbench-e2e-");
		const dbPath = join(root, "runtime.sqlite");
		const artifactDir = join(root, "artifacts");

		// Real temp repo: the scripted candidate change stands in for model
		// output (fixed strings, no live calls); git history is real.
		const candidateDir = join(root, "candidate");
		mkdirSync(candidateDir, { recursive: true });
		git(candidateDir, "init", "-q", "-b", "main");
		git(candidateDir, "config", "user.email", "test@local");
		git(candidateDir, "config", "user.name", "test");
		writeFileSync(join(candidateDir, "gate.txt"), "candidate content\n");
		git(candidateDir, "add", "-A");
		git(candidateDir, "commit", "-qm", "e2e candidate");

		// Real project API: create + propose (direct service; the command
		// route allowlist starts at accept).
		const setup = await ProjectService.open(dbPath);
		openServices.push(setup);
		await setup.createProject({
			commandId: "cmd-e2e-create",
			expectedRevision: null,
			actor: "workbench-e2e",
			input: { id: projectId, objective: "E2E browser probe objective" },
		});
		await setup.proposeRevision({
			commandId: "cmd-e2e-propose",
			expectedRevision: 1,
			actor: "workbench-e2e",
			projectId,
			input: {
				id: "prop-e2e",
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 0,
				rationale: "e2e probe scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-e2e",
							title: "E2E milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-pass",
									version: 1,
									statement: "Passing gate holds offline",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
								{
									id: "c-fail",
									version: 1,
									statement: "Failing gate holds offline",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		setup.close();
		openServices.splice(openServices.indexOf(setup), 1);

		// Workbench server routes over loopback: handshake, then accept the
		// plan through the real UI command client (no mocks).
		const server = await createProjectServer({
			databasePath: dbPath,
			actor: "workbench-e2e-owner",
			artifactDir,
		});
		servers.push(server);
		const session: WorkbenchSession = await openOwnerSession(server.origin, server.handshakeCode);
		const accepted = await sendProjectCommand(session, projectId, acceptEnvelope("cmd-e2e-accept", 2, "prop-e2e"));
		expect(accepted.revision).toBe(3);

		// Link a task (direct service; no link command on the route), then
		// start the run through the server route like the UI would.
		const linker = await ProjectService.open(dbPath);
		openServices.push(linker);
		const snapshot = await linker.getProject(projectId);
		if (!snapshot) throw new Error("e2e seed project missing after accept");
		await linker.linkTask({
			commandId: "cmd-e2e-link",
			expectedRevision: snapshot.aggregateRevision,
			actor: "workbench-e2e",
			projectId,
			milestoneId: "m-e2e",
			taskInput: { objective: "e2e probe task", workspaceCwd: "/workspace" },
			declaredDependencies: [],
		});
		linker.close();
		openServices.splice(openServices.indexOf(linker), 1);

		const view = await fetch(`${server.origin}/api/projects/${projectId}/view`, {
			headers: session.cookie ? { cookie: session.cookie } : {},
		});
		expect(view.status).toBe(200);
		const started = await sendProjectCommand(
			session,
			projectId,
			runEnvelope("cmd-e2e-run", ((await view.json()) as { revision: number }).revision, "m-e2e", "cand-e2e-1"),
		);
		const runId = (started.result as { id: string }).id;
		expect(typeof runId).toBe("string");

		// Scripted executor with REAL checks: two fixed check scripts run as
		// real child processes; outcomes derive from the real exit codes.
		const passCheck = runRealCheck(candidateDir, "console.log('e2e check one ok');");
		const failCheck = runRealCheck(
			candidateDir,
			"console.error('e2e check two FAILED: probe gate red'); process.exit(1);",
		);
		expect(passCheck.exitCode).toBe(0);
		expect(failCheck.exitCode).toBe(1);

		const driver = await ProjectService.open(dbPath);
		openServices.push(driver);
		const store = new ArtifactStore(artifactDir);
		const passRef = store.putText(`$ e2e check one\n${passCheck.stdout}`);
		const failRef = store.putText(`$ e2e check two\n${failCheck.stderr}`);
		const acceptedRevision = (await driver.getProject(projectId))?.acceptedPlanRevision ?? 1;

		function verificationRow(input: {
			runId: string;
			criterionId: string;
			status: VerificationRun["status"];
			exitCode: number;
			stdoutArtifactHash: string;
		}): VerificationRun {
			return {
				runId: input.runId,
				request: {
					projectId,
					milestoneId: "m-e2e",
					taskId: "t-e2e",
					attempt: 1,
					acceptedPlanRevision: acceptedRevision,
					criterionId: input.criterionId,
					criterionVersion: 1,
					candidateTreeDigest: "digest-e2e",
					verifierDigest: "verifier-e2e",
					command: process.execPath,
					args: ["-e", "<e2e check script>"],
					workingDirectory: candidateDir,
					environmentDescriptor: {},
					timeoutMs: 1000,
					authority: "policy:local",
				},
				producerIdentity: "host:supervised-process",
				status: input.status,
				exitCode: input.exitCode,
				signal: null,
				stdoutArtifactHash: input.stdoutArtifactHash,
				stderrArtifactHash: null,
				candidateDigestBefore: "digest-e2e",
				candidateDigestAfter: "digest-e2e",
				startedAt: "2026-09-24T00:00:00.000Z",
				completedAt: "2026-09-24T00:00:00.000Z",
			};
		}

		await driver.recordVerificationRun(
			verificationRow({
				runId: "ev-e2e-pass",
				criterionId: "c-pass",
				status: "passed",
				exitCode: passCheck.exitCode,
				stdoutArtifactHash: passRef.sha256,
			}),
		);
		await driver.recordVerificationRun(
			verificationRow({
				runId: "ev-e2e-fail",
				criterionId: "c-fail",
				status: "failed",
				exitCode: failCheck.exitCode,
				stdoutArtifactHash: failRef.sha256,
			}),
		);

		// FAILED path: the run settles failed with the real check's reason —
		// the trail must show the failure, never an optimistic success. One
		// failed settle dispatches a retry, so exhaust the real retry budget
		// (MAX_RUN_ATTEMPTS_PER_TASK) until the run itself reads failed.
		for (let settle = 0; settle < 5; settle++) {
			const current = await driver.getRun(projectId, runId);
			if (current.state === "failed") break;
			const attempt = current.attempts[current.attempts.length - 1];
			const attemptRevision = (await driver.getProject(projectId))?.aggregateRevision;
			if (!attempt || attemptRevision === undefined) throw new Error("e2e run has no settleable attempt");
			await driver.settleAttempt({
				commandId: `cmd-e2e-settle-${settle}`,
				expectedRevision: attemptRevision,
				actor: "workbench-e2e",
				projectId,
				runId,
				attemptId: attempt.id,
				fencingToken: current.fencingToken,
				outcome: "failed",
				reason: "e2e check two FAILED: probe gate red",
			});
		}
		const settled = await driver.getRun(projectId, runId);
		expect(settled.state).toBe("failed");

		// Adapter load + render every live view to string: the visible trail.
		const views = await loadWorkbenchViews(driver, projectId, { artifactStore: store });
		expect(views.found).toBe(true);
		driver.close();
		openServices.splice(openServices.indexOf(driver), 1);

		const overviewHtml = renderToString(
			createElement(LiveOverviewView, {
				view: views.overview,
				brief: views.brief,
				decisions: views.decisions,
				budget: views.budget,
			}),
		);
		const planHtml = renderToString(
			createElement(LivePlanView, {
				view: views.plan,
				proposals: views.proposals,
				previews: views.previews,
				sources: views.sources,
			}),
		);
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
		const panelHtml = renderToString(createElement(MutationPanel, { session, projectId }));
		const skipHtml = renderToString(createElement(SkipLink));
		const trail = [overviewHtml, planHtml, workHtml, evidenceHtml].join("\n");

		// Evidence trail end to end: real project API → accepted plan.
		expect(overviewHtml).toContain("E2E browser probe objective");
		expect(overviewHtml).toContain("E2E milestone");
		expect(overviewHtml).toMatch(/Accepted plan revision:(?:<!-- -->|\s)*1/);
		expect(planHtml).toContain("prop-e2e");
		expect(planHtml).toContain("e2e probe scope");
		expect(planHtml).toMatch(/accepted — in scope/);

		// Scripted executor with real checks → visible evidence, pass side.
		expect(evidenceHtml).toContain("c-pass");
		expect(evidenceHtml).toContain("e2e check one ok");
		expect(evidenceHtml).toContain("host:supervised-process");

		// FAILED path with no optimistic success: the failing check, the
		// failed run state, and the settle reason all render verbatim, and
		// no wording claims the trail succeeded.
		expect(workHtml).toContain(runId);
		expect(workHtml).toContain("cand-e2e-1");
		expect(workHtml).toMatch(/failed/);
		expect(workHtml).toContain("e2e check two FAILED: probe gate red");
		expect(evidenceHtml).toContain("c-fail");
		expect(evidenceHtml).toContain("e2e check two FAILED");
		for (const html of [overviewHtml, planHtml, workHtml, evidenceHtml]) {
			expect(html).not.toMatch(/succeeded|successfully/);
			expect(html).not.toContain(FIXTURE_LABEL);
		}

		// Command surface: the mutation panel names the governed actions and
		// shows no result before an acknowledgement (rendered pre-command).
		expect(panelHtml).toMatch(/accept|run|approve/i);
		expect(panelHtml).not.toMatch(/acknowledged revision/i);

		// Keyboard + responsive, statically (see header): skip link targets
		// the main landmark; log excerpts stay keyboard-scrollable named
		// regions; nothing uses positive tabindex or fixed-width styling,
		// and the read-only trail carries no interactive elements.
		expect(skipHtml).toContain('href="#workbench-main-content"');
		expect(evidenceHtml).toContain('tabindex="0"');
		expect(evidenceHtml).toMatch(/scrollable/);
		expect(trail).not.toMatch(/tabindex="[1-9]/);
		expect(trail).not.toMatch(/width:\s*\d/);
		expect(trail).not.toMatch(/<button|<form|<input/);
	});
});
