/**
 * Plan 10.5 — workbench mutation UI handlers against the REAL server.
 *
 * No mocks: every test below starts a real loopback project server over a
 * real temp ProjectService database and drives the UI command client
 * (`../src/commands.ts`) through accept, run, pause/resume/cancel, and
 * approve/deny. Retries reuse the command ID; changed payloads are
 * rejected; results surface only from authoritative acknowledgements.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectService } from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectServer, type ProjectServer } from "../../cli/src/project-server/server.ts";
import {
	acceptEnvelope,
	approveEnvelope,
	type CommandEnvelope,
	cancelEnvelope,
	createCommandId,
	denyEnvelope,
	observeEnvelope,
	openOwnerSession,
	pauseEnvelope,
	resumeEnvelope,
	runEnvelope,
	sendProjectCommand,
	type WorkbenchSession,
} from "../src/commands.ts";
import { MutationPanel } from "../src/mutation-views.tsx";

const tempDirs: string[] = [];
const servers: ProjectServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close();
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "workbench-mutations-10-5-"));
	tempDirs.push(dir);
	return dir;
}

async function seedDatabase(dbPath: string, projectId: string): Promise<void> {
	const service = await ProjectService.open(dbPath);
	try {
		await service.createProject({
			commandId: `cmd-wb-create-${projectId}`,
			expectedRevision: null,
			actor: "workbench-test",
			input: { id: projectId, objective: "10.5 workbench mutation probe" },
		});
		await service.proposeRevision({
			commandId: `cmd-wb-propose-${projectId}`,
			expectedRevision: 1,
			actor: "workbench-test",
			projectId,
			input: {
				id: `prop-${projectId}`,
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 0,
				rationale: "workbench mutation probe scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-run",
							title: "Runnable milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-run",
									version: 1,
									statement: "Runnable criterion holds",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		await service.acceptRevision({
			commandId: `cmd-wb-accept-${projectId}`,
			expectedRevision: 2,
			actor: "workbench-test",
			projectId,
			proposalId: `prop-${projectId}`,
		});
		await service.linkTask({
			commandId: `cmd-wb-link-${projectId}`,
			expectedRevision: 3,
			actor: "workbench-test",
			projectId,
			milestoneId: "m-run",
			taskInput: { objective: "workbench mutation probe task", workspaceCwd: "/workspace" },
			declaredDependencies: [],
		});
	} finally {
		service.close();
	}
}

async function startHandles(projectId = "wb-mutations"): Promise<{
	server: ProjectServer;
	session: WorkbenchSession;
	projectId: string;
	dbPath: string;
}> {
	const root = createTempRoot();
	const dbPath = join(root, "runtime.sqlite");
	await seedDatabase(dbPath, projectId);
	const server = await createProjectServer({
		databasePath: dbPath,
		actor: "workbench-test-owner",
		artifactDir: join(root, "artifacts"),
	});
	servers.push(server);
	const session = await openOwnerSession(server.origin, server.handshakeCode);
	return { server, session, projectId, dbPath };
}

async function readView(
	server: ProjectServer,
	session: WorkbenchSession,
	projectId: string,
): Promise<{ revision: number }> {
	const res = await fetch(`${server.origin}/api/projects/${projectId}/view`, {
		headers: session.cookie ? { cookie: session.cookie } : {},
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { revision: number };
}

describe("workbench mutation client: interactions through the command route (10.5 + 11.4 observe)", () => {
	it("accepts a revision through the UI envelope with CAS", async () => {
		const root = createTempRoot();
		const dbPath = join(root, "runtime.sqlite");
		const projectId = "wb-accept";
		const setup = await ProjectService.open(dbPath);
		try {
			await setup.createProject({
				commandId: "cmd-wb-accept-create",
				expectedRevision: null,
				actor: "workbench-test",
				input: { id: projectId, objective: "accept probe" },
			});
			await setup.proposeRevision({
				commandId: "cmd-wb-accept-propose",
				expectedRevision: 1,
				actor: "workbench-test",
				projectId,
				input: {
					id: "prop-accept",
					basedOnRevision: 1,
					basedOnAcceptedPlanRevision: 0,
					rationale: "accept probe scope",
					proposedDelta: {
						milestones: [
							{
								id: "m-accept",
								title: "Accept milestone",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [
									{
										id: "c-accept",
										version: 1,
										statement: "Accept criterion holds",
										evidenceClass: "functional-check",
										requiredAt: "completion",
									},
								],
							},
						],
					},
				},
			});
		} finally {
			setup.close();
		}
		const server = await createProjectServer({
			databasePath: dbPath,
			actor: "workbench-test-owner",
			artifactDir: join(root, "artifacts"),
		});
		servers.push(server);
		const session = await openOwnerSession(server.origin, server.handshakeCode);
		const ack = await sendProjectCommand(session, projectId, acceptEnvelope("cmd-wb-ui-accept", 2, "prop-accept"));
		expect(ack.revision).toBe(3);
		expect(ack.eventIds.length).toBeGreaterThan(0);
		expect(ack.commandId).toBe("cmd-wb-ui-accept");
	});

	it("runs, pauses, resumes, and cancels a milestone through UI envelopes", async () => {
		const { server, session, projectId } = await startHandles();
		const before = await readView(server, session, projectId);

		const started = await sendProjectCommand(
			session,
			projectId,
			runEnvelope(createCommandId(), before.revision, "m-run"),
		);
		const runId = (started.result as { id: string }).id;
		expect(typeof runId).toBe("string");

		const paused = await sendProjectCommand(
			session,
			projectId,
			pauseEnvelope(createCommandId(), started.revision, runId),
		);
		expect((paused.result as { state: string }).state).toBe("paused");

		const resumed = await sendProjectCommand(
			session,
			projectId,
			resumeEnvelope(createCommandId(), paused.revision, runId),
		);
		expect(resumed.revision).toBeGreaterThan(paused.revision);

		const cancelled = await sendProjectCommand(
			session,
			projectId,
			cancelEnvelope(createCommandId(), resumed.revision, runId, "probe complete"),
		);
		expect((cancelled.result as { state: string }).state).toBe("cancelled");
		const after = await readView(server, session, projectId);
		expect(after.revision).toBe(cancelled.revision);
	});

	it("records approve and deny decisions through UI envelopes", async () => {
		const handles = await startHandles("wb-approvals");
		const view = await readView(handles.server, handles.session, handles.projectId);
		const approved = await sendProjectCommand(
			handles.session,
			handles.projectId,
			approveEnvelope(createCommandId(), view.revision, "sha256:wb-approve-op", ["run-checks"], "probe approval", 1),
		);
		expect(approved.eventIds.length).toBeGreaterThan(0);
		const denied = await sendProjectCommand(
			handles.session,
			handles.projectId,
			denyEnvelope(createCommandId(), approved.revision, "sha256:wb-deny-op", ["run-checks"], "probe denial", 1),
		);
		expect(denied.revision).toBeGreaterThan(approved.revision);
	});

	it("reuses a command ID on retry with a byte-identical acknowledgement and no new events", async () => {
		const { server, session, projectId } = await startHandles();
		const view = await readView(server, session, projectId);
		const envelope = runEnvelope("cmd-wb-retry", view.revision, "m-run");
		const first = await sendProjectCommand(session, projectId, envelope);
		const eventsBefore = await readView(server, session, projectId);
		const second = await sendProjectCommand(session, projectId, envelope);
		expect(second).toEqual(first);
		const eventsAfter = await readView(server, session, projectId);
		expect(eventsAfter.revision).toBe(eventsBefore.revision);
	});

	it("surfaces changed-payload command-ID reuse as a conflict, never a result", async () => {
		const { server, session, projectId } = await startHandles();
		const view = await readView(server, session, projectId);
		const first = await sendProjectCommand(session, projectId, runEnvelope("cmd-wb-consent", view.revision, "m-run"));
		const reuse: CommandEnvelope = {
			commandId: "cmd-wb-consent",
			expectedRevision: first.revision,
			kind: "run",
			input: { milestoneId: "m-run", candidateBase: "different-base" },
		};
		await expect(sendProjectCommand(session, projectId, reuse)).rejects.toMatchObject({
			name: "CommandFailedError",
			status: 409,
		});
	});

	it("renders results only after authoritative acknowledgement", async () => {
		const { server, session, projectId } = await startHandles();
		// The panel's initial render names the actions but shows no result:
		// nothing is shown before the server acknowledges.
		const initial = renderToString(createElement(MutationPanel, { session, projectId }));
		expect(initial).toMatch(/accept|run|approve/i);
		expect(initial).not.toMatch(/acknowledged revision/i);
		const view = await readView(server, session, projectId);
		const ack = await sendProjectCommand(session, projectId, runEnvelope(createCommandId(), view.revision, "m-run"));
		expect(ack.eventIds.length).toBeGreaterThan(0);
		const confirmed = await readView(server, session, projectId);
		expect(confirmed.revision).toBe(ack.revision);
	});

	it("records an observation through the UI observe envelope with idempotent retry", async () => {
		const { server, session, projectId, dbPath } = await startHandles("wb-observe");
		const view = await readView(server, session, projectId);
		const observation = {
			source: "user-interview-7",
			collector: "field-team",
			collectedAt: "2026-09-01T10:00:00.000Z",
			window: "2026-08-25/2026-09-01",
			subject: "checkout-flow",
			method: "moderated usability session",
			limitations: ["n=5 participants"],
			accessScope: "project-local",
			provenance: "manual-entry",
			result: "unknown",
		};
		const envelope = observeEnvelope("cmd-wb-observe", view.revision, observation);
		const ack = await sendProjectCommand(session, projectId, envelope);
		expect(ack.commandId).toBe("cmd-wb-observe");
		expect(ack.eventIds).toEqual([]);
		const recorded = (ack.result as { observationId: string }).observationId;
		expect(typeof recorded).toBe("string");

		// Retry reuses the command ID: byte-identical acknowledgement, no second row.
		const replay = await sendProjectCommand(session, projectId, envelope);
		expect(replay).toEqual(ack);

		// Changed payload under the same command ID is a conflict, never a result.
		const reuse: CommandEnvelope = {
			commandId: "cmd-wb-observe",
			expectedRevision: ack.revision,
			kind: "observe",
			input: { observation: { ...observation, result: "different" } },
		};
		await expect(sendProjectCommand(session, projectId, reuse)).rejects.toMatchObject({
			name: "CommandFailedError",
			status: 409,
		});

		// The recorded observation is durable and reads back through the service path.
		const service = await ProjectService.open(dbPath);
		try {
			const rows = await service.listObservations(projectId);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.id).toBe(recorded);
			expect(rows[0]?.method).toBe("moderated usability session");
		} finally {
			service.close();
		}
	});
});
