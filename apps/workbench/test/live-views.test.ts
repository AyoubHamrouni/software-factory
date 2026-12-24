import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectService } from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_LABEL } from "../src/fixtures.ts";
import { loadWorkbenchViews } from "../src/live-adapter.ts";
import { LiveEvidenceView, LiveOverviewView, LivePlanView, LiveWorkView } from "../src/live-views.tsx";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("workbench live views (Plan 10.2)", () => {
	it("renders explicit unknown states for missing data and never fixture content", () => {
		const htmls = [
			renderToString(createElement(LiveOverviewView, { view: undefined })),
			renderToString(createElement(LivePlanView, { view: undefined })),
			renderToString(createElement(LiveWorkView, { view: undefined })),
			renderToString(createElement(LiveEvidenceView, { view: undefined })),
		];
		for (const html of htmls) {
			expect(html).toMatch(/unknown/i);
			expect(html).not.toContain(FIXTURE_LABEL);
		}
		expect(htmls.join("\n")).not.toMatch(/succeeded|successfully/);
	});

	it("renders actual service data with explicit empty states, never invented success", async () => {
		const dir = mkdtempSync(join(tmpdir(), "workbench-live-views-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "runtime.sqlite");
		const service = await ProjectService.open(dbPath);
		try {
			await service.createProject({
				commandId: "cmd-10-2-views-create",
				expectedRevision: null,
				actor: "workbench-test",
				input: { id: "wb-views", objective: "Live views probe objective" },
			});
			const views = await loadWorkbenchViews(service, "wb-views");

			const overviewHtml = renderToString(createElement(LiveOverviewView, { view: views.overview }));
			expect(overviewHtml).toContain("Live views probe objective");
			expect(overviewHtml).toMatch(/No active milestones recorded/);
			expect(overviewHtml).not.toContain(FIXTURE_LABEL);

			const planHtml = renderToString(createElement(LivePlanView, { view: views.plan }));
			expect(planHtml).toMatch(/No milestones recorded/);
			expect(planHtml).not.toContain(FIXTURE_LABEL);

			const workHtml = renderToString(createElement(LiveWorkView, { view: views.work }));
			expect(workHtml).toMatch(/No linked tasks recorded/);
			expect(workHtml).not.toContain(FIXTURE_LABEL);

			const evidenceHtml = renderToString(createElement(LiveEvidenceView, { view: views.evidence }));
			expect(evidenceHtml).toMatch(/No evidence criteria recorded/);
			expect(evidenceHtml).not.toContain(FIXTURE_LABEL);
			expect(evidenceHtml).not.toMatch(/succeeded|successfully/);
		} finally {
			service.close();
		}
	});

	it("renders unavailable evidence exactly as the service reports it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "workbench-live-evidence-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "runtime.sqlite");
		const service = await ProjectService.open(dbPath);
		try {
			await service.createProject({
				commandId: "cmd-10-2-evidence-create",
				expectedRevision: null,
				actor: "workbench-test",
				input: { id: "wb-evidence", objective: "Evidence probe" },
			});
			await service.proposeRevision({
				commandId: "cmd-10-2-evidence-propose",
				expectedRevision: 1,
				actor: "workbench-test",
				projectId: "wb-evidence",
				input: {
					id: "prop-wb-evidence",
					basedOnRevision: 1,
					basedOnAcceptedPlanRevision: 0,
					rationale: "evidence probe scope",
					proposedDelta: {
						milestones: [
							{
								id: "m-ev",
								title: "Evidence milestone",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [
									{
										id: "c-ev",
										version: 1,
										statement: "Evidence criterion holds",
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
				commandId: "cmd-10-2-evidence-accept",
				expectedRevision: 2,
				actor: "workbench-test",
				projectId: "wb-evidence",
				proposalId: "prop-wb-evidence",
			});
			const views = await loadWorkbenchViews(service, "wb-evidence");
			const html = renderToString(createElement(LiveEvidenceView, { view: views.evidence }));
			expect(html).toContain("c-ev");
			expect(html).toMatch(/unavailable/);
			expect(html).not.toMatch(/succeeded|successfully/);
			expect(html).not.toContain(FIXTURE_LABEL);
		} finally {
			service.close();
		}
	});
});
