import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectService } from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_LABEL } from "../src/fixtures.ts";
import { loadWorkbenchViews } from "../src/live-adapter.ts";
import { LiveOverviewView, LivePlanView } from "../src/live-views.tsx";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDb(): string {
	const dir = mkdtempSync(join(tmpdir(), "workbench-10-3-"));
	tempDirs.push(dir);
	return join(dir, "runtime.sqlite");
}

/**
 * Seeds the Plan 10.3 probe project from live service state only.
 *
 * Revision ledger (each command bumps the aggregate revision by one):
 * 1 create (with brief) → 2 source src-docs → 3 source src-legacy →
 * 4 revoke src-legacy → 5 propose prop-stale → 6 propose prop-ship →
 * 7 accept prop-ship → 8 decision dec-ship → 9 decision dec-retire.
 *
 * prop-stale is based on accepted plan revision 0 while the accepted plan
 * revision ends at 7, so it is stale (retired): acceptance would raise a
 * revision conflict. It cites revoked src-legacy, so its impact preview is
 * ineligible. No budget allocation exists, so cost/unknown estimates stay
 * unknown (never zero).
 */
async function seedOverviewPlanProject(dbPath: string): Promise<void> {
	const service = await ProjectService.open(dbPath);
	try {
		await service.createProject({
			commandId: "cmd-10-3-create",
			expectedRevision: null,
			actor: "workbench-test",
			input: {
				id: "wb-103",
				objective: "Staged checkout completes without operator intervention",
				brief: {
					version: 1,
					objective: "Staged checkout completes without operator intervention",
					desiredOutcome: "A shopper completes checkout in staging with no operator help",
					constraints: ["Runs offline only"],
					nonGoals: ["No mobile client"],
					unresolvedAssumptions: ["Staging mirrors production"],
					proposer: "workbench-test",
					createdAt: "2026-09-24T00:00:00.000Z",
				},
			},
		});
		await service.recordSourceReference({
			commandId: "cmd-10-3-src-docs",
			expectedRevision: 1,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "src-docs",
				uri: "https://example.invalid/checkout-spec",
				digest: "spec-digest-001",
				provenance: "spec-repo",
				accessScope: "read",
			},
		});
		await service.recordSourceReference({
			commandId: "cmd-10-3-src-legacy",
			expectedRevision: 2,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "src-legacy",
				uri: "https://example.invalid/legacy-notes",
				digest: "legacy-digest-002",
				provenance: "wiki-archive",
				accessScope: "read",
			},
		});
		await service.revokeSourceReference({
			commandId: "cmd-10-3-revoke-legacy",
			expectedRevision: 3,
			actor: "workbench-test",
			projectId: "wb-103",
			sourceId: "src-legacy",
			reason: "Superseded by the checkout spec",
		});
		await service.proposeRevision({
			commandId: "cmd-10-3-propose-stale",
			expectedRevision: 4,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "prop-stale",
				basedOnRevision: 4,
				basedOnAcceptedPlanRevision: 0,
				rationale: "Add the checkout milestone behind the spec sources",
				proposedDelta: {
					milestones: [
						{
							id: "m-checkout",
							title: "Checkout milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-pay",
									version: 1,
									statement: "Payment is captured exactly once",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
							budgetAllocation: { currency: "USD", amount: 450, tokens: 1200 },
						},
					],
					sourceReferences: ["src-docs", "src-legacy"],
				},
				estimates: { totalTokens: 1200, totalCost: 450 },
			},
		});
		await service.proposeRevision({
			commandId: "cmd-10-3-propose-ship",
			expectedRevision: 5,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "prop-ship",
				basedOnRevision: 5,
				basedOnAcceptedPlanRevision: 0,
				rationale: "Ship the gated milestone first; checkout follows after rebase",
				proposedDelta: {
					milestones: [
						{
							id: "m-ship",
							title: "Ship milestone",
							acceptedScopeRevision: 0,
							lifecycle: "blocked",
							dependencies: [],
							criteria: [
								{
									id: "c-ship",
									version: 1,
									statement: "Release gate signs the staged build",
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
			commandId: "cmd-10-3-accept-ship",
			expectedRevision: 6,
			actor: "workbench-test",
			projectId: "wb-103",
			proposalId: "prop-ship",
		});
		await service.recordDecision({
			commandId: "cmd-10-3-dec-ship",
			expectedRevision: 7,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "dec-ship",
				action: "accepted",
				reason: "Ship milestone deltas reviewed against the staging runs",
			},
		});
		await service.recordDecision({
			commandId: "cmd-10-3-dec-retire",
			expectedRevision: 8,
			actor: "workbench-test",
			projectId: "wb-103",
			input: {
				id: "dec-retire",
				action: "rejected",
				reason: "Retire the legacy checkout experiment; superseded by m-ship",
			},
		});
	} finally {
		service.close();
	}
}

describe("workbench Overview and Plan live views (Plan 10.3)", () => {
	it("adapter carries brief, decisions, sources, proposals, budget, and previews from live state", async () => {
		const dbPath = createTempDb();
		await seedOverviewPlanProject(dbPath);

		const service = await ProjectService.open(dbPath);
		try {
			const views = await loadWorkbenchViews(service, "wb-103");
			expect(views.found).toBe(true);

			// Brief / next useful result.
			expect(views.brief?.desiredOutcome).toBe("A shopper completes checkout in staging with no operator help");
			expect(views.brief?.constraints).toEqual(["Runs offline only"]);

			// Decisions.
			expect(views.decisions.map((d) => d.id).sort()).toEqual(["dec-retire", "dec-ship"]);

			// Sources with revocation intact.
			expect(views.sources.map((s) => s.id).sort()).toEqual(["src-docs", "src-legacy"]);
			expect(views.sources.find((s) => s.id === "src-legacy")?.revoked).toBe(true);
			expect(views.sources.find((s) => s.id === "src-docs")?.revoked).toBe(false);

			// Full proposals (rationale, delta, estimates) beyond the plan projection.
			expect(views.proposals.map((p) => p.id).sort()).toEqual(["prop-ship", "prop-stale"]);
			expect(views.proposals.find((p) => p.id === "prop-stale")?.rationale).toContain("checkout milestone");

			// No budget allocation: unknown costs stay unknown, never zero.
			expect(views.budget?.allocationMinor).toBeNull();
			expect(views.budget?.availableMinor).toBeNull();

			// Impact previews keyed by proposal id.
			expect(Object.keys(views.previews).sort()).toEqual(["prop-ship", "prop-stale"]);
			const stalePreview = views.previews["prop-stale"];
			expect(stalePreview.basedOnRevision).toBeLessThan(stalePreview.currentRevision);
			expect(stalePreview.proposalEligible).toBe(false);
			expect(stalePreview.revokedSourceIds).toContain("src-legacy");
			expect(views.previews["prop-ship"].proposalEligible).toBe(true);
		} finally {
			service.close();
		}
	});

	it("missing projects surface explicit unknown states across the new adapter fields", async () => {
		const dbPath = createTempDb();
		const service = await ProjectService.open(dbPath);
		try {
			const missing = await loadWorkbenchViews(service, "wb-103-does-not-exist");
			expect(missing.found).toBe(false);
			expect(missing.brief).toBeUndefined();
			expect(missing.decisions).toEqual([]);
			expect(missing.sources).toEqual([]);
			expect(missing.proposals).toEqual([]);
			expect(missing.budget).toBeUndefined();
			expect(missing.previews).toEqual({});
		} finally {
			service.close();
		}
	});

	it("Overview renders objective, accepted scope, next useful result, decisions, estimates, and blockers", async () => {
		const dbPath = createTempDb();
		await seedOverviewPlanProject(dbPath);

		const service = await ProjectService.open(dbPath);
		try {
			const views = await loadWorkbenchViews(service, "wb-103");
			const html = renderToString(
				createElement(LiveOverviewView, {
					view: views.overview,
					brief: views.brief,
					decisions: views.decisions,
					budget: views.budget,
				}),
			);

			// Objective and next useful result from live state.
			expect(html).toContain("Staged checkout completes without operator intervention");
			expect(html).toContain("A shopper completes checkout in staging with no operator help");
			// Accepted scope boundaries from the live brief.
			expect(html).toContain("Runs offline only");
			expect(html).toContain("No mobile client");
			expect(html).toContain("Ship milestone");
			// Important decisions with rationale.
			expect(html).toContain("Ship milestone deltas reviewed against the staging runs");
			expect(html).toContain("Retire the legacy checkout experiment");
			// Unknown costs render as unknown, never zero.
			expect(html).toMatch(/unknown/i);
			expect(html).not.toMatch(/Spent 0|spent 0|\$0/);
			// Live blocker from the blocked milestone.
			expect(html).toContain("Ship milestone");
			expect(html).toMatch(/block/i);
			// Never fixture content.
			expect(html).not.toContain(FIXTURE_LABEL);
		} finally {
			service.close();
		}
	});

	it("Overview never presents a task-completion share as product impact", async () => {
		const dbPath = createTempDb();
		await seedOverviewPlanProject(dbPath);

		const service = await ProjectService.open(dbPath);
		try {
			const views = await loadWorkbenchViews(service, "wb-103");
			const html = renderToString(
				createElement(LiveOverviewView, {
					view: views.overview,
					brief: views.brief,
					decisions: views.decisions,
					budget: views.budget,
				}),
			);
			// A share of tasks completed cannot masquerade as product impact:
			// no completion-share representation may appear at all.
			expect(html).not.toMatch(/%/);
			expect(html).not.toMatch(/percent/i);
		} finally {
			service.close();
		}
	});

	it("Plan renders proposal states, rationale, sources, reviewable deltas, and stale recovery", async () => {
		const dbPath = createTempDb();
		await seedOverviewPlanProject(dbPath);

		const service = await ProjectService.open(dbPath);
		try {
			const views = await loadWorkbenchViews(service, "wb-103");
			const html = renderToString(
				createElement(LivePlanView, {
					view: views.plan,
					proposals: views.proposals,
					previews: views.previews,
					sources: views.sources,
				}),
			);

			// Proposed / accepted / retired distinctions.
			expect(html).toContain("prop-ship");
			expect(html).toContain("prop-stale");
			expect(html).toMatch(/accepted/);
			expect(html).toMatch(/proposed/);
			expect(html).toMatch(/retired/);
			// Rationale and proposer from live proposals.
			expect(html).toContain("Add the checkout milestone behind the spec sources");
			expect(html).toContain("workbench-test");
			// Sources with revocation surfaced.
			expect(html).toContain("src-docs");
			expect(html).toContain("src-legacy");
			expect(html).toMatch(/revoked/);
			expect(html).toContain("Superseded by the checkout spec");
			// Reviewable deltas: added milestone, criterion statement, budget figures.
			expect(html).toContain("m-checkout");
			expect(html).toContain("Payment is captured exactly once");
			expect(html).toContain("1200");
			// Deterministic versus uncertain impact stay labeled as such.
			expect(html).toMatch(/deterministic/i);
			// Stale-version conflict with a recovery path, not just error text.
			expect(html).toMatch(/stale/i);
			expect(html).toMatch(/re-preview|rebase/i);
			expect(html).toMatch(/CAS|conflict/i);
			// Unknown estimates render as unknown (prop-ship carries no estimates).
			expect(html).toMatch(/unknown/i);
			// Never fixture content, never a completion share as impact.
			expect(html).not.toContain(FIXTURE_LABEL);
			expect(html).not.toMatch(/%/);
			expect(html).not.toMatch(/percent/i);
		} finally {
			service.close();
		}
	});

	it("Overview and Plan render explicit unknown states when live data is absent", () => {
		const overviewHtml = renderToString(createElement(LiveOverviewView, { view: undefined }));
		expect(overviewHtml).toMatch(/unknown/i);
		expect(overviewHtml).not.toContain(FIXTURE_LABEL);

		const planHtml = renderToString(createElement(LivePlanView, { view: undefined }));
		expect(planHtml).toMatch(/unknown/i);
		expect(planHtml).not.toContain(FIXTURE_LABEL);
	});
});
