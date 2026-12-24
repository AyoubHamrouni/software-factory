import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectService } from "@engineering-runtime/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkbenchViews } from "../src/live-adapter.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDb(): string {
	const dir = mkdtempSync(join(tmpdir(), "workbench-live-adapter-"));
	tempDirs.push(dir);
	return join(dir, "runtime.sqlite");
}

async function seedLiveProject(dbPath: string, projectId: string): Promise<void> {
	const service = await ProjectService.open(dbPath);
	try {
		await service.createProject({
			commandId: `cmd-10-2-create-${projectId}`,
			expectedRevision: null,
			actor: "workbench-test",
			input: { id: projectId, objective: "Workbench live read probe" },
		});
		await service.proposeRevision({
			commandId: `cmd-10-2-propose-${projectId}`,
			expectedRevision: 1,
			actor: "workbench-test",
			projectId,
			input: {
				id: `prop-${projectId}`,
				basedOnRevision: 1,
				basedOnAcceptedPlanRevision: 0,
				rationale: "live adapter probe scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-live",
							title: "Live milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-live",
									version: 1,
									statement: "Live criterion holds",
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
			commandId: `cmd-10-2-accept-${projectId}`,
			expectedRevision: 2,
			actor: "workbench-test",
			projectId,
			proposalId: `prop-${projectId}`,
		});
	} finally {
		service.close();
	}
}

describe("workbench live read adapter (Plan 10.2)", () => {
	it("loads the four views from live ProjectService projections, data only", async () => {
		const dbPath = createTempDb();
		await seedLiveProject(dbPath, "wb-live-1");

		const service = await ProjectService.open(dbPath);
		try {
			const views = await loadWorkbenchViews(service, "wb-live-1");
			expect(views.found).toBe(true);
			expect(views.revision).toBe(3);
			expect(views.eventCount).toBe(3);

			expect(views.overview?.projectId).toBe("wb-live-1");
			expect(views.overview?.objective).toBe("Workbench live read probe");
			expect(views.plan?.projectId).toBe("wb-live-1");
			expect(views.plan?.milestones.map((m) => m.id)).toEqual(["m-live"]);
			expect(views.plan?.proposalsHistory[0]?.status).toBe("accepted");
			expect(views.work?.projectId).toBe("wb-live-1");
			expect(views.work?.taskLinks).toEqual([]);
			expect(views.evidence?.projectId).toBe("wb-live-1");
			expect(views.evidence?.criteriaEvidence).toHaveLength(1);
			// No verification runs exist: unknown evidence stays explicitly unavailable.
			expect(views.evidence?.criteriaEvidence[0]?.status).toBe("unavailable");
		} finally {
			service.close();
		}
	});

	it("restarting the UI changes no state: identical views, revision and event counts", async () => {
		const dbPath = createTempDb();
		await seedLiveProject(dbPath, "wb-live-restart");

		// First UI session.
		const first = await ProjectService.open(dbPath);
		const before = await loadWorkbenchViews(first, "wb-live-restart");
		const revisionBefore = before.revision;
		const eventsBefore = before.eventCount;
		first.close();

		// Restarted UI session over the same database.
		const second = await ProjectService.open(dbPath);
		try {
			const after = await loadWorkbenchViews(second, "wb-live-restart");
			expect(after).toEqual(before);
			expect(after.revision).toBe(revisionBefore);
			expect(after.eventCount).toBe(eventsBefore);

			// Reading through the adapter performs no writes of its own.
			const reread = await loadWorkbenchViews(second, "wb-live-restart");
			expect(reread).toEqual(after);
			const snapshot = await second.getProject("wb-live-restart");
			const events = await second.getProjectEvents("wb-live-restart");
			expect(snapshot?.aggregateRevision).toBe(revisionBefore);
			expect(events).toHaveLength(eventsBefore);
		} finally {
			second.close();
		}
	});

	it("missing projects and empty stores surface explicit unknown states, never invented data", async () => {
		const dbPath = createTempDb();
		const service = await ProjectService.open(dbPath);
		try {
			const missing = await loadWorkbenchViews(service, "wb-does-not-exist");
			expect(missing.found).toBe(false);
			expect(missing.revision).toBeUndefined();
			expect(missing.eventCount).toBe(0);
			expect(missing.overview).toBeUndefined();
			expect(missing.plan).toBeUndefined();
			expect(missing.work).toBeUndefined();
			expect(missing.evidence).toBeUndefined();
		} finally {
			service.close();
		}
	});

	it("a project with no milestones yields explicit empty views, not fabricated content", async () => {
		const dbPath = createTempDb();
		const service = await ProjectService.open(dbPath);
		try {
			await service.createProject({
				commandId: "cmd-10-2-create-bare",
				expectedRevision: null,
				actor: "workbench-test",
				input: { id: "wb-bare", objective: "Bare project" },
			});
			const views = await loadWorkbenchViews(service, "wb-bare");
			expect(views.found).toBe(true);
			expect(views.overview?.activeMilestones).toEqual([]);
			expect(views.plan?.milestones).toEqual([]);
			expect(views.work?.taskLinks).toEqual([]);
			expect(views.evidence?.criteriaEvidence).toEqual([]);
		} finally {
			service.close();
		}
	});
});
