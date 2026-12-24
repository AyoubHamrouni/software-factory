import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assessObservationEligibility,
	buildObservationProjection,
	correctObservation,
	type ObservationInput,
	rebuildObservationProjections,
	recordObservation,
} from "../src/project/observations.ts";
import { ProjectService } from "../src/project/service.ts";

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
	const root = mkdtempSync(join(tmpdir(), "project-observations-test-"));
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
		commandId: `cmd-obs-create-${projectId}`,
		expectedRevision: null,
		actor: "tester",
		input: { id: projectId, objective: `observation test ${projectId}` },
	});
}

describe("Observation lifecycle (Plan 11, slice 11.4)", () => {
	describe("record: full Observation contract shape", () => {
		it("records an observation carrying every contract field verbatim", async () => {
			const service = await openService();
			await setupProject(service, "obs-1");
			const recorded = await recordObservation({
				commandId: "cmd-obs-record-1",
				actor: "tester",
				projectId: "obs-1",
				projectStore: service.store,
				observation: {
					source: "user-interview-7",
					collector: "field-team",
					collectedAt: "2026-09-01T10:00:00.000Z",
					window: "2026-08-25/2026-09-01",
					subject: "checkout-flow",
					cohort: "beta-cohort-3",
					criterionId: "c-latency",
					method: "moderated usability session with timed task completion",
					artifactRef: "artifact:session-recording-7",
					limitations: ["n=5 participants", "lab network, not production"],
					accessScope: "project-local",
					provenance: "manual-entry",
					result: "unknown",
				},
			});
			expect(recorded.observation.source).toBe("user-interview-7");
			expect(recorded.observation.method).toBe("moderated usability session with timed task completion");
			expect(recorded.observation.window).toBe("2026-08-25/2026-09-01");
			expect(recorded.observation.limitations).toEqual(["n=5 participants", "lab network, not production"]);
		});
	});

	function manualEntry(): ObservationInput {
		return {
			source: "field-notes-3",
			collector: "field-team",
			collectedAt: "2026-09-01T10:00:00.000Z",
			window: "2026-08-25/2026-09-01",
			subject: "checkout-flow",
			method: "direct timing with stopwatch",
			limitations: ["single observer"],
			accessScope: "project-local",
			provenance: "manual-entry",
			result: "unknown",
		};
	}

	describe("correction: supersede with history preserved", () => {
		it("appends a correction row and marks the prior row superseded without editing it", async () => {
			const service = await openService();
			await setupProject(service, "obs-2");
			const first = await recordObservation({
				commandId: "cmd-obs-correct-1",
				actor: "tester",
				projectId: "obs-2",
				projectStore: service.store,
				observation: { ...manualEntry(), result: "42s median" },
			});
			const corrected = await correctObservation({
				commandId: "cmd-obs-correct-2",
				actor: "tester",
				projectId: "obs-2",
				projectStore: service.store,
				observationId: first.observationId,
				observation: { ...manualEntry(), result: "38s median" },
			});
			expect(corrected.observation.supersedes).toBe(first.observationId);
			expect(corrected.observation.result).toBe("38s median");

			// History preserved: the prior row still carries its original result.
			const priorRow = service.store.getObservationRow(first.observationId)!;
			const prior = JSON.parse(priorRow.observationJson) as { result: string };
			expect(prior.result).toBe("42s median");
			expect(priorRow.supersededBy).toBe(corrected.observationId);
		});
	});

	describe("source revocation cascades to derived eligibility", () => {
		it("marks observations citing a revoked source as derived-ineligible", async () => {
			const service = await openService();
			await setupProject(service, "obs-3");
			let current = (await service.getProject("obs-3"))!;
			const sourceOutcome = await service.recordSourceReference({
				commandId: "cmd-obs-src-1",
				expectedRevision: current.aggregateRevision,
				actor: "tester",
				projectId: "obs-3",
				input: {
					id: "src-interview",
					uri: "file://interviews/7.md",
					content: "interview notes",
					provenance: "field-team",
					accessScope: "project-local",
				},
			});
			const sourceId = sourceOutcome.result.id;
			const recorded = await recordObservation({
				commandId: "cmd-obs-revoke-1",
				actor: "tester",
				projectId: "obs-3",
				projectStore: service.store,
				observation: { ...manualEntry(), sourceIds: [sourceId], provenance: "testimony" },
			});
			const before = assessObservationEligibility({
				projectStore: service.store,
				projectId: "obs-3",
				observationId: recorded.observationId,
			});
			expect(before.eligible).toBe(true);

			current = (await service.getProject("obs-3"))!;
			await service.revokeSourceReference({
				commandId: "cmd-obs-src-revoke-1",
				expectedRevision: current.aggregateRevision,
				actor: "tester",
				projectId: "obs-3",
				sourceId,
				reason: "consent withdrawn",
			});
			const after = assessObservationEligibility({
				projectStore: service.store,
				projectId: "obs-3",
				observationId: recorded.observationId,
			});
			expect(after.eligible).toBe(false);
			expect(after.revokedSourceIds).toEqual([sourceId]);
		});

		it("invalidates the warm projection cache on revoke without a rebuild", async () => {
			const service = await openService();
			await setupProject(service, "obs-3-cache");
			let current = (await service.getProject("obs-3-cache"))!;
			const sourceOutcome = await service.recordSourceReference({
				commandId: "cmd-obs-cache-src-1",
				expectedRevision: current.aggregateRevision,
				actor: "tester",
				projectId: "obs-3-cache",
				input: {
					id: "src-cache-interview",
					uri: "file://interviews/cache.md",
					content: "interview notes",
					provenance: "field-team",
					accessScope: "project-local",
				},
			});
			const sourceId = sourceOutcome.result.id;
			await recordObservation({
				commandId: "cmd-obs-cache-record-1",
				actor: "tester",
				projectId: "obs-3-cache",
				projectStore: service.store,
				observation: { ...manualEntry(), sourceIds: [sourceId], provenance: "testimony" },
			});
			// Warm the process-local projection cache while the source is still valid.
			const warm = buildObservationProjection({ projectStore: service.store, projectId: "obs-3-cache" });
			expect(warm.eligible).toHaveLength(1);

			current = (await service.getProject("obs-3-cache"))!;
			await service.revokeSourceReference({
				commandId: "cmd-obs-cache-src-revoke-1",
				expectedRevision: current.aggregateRevision,
				actor: "tester",
				projectId: "obs-3-cache",
				sourceId,
				reason: "consent withdrawn",
			});
			// Same process, no rebuild: the cached projection must reflect the revocation.
			const reread = buildObservationProjection({ projectStore: service.store, projectId: "obs-3-cache" });
			expect(reread.eligible).toHaveLength(0);
		});
	});

	describe("projection rebuild is discard-safe", () => {
		it("rebuilds identical projections from durable rows", async () => {
			const service = await openService();
			await setupProject(service, "obs-4");
			await recordObservation({
				commandId: "cmd-obs-rebuild-1",
				actor: "tester",
				projectId: "obs-4",
				projectStore: service.store,
				observation: { ...manualEntry(), suggestions: ["consider a follow-up study"] },
			});
			const before = buildObservationProjection({ projectStore: service.store, projectId: "obs-4" });
			const rebuilt = rebuildObservationProjections({ projectStore: service.store, projectId: "obs-4" });
			const strip = (value: unknown): unknown =>
				JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === "builtAt" ? "builtAt" : v)));
			expect(strip(rebuilt)).toEqual(strip(before));
			expect(rebuilt.active).toHaveLength(1);
			expect(rebuilt.suggestions).toEqual(["consider a follow-up study"]);
		});
	});

	describe("unknown stays unknown across restart", () => {
		it("reopening the database preserves unknown results and empty state", async () => {
			const root = makeRoot();
			const dbPath = join(root, "runtime.sqlite");
			const first = await ProjectService.open(dbPath);
			services.push(first);
			await setupProject(first, "obs-5");
			const recorded = await recordObservation({
				commandId: "cmd-obs-restart-1",
				actor: "tester",
				projectId: "obs-5",
				projectStore: first.store,
				observation: manualEntry(),
			});
			expect(recorded.observation.result).toBe("unknown");
			first.close();
			services.splice(services.indexOf(first), 1);

			const second = await ProjectService.open(dbPath);
			services.push(second);
			const projection = buildObservationProjection({ projectStore: second.store, projectId: "obs-5" });
			expect(projection.active).toHaveLength(1);
			expect(projection.active[0]?.result).toBe("unknown");
			expect(projection.active[0]?.id).toBe(recorded.observationId);
			const missing = buildObservationProjection({ projectStore: second.store, projectId: "obs-5-absent" });
			expect(missing.active).toEqual([]);
		});
	});

	describe("learnings are suggestions only", () => {
		it("observing creates no proposals, decisions, approvals, or instruction changes", async () => {
			const service = await openService();
			await setupProject(service, "obs-6");
			const snapshotSurface = async () => {
				const project = (await service.getProject("obs-6"))!;
				return {
					proposals: structuredClone(project.proposals),
					decisions: structuredClone(project.decisions),
					approvals: structuredClone(project.approvals ?? {}),
					policyReference: project.policyReference,
					milestones: structuredClone(project.milestones),
					brief: structuredClone(project.brief),
					sources: structuredClone(project.sources),
					taskLinks: structuredClone(project.taskLinks),
					runs: structuredClone(await service.getVerificationRuns("obs-6")),
					budget: structuredClone(await service.getBudgetView("obs-6")),
				};
			};
			const before = await snapshotSurface();
			const recorded = await recordObservation({
				commandId: "cmd-obs-suggest-1",
				actor: "tester",
				projectId: "obs-6",
				projectStore: service.store,
				observation: { ...manualEntry(), suggestions: ["ship the new checkout flow"] },
			});
			await correctObservation({
				commandId: "cmd-obs-suggest-2",
				actor: "tester",
				projectId: "obs-6",
				projectStore: service.store,
				observationId: recorded.observationId,
				observation: { ...manualEntry(), suggestions: ["ship the new checkout flow"] },
			});
			rebuildObservationProjections({ projectStore: service.store, projectId: "obs-6" });
			const after = await snapshotSurface();
			// Full mutable Project surface is unchanged by observe/correct/rebuild:
			// observations write only the observation ledger (separate table +
			// derived projection), never proposals/decisions/approvals, the
			// opaque creation-time policyReference, milestones, brief, sources,
			// task links, verification runs, or budget state.
			// (There is no separate mutable policy/instruction store — only the
			// opaque `policyReference` above — so this snapshot covers
			// constraint-4's full "policy/instruction" surface.)
			expect(after.proposals).toEqual(before.proposals);
			expect(after.decisions).toEqual(before.decisions);
			expect(after.approvals).toEqual(before.approvals);
			expect(after.policyReference).toEqual(before.policyReference);
			expect(after.milestones).toEqual(before.milestones);
			expect(after.brief).toEqual(before.brief);
			expect(after.sources).toEqual(before.sources);
			expect(after.taskLinks).toEqual(before.taskLinks);
			expect(after.runs).toEqual(before.runs);
			expect(after.budget).toEqual(before.budget);
			const projection = buildObservationProjection({ projectStore: service.store, projectId: "obs-6" });
			expect(projection.suggestions).toEqual(["ship the new checkout flow"]);
		});
	});

	describe("mutation envelope and idempotency", () => {
		it("replays identical commands and refuses payload reuse", async () => {
			const service = await openService();
			await setupProject(service, "obs-8");
			const input = {
				commandId: "cmd-obs-idem-1",
				actor: "tester",
				projectId: "obs-8",
				projectStore: service.store,
				observation: manualEntry(),
			};
			const first = await recordObservation(input);
			const replay = await recordObservation(input);
			expect(replay.observationId).toBe(first.observationId);
			await expect(
				recordObservation({ ...input, observation: { ...manualEntry(), result: "different" } }),
			).rejects.toThrow(/already executed with different payload/);
		});
	});

	describe("provenance distinguishes testimony from manual entry", () => {
		it("retains testimony vs manual-entry provenance verbatim", async () => {
			const service = await openService();
			await setupProject(service, "obs-7");
			const testimony = await recordObservation({
				commandId: "cmd-obs-prov-1",
				actor: "tester",
				projectId: "obs-7",
				projectStore: service.store,
				observation: { ...manualEntry(), provenance: "testimony", source: "imported-feedback-9" },
			});
			const manual = await recordObservation({
				commandId: "cmd-obs-prov-2",
				actor: "tester",
				projectId: "obs-7",
				projectStore: service.store,
				observation: { ...manualEntry(), provenance: "manual-entry" },
			});
			expect(testimony.observation.provenance).toBe("testimony");
			expect(manual.observation.provenance).toBe("manual-entry");
			const projection = buildObservationProjection({ projectStore: service.store, projectId: "obs-7" });
			const byId = new Map(projection.active.map((o) => [o.id, o.provenance]));
			expect(byId.get(testimony.observationId)).toBe("testimony");
			expect(byId.get(manual.observationId)).toBe("manual-entry");
		});
	});
});
