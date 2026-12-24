/**
 * Fixture views for the Plan 10.1 early interaction prototype.
 *
 * BOUNDARY: every view below renders labeled fixture content only. These
 * components are never presentable as real project state. Shipped workbench
 * views (Plan 10.2+) require actual services and can never display
 * invented success. No live provider calls; no server wiring in this slice.
 */

import { useState } from "react";
import { MAIN_CONTENT_ID, SkipLink } from "./accessibility.tsx";
import type { FixtureScenario } from "./fixtures.ts";
import { FIXTURE_BOUNDARY, FIXTURE_LABEL, fixtureScenarios } from "./fixtures.ts";
import { nextDecisionFinding, walkthroughSteps } from "./walkthrough.ts";

export function FixtureBanner(): React.JSX.Element {
	return (
		<section aria-label="Fixture notice">
			<strong>{FIXTURE_LABEL}</strong> — {FIXTURE_BOUNDARY}
		</section>
	);
}

function ScenarioSection({ scenario }: { scenario: FixtureScenario }): React.JSX.Element {
	return (
		<section aria-label={scenario.title}>
			<h3>
				{FIXTURE_LABEL}: {scenario.title}
			</h3>
			<p>{scenario.summary}</p>
			<p>Next decision: {scenario.nextDecision}</p>
			<ul>
				{scenario.evidence.map((ref) => (
					<li key={ref.label}>
						<strong>{ref.label}</strong>: {ref.detail}
					</li>
				))}
			</ul>
		</section>
	);
}

function scenarioById(id: string): FixtureScenario {
	const scenario = fixtureScenarios.find((entry) => entry.id === id);
	if (!scenario) throw new Error(`Unknown fixture scenario: ${id}`);
	return scenario;
}

export function OverviewView(): React.JSX.Element {
	return (
		<main>
			<FixtureBanner />
			<h2>Overview ({FIXTURE_LABEL})</h2>
			<ScenarioSection scenario={scenarioById("fixture-active-milestone")} />
			<ScenarioSection scenario={scenarioById("fixture-unknown-product-impact")} />
		</main>
	);
}

export function PlanView(): React.JSX.Element {
	return (
		<main>
			<FixtureBanner />
			<h2>Plan ({FIXTURE_LABEL})</h2>
			<p>
				Scope states stay distinct: proposed is not accepted, accepted is not retired. A percent of tasks completed
				cannot masquerade as product impact.
			</p>
			<ScenarioSection scenario={scenarioById("fixture-stale-proposal")} />
		</main>
	);
}

export function WorkView(): React.JSX.Element {
	return (
		<main>
			<FixtureBanner />
			<h2>Work ({FIXTURE_LABEL})</h2>
			<p>
				The permitted next action is to request approval from the gate. The paused run does not resume on its own.
			</p>
			<ScenarioSection scenario={scenarioById("fixture-budget-stop")} />
		</main>
	);
}

export function EvidenceView(): React.JSX.Element {
	return (
		<main>
			<FixtureBanner />
			<h2>Evidence ({FIXTURE_LABEL})</h2>
			<p>
				Tracing evidence means following each claim back to its bound artifact. Failed checks are shown as failed.
			</p>
			<ScenarioSection scenario={scenarioById("fixture-failed-verification")} />
		</main>
	);
}

export function WalkthroughPanel(): React.JSX.Element {
	return (
		<section aria-label="Scripted walkthrough">
			<h2>Scripted walkthrough ({FIXTURE_LABEL})</h2>
			<p>
				Finding the next decision, then tracing evidence across the four views. Usability is not inferred from
				screenshots alone; see the dated evidence record.
			</p>
			<ol>
				{walkthroughSteps.map((step) => (
					<li key={step.order}>
						<strong>
							{step.order}. {step.view}
						</strong>
						: {step.action} Finding: {step.finding}
					</li>
				))}
			</ol>
			<p>{nextDecisionFinding}</p>
		</section>
	);
}

export interface WorkbenchViewMeta {
	id: "overview" | "plan" | "work" | "evidence";
	label: string;
}

export const workbenchViews: WorkbenchViewMeta[] = [
	{ id: "overview", label: "Overview" },
	{ id: "plan", label: "Plan" },
	{ id: "work", label: "Work" },
	{ id: "evidence", label: "Evidence" },
];

export function WorkbenchApp(): React.JSX.Element {
	const [activeView, setActiveView] = useState<WorkbenchViewMeta["id"]>("overview");
	return (
		<div>
			<SkipLink />
			<FixtureBanner />
			<nav aria-label="Workbench views">
				{workbenchViews.map((view) => (
					<button
						key={view.id}
						type="button"
						aria-current={view.id === activeView ? "page" : undefined}
						onClick={() => setActiveView(view.id)}
					>
						{view.label}
					</button>
				))}
			</nav>
			<div id={MAIN_CONTENT_ID} tabIndex={-1}>
				{activeView === "overview" ? <OverviewView /> : null}
				{activeView === "plan" ? <PlanView /> : null}
				{activeView === "work" ? <WorkView /> : null}
				{activeView === "evidence" ? <EvidenceView /> : null}
			</div>
			<WalkthroughPanel />
		</div>
	);
}
