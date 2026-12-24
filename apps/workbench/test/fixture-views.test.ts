import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FIXTURE_BOUNDARY, FIXTURE_LABEL, fixtureScenarios } from "../src/fixtures.ts";
import {
	EvidenceView,
	FixtureBanner,
	OverviewView,
	PlanView,
	WalkthroughPanel,
	WorkbenchApp,
	WorkView,
	workbenchViews,
} from "../src/views.tsx";
import { nextDecisionFinding, walkthroughSteps } from "../src/walkthrough.ts";

function render(component: (props: Record<string, never>) => React.JSX.Element): string {
	return renderToString(createElement(component, {}));
}

describe("workbench fixture prototype (Plan 10.1)", () => {
	it("exposes exactly the five required fixture states", () => {
		expect(fixtureScenarios.map((scenario) => scenario.kind).sort()).toEqual(
			["active-milestone", "budget-stop", "failed-verification", "stale-proposal", "unknown-product-impact"].sort(),
		);
	});

	it("labels every view as fixture and states the boundary", () => {
		expect(FIXTURE_LABEL).toMatch(/FIXTURE/);
		expect(FIXTURE_BOUNDARY).toMatch(/never display invented success/);
		for (const view of [OverviewView, PlanView, WorkView, EvidenceView]) {
			const html = render(view);
			expect(html).toMatch(/FIXTURE/);
		}
		expect(render(FixtureBanner)).toContain(FIXTURE_BOUNDARY);
	});

	it("overview shows the active milestone without masquerading task percent as product impact", () => {
		const html = render(OverviewView);
		expect(html).toMatch(/Active milestone/);
		expect(html).toMatch(/Product impact[^<]*unknown/);
		expect(html).toMatch(/does not measure product impact/);
	});

	it("plan shows the stale proposal with proposed/accepted/retired distinctions", () => {
		const html = render(PlanView);
		expect(html).toMatch(/Stale proposal/);
		expect(html).toMatch(/proposed/);
		expect(html).toMatch(/accepted/);
		expect(html).toMatch(/stale-version conflict recovery/);
	});

	it("work shows the budget stop with a permitted next action and no auto-run", () => {
		const html = render(WorkView);
		expect(html).toMatch(/Budget stop/);
		expect(html).toMatch(/permitted next action/);
		expect(html).not.toMatch(/auto-run/);
	});

	it("evidence shows failed verification with command/logs binding and no success claim", () => {
		const html = render(EvidenceView);
		expect(html).toMatch(/Failed verification/);
		expect(html).toMatch(/verification command/);
		expect(html).not.toMatch(/succeeded/);
		expect(html).not.toMatch(/successfully/);
	});

	it("navigates across the four required views, starting at overview", () => {
		expect(workbenchViews.map((view) => view.label)).toEqual(["Overview", "Plan", "Work", "Evidence"]);
		const html = render(WorkbenchApp);
		for (const label of ["Overview", "Plan", "Work", "Evidence"]) {
			expect(html).toContain(label);
		}
		expect(html).toMatch(/Active milestone/);
	});

	it("scripts a walkthrough that finds the next decision and traces evidence", () => {
		expect(walkthroughSteps.length).toBeGreaterThan(0);
		expect(walkthroughSteps.map((step) => step.view).sort()).toEqual(["evidence", "overview", "plan", "work"].sort());
		expect(nextDecisionFinding).toMatch(/next decision/);
		const html = render(WalkthroughPanel);
		expect(html).toContain(nextDecisionFinding);
		expect(html).toMatch(/tracing evidence/);
	});
});
