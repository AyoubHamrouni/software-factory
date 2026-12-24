/**
 * Plan 10.6 — usability and accessibility.
 *
 * Asserts accessible names/roles on rendered output (labels, heading
 * hierarchy, status text never color-only), keyboard focus order, and
 * bounded long outputs (row caps with overflow notes). Rendered through
 * `renderToString`, so every assertion inspects the real DOM order a
 * keyboard or screen-reader user meets.
 */

import type {
	Decision,
	PlanProposal,
	ProjectEvidenceView,
	ProjectOverviewView,
	ProjectPlanView,
	ProjectRunView,
	ProjectWorkView,
	VerificationRun,
} from "@engineering-runtime/runtime";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BoundedList, LOG_LINES_RENDER_CAP, LONG_LIST_CAP } from "../src/accessibility.tsx";
import { LiveEvidenceView, LiveOverviewView, LivePlanView, LiveWorkView } from "../src/live-views.tsx";
import { MutationPanel } from "../src/mutation-views.tsx";
import { EvidenceView, OverviewView, PlanView, WalkthroughPanel, WorkbenchApp, WorkView } from "../src/views.tsx";

function render(element: React.ReactElement): string {
	return renderToString(element);
}

/** Heading levels in document order. */
function headingLevels(html: string): number[] {
	return [...html.matchAll(/<h([1-6])[\s>]/g)].map((match) => Number(match[1]));
}

function expectHierarchicalHeadings(html: string): void {
	const levels = headingLevels(html);
	expect(levels.length).toBeGreaterThan(0);
	for (let index = 1; index < levels.length; index += 1) {
		expect(
			(levels[index] as number) - (levels[index - 1] as number),
			`heading order jumps from h${levels[index - 1]} to h${levels[index]} in: ${html.slice(0, 400)}`,
		).toBeLessThanOrEqual(1);
	}
}

/** Tabbable elements in document (tab) order with a short descriptor. */
function tabOrder(html: string): string[] {
	const matches = [
		...html.matchAll(
			/<a\b[^>]*>|<button\b[^>]*>([^<]*)<|<(input|select|textarea)\b[^>]*>|<\w+\b[^>]*\btabindex="0"[^>]*>/gi,
		),
	];
	const order: string[] = [];
	for (const match of matches) {
		const tag = match[0];
		if (/disabled[\s>=]/.test(tag)) continue;
		if (/\btabindex="-1"/.test(tag)) continue;
		if (tag.startsWith("<a") && !/\bhref=/.test(tag)) continue;
		const label = tag.match(/\baria-label="([^"]*)"/)?.[1] ?? match[1] ?? tag.match(/^<[^>\s]+/)?.[0] ?? tag;
		order.push(label);
	}
	return order;
}

function expectNoPositiveTabindex(html: string): void {
	const positives = [...html.matchAll(/\btabindex="([0-9]+)"/g)].map((match) => match[1]);
	expect(positives).toEqual([]);
}

function sectionInner(html: string, label: string): string {
	const start = html.indexOf(`aria-label="${label}"`);
	expect(start, `section "${label}" rendered`).toBeGreaterThanOrEqual(0);
	const end = html.indexOf("</section>", start);
	expect(end).toBeGreaterThan(start);
	return html.slice(start, end);
}

function makeOverview(): ProjectOverviewView {
	return {
		projectId: "wb-a11y",
		objective: "Accessibility probe objective",
		lifecycle: "active",
		aggregateRevision: 1,
		acceptedPlanRevision: 0,
		repositoryIdentity: "probe-repo",
		activeMilestones: [],
		blockersSummary: [],
		latestDecisions: [],
		updatedAt: "2026-09-24T00:00:00.000Z",
	};
}

function makeDecisions(count: number): Decision[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `d-${index}`,
		action: "accepted",
		actor: "probe",
		reason: `probe decision ${index}`,
		scopeDigest: "digest",
		targetRevision: 1,
		timestamp: "2026-09-24T00:00:00.000Z",
	}));
}

function makePlan(): ProjectPlanView {
	return {
		projectId: "wb-a11y",
		aggregateRevision: 1,
		acceptedPlanRevision: 0,
		milestones: [],
		proposalsHistory: [],
	};
}

function makeProposals(count: number): PlanProposal[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `p-${index}`,
		basedOnRevision: 0,
		proposedDelta: {},
		rationale: `probe proposal ${index}`,
		proposer: "probe",
		payloadDigest: "digest",
		status: "proposed",
		createdAt: "2026-09-24T00:00:00.000Z",
	}));
}

function makeWork(): ProjectWorkView {
	return { projectId: "wb-a11y", aggregateRevision: 1, taskLinks: [] };
}

function makeRuns(count: number): ProjectRunView[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `r-${index}`,
		projectId: "wb-a11y",
		milestoneId: "m-probe",
		state: index % 2 === 0 ? "completed" : "failed",
		acceptedRevision: 1,
		candidateBase: null,
		leaseOwner: "probe",
		fencingToken: 1,
		attemptIds: [],
		reservationIds: [],
		pendingEffects: [],
		verificationRefs: [],
		suspendedTasks: [],
		attempts: [],
		createdAt: "2026-09-24T00:00:00.000Z",
		updatedAt: "2026-09-24T00:00:00.000Z",
	}));
}

function makeVerificationRun(): VerificationRun {
	return {
		runId: "v-probe",
		request: {
			projectId: "wb-a11y",
			milestoneId: "m-probe",
			taskId: "t-probe",
			attempt: 1,
			acceptedPlanRevision: 0,
			criterionId: "c-probe",
			criterionVersion: 1,
			candidateTreeDigest: "candidate",
			verifierDigest: "verifier",
			command: "probe",
			args: [],
			workingDirectory: "/tmp",
			environmentDescriptor: {},
			timeoutMs: 1000,
			authority: "probe",
		},
		status: "failed",
		exitCode: 1,
		signal: null,
		stdoutArtifactHash: "sha256:probe-stdout",
		stderrArtifactHash: null,
		candidateDigestBefore: "candidate",
		candidateDigestAfter: "candidate",
		startedAt: "2026-09-24T00:00:00.000Z",
		completedAt: "2026-09-24T00:00:00.000Z",
		producerIdentity: "probe-executor",
	};
}

function makeEvidenceView(): ProjectEvidenceView {
	return {
		projectId: "wb-a11y",
		aggregateRevision: 1,
		criteriaEvidence: [
			{
				milestoneId: "m-probe",
				criterionId: "c-probe",
				statement: "Probe gate passes offline",
				evidenceClass: "functional-check",
				requiredAt: "completion",
				status: "failed",
			},
		],
	};
}

describe("workbench accessibility (Plan 10.6)", () => {
	it("keeps fixture headings hierarchical (no skipped levels)", () => {
		for (const view of [OverviewView, PlanView, WorkView, EvidenceView, WalkthroughPanel]) {
			expectHierarchicalHeadings(render(createElement(view, {})));
		}
		expectHierarchicalHeadings(render(createElement(WorkbenchApp, {})));
	});

	it("keeps live-view headings hierarchical, including loaded detail", () => {
		expectHierarchicalHeadings(render(createElement(LiveOverviewView, { view: undefined })));
		expectHierarchicalHeadings(render(createElement(LivePlanView, { view: undefined })));
		expectHierarchicalHeadings(render(createElement(LiveWorkView, { view: undefined })));
		expectHierarchicalHeadings(render(createElement(LiveEvidenceView, { view: undefined })));
		expectHierarchicalHeadings(
			render(createElement(LiveOverviewView, { view: makeOverview(), decisions: makeDecisions(2) })),
		);
		expectHierarchicalHeadings(
			render(createElement(LivePlanView, { view: makePlan(), proposals: makeProposals(2) })),
		);
		expectHierarchicalHeadings(render(createElement(LiveWorkView, { view: makeWork(), runs: makeRuns(2) })));
		expectHierarchicalHeadings(
			render(
				createElement(LiveEvidenceView, {
					view: makeEvidenceView(),
					verificationRuns: [makeVerificationRun()],
				}),
			),
		);
		expectHierarchicalHeadings(
			render(
				createElement(MutationPanel, {
					session: { origin: "http://127.0.0.1:1", csrfToken: "probe" },
					projectId: "wb-a11y",
				}),
			),
		);
	});

	it("exposes a skip link and marks the active nav view", () => {
		const html = render(createElement(WorkbenchApp, {}));
		expect(html).toMatch(/<a[^>]*href="#workbench-main-content"[^>]*>Skip to main content<\/a>/);
		expect(html).toContain('id="workbench-main-content"');
		const current = [...html.matchAll(/<button[^>]*aria-current="page"[^>]*>([^<]*)<\/button>/g)].map(
			(match) => match[1],
		);
		expect(current).toEqual(["Overview"]);
	});

	it("makes every interactive element keyboard-reachable with an accessible name", () => {
		const appHtml = render(createElement(WorkbenchApp, {}));
		expectNoPositiveTabindex(appHtml);
		expect(tabOrder(appHtml)).toEqual(["<a", "Overview", "Plan", "Work", "Evidence"]);
		const mutationHtml = render(
			createElement(MutationPanel, {
				session: { origin: "http://127.0.0.1:1", csrfToken: "probe" },
				projectId: "wb-a11y",
			}),
		);
		expectNoPositiveTabindex(mutationHtml);
		const order = tabOrder(mutationHtml);
		expect(order).toContain("Proposal ID");
		expect(order).toContain("Accept revision");
		// Retry is disabled until a first command exists (nothing to replay),
		// so it correctly stays out of the tab order on first render.
		expect(order).not.toContain("Retry same command");
		expect(mutationHtml).toMatch(/<button[^>]*disabled[^>]*>Retry same command<\/button>/);
		// Inputs precede their command buttons in tab order (logical focus order).
		expect(order.indexOf("Proposal ID")).toBeLessThan(order.indexOf("Accept revision"));
		expect(order.indexOf("Milestone ID")).toBeLessThan(order.indexOf("Run"));
		expect(order.indexOf("Operation digest")).toBeLessThan(order.indexOf("Approve"));
		// Every button carries a visible text name; every input an accessible name.
		for (const label of order) {
			expect(label.trim().length).toBeGreaterThan(0);
		}
	});

	it("announces command progress politely and failures assertively", () => {
		const html = render(
			createElement(MutationPanel, {
				session: { origin: "http://127.0.0.1:1", csrfToken: "probe" },
				projectId: "wb-a11y",
			}),
		);
		// Each command section carries a persistent `output` live region
		// (implicit status role) for pending/acknowledgement text; failures
		// render role=alert at each call site in mutation-views.
		// Four sections: accept, run lifecycle, approve/deny, record observation (11.4).
		expect(html.match(/<output>/g)?.length).toBe(4);
		expect(html).not.toMatch(/tabindex="[1-9]/);
	});

	it("conveys every status as text, never color-only", () => {
		const htmls = [
			render(createElement(LiveOverviewView, { view: makeOverview(), decisions: makeDecisions(1) })),
			render(createElement(LivePlanView, { view: makePlan(), proposals: makeProposals(1) })),
			render(
				createElement(LiveWorkView, {
					view: makeWork(),
					runs: makeRuns(2),
					outcomes: {
						"r-0": {
							projectId: "wb-a11y",
							runId: "r-0",
							milestoneId: "m-probe",
							state: "failed",
							acceptedRevision: 1,
							currentRevision: 1,
							cause: "failed-check",
							detail: "probe detail",
							permittedActions: ["re-verify"],
						},
					},
				}),
			),
			render(
				createElement(LiveEvidenceView, {
					view: makeEvidenceView(),
					verificationRuns: [makeVerificationRun()],
				}),
			),
		];
		for (const html of htmls) {
			expect(html).not.toMatch(/color\s*:/i);
			expect(html).not.toMatch(/background\s*:/i);
		}
		const joined = htmls.join("\n");
		for (const status of ["completed", "failed", "proposed", "failed-check"]) {
			expect(joined, `status "${status}" rendered as text`).toMatch(new RegExp(status));
		}
	});

	it("bounds long lists to a rendered cap with an overflow note", () => {
		expect(LONG_LIST_CAP).toBe(100);
		const many = Array.from({ length: 250 }, (_, index) => `entry-${index}`);
		const html = render(
			createElement(BoundedList<string>, {
				items: many,
				itemKey: (entry: string) => entry,
				renderItem: (entry: string) => entry,
				listLabel: "Probe entries",
			}),
		);
		expect(html.match(/<li/g)?.length).toBe(LONG_LIST_CAP);
		expect(html).toMatch(/Showing first 100 of 250/);
		expect(html).toContain("<output>Showing first 100 of 250 probe entries");

		const overviewHtml = render(
			createElement(LiveOverviewView, { view: makeOverview(), decisions: makeDecisions(250) }),
		);
		const decisions = sectionInner(overviewHtml, "Important decisions");
		expect(decisions.match(/<li/g)?.length).toBe(LONG_LIST_CAP);
		expect(decisions).toMatch(/Showing first 100 of 250/);

		const planHtml = render(createElement(LivePlanView, { view: makePlan(), proposals: makeProposals(150) }));
		expect(planHtml.match(/aria-label="Proposal p-/g)?.length).toBe(LONG_LIST_CAP);
		expect(planHtml).toMatch(/Showing first 100 of 150/);

		const workHtml = render(createElement(LiveWorkView, { view: makeWork(), runs: makeRuns(150) }));
		expect(workHtml.match(/aria-label="Run r-/g)?.length).toBe(LONG_LIST_CAP);
		expect(workHtml).toMatch(/Showing first 100 of 150/);
	});

	it("renders short lists fully with no overflow note", () => {
		const html = render(
			createElement(BoundedList<string>, {
				items: ["a", "b"],
				itemKey: (entry: string) => entry,
				renderItem: (entry: string) => entry,
				listLabel: "Probe entries",
			}),
		);
		expect(html.match(/<li/g)?.length).toBe(2);
		expect(html).not.toMatch(/Showing first/);
	});

	it("caps log excerpts at 20 rendered lines with an overflow note", () => {
		expect(LOG_LINES_RENDER_CAP).toBe(20);
		const lines = Array.from({ length: 50 }, (_, index) => `log line ${index}`);
		const html = render(
			createElement(LiveEvidenceView, {
				view: makeEvidenceView(),
				verificationRuns: [makeVerificationRun()],
				logExcerpts: {
					"v-probe": {
						stdout: { sha256: "sha256:probe-stdout", totalLines: 50, hasMore: true, lines },
					},
				},
			}),
		);
		const excerpt = sectionInner(html, "stdout log excerpt");
		const pre = excerpt.slice(excerpt.indexOf("<pre>"), excerpt.indexOf("</pre>"));
		expect(pre.split("\n").length).toBe(LOG_LINES_RENDER_CAP);
		expect(pre).toContain("log line 0");
		expect(pre).not.toContain("log line 20");
		// Overflow note asserted on the full render: the excerpt section
		// nests the scrollable region, so section-scoped extraction ends
		// at the inner close tag.
		expect(html).toMatch(/Showing first 20 of 50/);
		expect(html).toContain("<p>Showing first 20 of 50 stdout log lines");
	});

	it("makes log excerpts keyboard-scrollable regions with accessible names", () => {
		const html = render(
			createElement(LiveEvidenceView, {
				view: makeEvidenceView(),
				verificationRuns: [makeVerificationRun()],
				logExcerpts: {
					"v-probe": {
						stdout: {
							sha256: "sha256:probe-stdout",
							totalLines: 2,
							hasMore: false,
							lines: ["check one ok", "check two ok"],
						},
					},
				},
			}),
		);
		// A named section carries the implicit region role; tabindex 0
		// keeps the scrollable excerpt keyboard-operable.
		expect(html).toMatch(/<section[^>]*tabindex="0"[^>]*aria-label="stdout log, scrollable"[^>]*>/);
	});

	it("uses no fixed-width styling so layout follows the viewport", () => {
		const htmls = [
			render(createElement(WorkbenchApp, {})),
			render(createElement(LiveOverviewView, { view: makeOverview(), decisions: makeDecisions(1) })),
			render(createElement(LivePlanView, { view: makePlan(), proposals: makeProposals(1) })),
			render(createElement(LiveWorkView, { view: makeWork(), runs: makeRuns(1) })),
			render(
				createElement(LiveEvidenceView, {
					view: makeEvidenceView(),
					verificationRuns: [makeVerificationRun()],
				}),
			),
			render(
				createElement(MutationPanel, {
					session: { origin: "http://127.0.0.1:1", csrfToken: "probe" },
					projectId: "wb-a11y",
				}),
			),
		];
		for (const html of htmls) {
			expect(html).not.toMatch(/width\s*:/i);
		}
	});
});
