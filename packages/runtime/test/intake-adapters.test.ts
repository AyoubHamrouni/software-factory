import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type DeliveryOutcome,
	formatCIDelivery,
	formatGitHubDelivery,
	normalizeCIEvent,
	normalizeGitHubEvent,
} from "../src/index.ts";

const FIXTURES_DIR = fileURLToPath(new URL("./fixtures/intake", import.meta.url));

function loadFixture(filename: string): unknown {
	return JSON.parse(readFileSync(`${FIXTURES_DIR}/${filename}`, "utf-8"));
}

describe("Event-driven intake and evidenced delivery (Task 3)", () => {
	describe("CI intake adapter", () => {
		it("normalizes CI failure into task with objective, constraints, and evidence links", () => {
			const payload = loadFixture("ci-failure.json");
			const task = normalizeCIEvent(payload);

			expect(task.objective).toContain("failing");
			expect(task.objective).toContain("build-and-test");
			expect(task.constraints.repository).toBe("engineering-runtime/repo");
			expect(task.constraints.branch).toBe("feat/api-layer");
			expect(task.constraints.revision).toBe("a1b2c3d4e5f67890abcdef1234567890abcdef12");

			expect(task.source).toEqual({
				system: "ci",
				eventId: "894372105",
				eventType: "workflow_run",
			});

			expect(task.expectedEvidence).toContain(
				"https://github.com/engineering-runtime/repo/actions/runs/894372105/logs",
			);
			expect(task.priority).toBe("high");
		});

		it("rejects malformed CI events without creating tasks", () => {
			// Null or empty payload
			expect(() => normalizeCIEvent(null)).toThrow(/malformed/i);
			expect(() => normalizeCIEvent({})).toThrow(/malformed/i);

			// Missing repository
			expect(() =>
				normalizeCIEvent({
					workflow_run: { id: 123 },
				}),
			).toThrow(/repository/i);

			// Missing event/run id
			expect(() =>
				normalizeCIEvent({
					repository: "org/repo",
				}),
			).toThrow(/identifier/i);

			// Graceful safe mode returns undefined
			expect(normalizeCIEvent({}, { throwOnError: false })).toBeUndefined();
			expect(normalizeCIEvent({ repository: "org/repo" }, { throwOnError: false })).toBeUndefined();
		});
	});

	describe("GitHub intake adapter", () => {
		it("normalizes GitHub issue into task with objective and repository constraints", () => {
			const payload = loadFixture("github-issue.json");
			const task = normalizeGitHubEvent(payload);

			expect(task.objective).toContain("Fix memory leak in TurnEngine loop during long sessions");
			expect(task.objective).toContain("Steps to reproduce");
			expect(task.constraints.repository).toBe("engineering-runtime/repo");
			expect(task.constraints.branch).toBe("main");

			expect(task.source).toEqual({
				system: "github",
				eventId: "987654321",
				eventType: "issues.opened",
			});

			expect(task.expectedEvidence).toEqual(["verification-test", "pr-diff"]);
			expect(task.priority).toBe("high");
		});

		it("normalizes GitHub pull request into task with head branch and revision", () => {
			const prPayload = {
				action: "opened",
				pull_request: {
					id: 554433,
					number: 12,
					title: "feat: add capability policy gate",
					body: "Implements capability ceiling enforcement",
					head: {
						ref: "feat/capability-gate",
						sha: "deadbeef0123456789deadbeef0123456789dead",
					},
					labels: [{ name: "priority:urgent" }],
				},
				repository: {
					full_name: "engineering-runtime/repo",
					name: "repo",
					default_branch: "main",
				},
			};

			const task = normalizeGitHubEvent(prPayload);
			expect(task.constraints.repository).toBe("engineering-runtime/repo");
			expect(task.constraints.branch).toBe("feat/capability-gate");
			expect(task.constraints.revision).toBe("deadbeef0123456789deadbeef0123456789dead");
			expect(task.priority).toBe("urgent");
			expect(task.source.eventType).toBe("pull_request.opened");
		});

		it("rejects malformed GitHub events", () => {
			expect(() => normalizeGitHubEvent(null)).toThrow(/malformed/i);
			expect(() => normalizeGitHubEvent({})).toThrow(/malformed/i);
			expect(() => normalizeGitHubEvent({ repository: "org/repo" })).toThrow(/identifier/i);
			expect(normalizeGitHubEvent({}, { throwOnError: false })).toBeUndefined();
		});
	});

	describe("Evidenced delivery formatting", () => {
		const sampleOutcome: DeliveryOutcome = {
			taskId: "task-delivery-789",
			status: "completed",
			summary: "Successfully verified all unit tests and fixed memory leak in turn engine loop",
			evidenceLinks: [
				{ label: "CI Run Logs", ref: "https://ci.runtime.dev/runs/789" },
				{ label: "Memory Benchmark", ref: "https://artifacts.runtime.dev/heap-profile.json" },
			],
			metrics: {
				wallTimeMs: 14200,
				toolCalls: 4,
			},
		};

		it("formats evidenced delivery back outward as PR / CI comment with evidence links (never bare chat text)", () => {
			// CI Delivery
			const ciDelivery = formatCIDelivery(sampleOutcome);
			expect(ciDelivery.state).toBe("success");
			expect(ciDelivery.statusContext).toBe("engineering-runtime/ci");
			expect(ciDelivery.description).toContain("Successfully verified");

			// Must not be bare chat text — structured markdown with headings and explicit links
			expect(ciDelivery.commentBody).toContain("### 🤖 Engineering Runtime CI Delivery");
			expect(ciDelivery.commentBody).toContain("`task-delivery-789`");
			expect(ciDelivery.commentBody).toContain("**`COMPLETED`**");
			expect(ciDelivery.commentBody).toContain("[CI Run Logs](https://ci.runtime.dev/runs/789)");
			expect(ciDelivery.commentBody).toContain(
				"[Memory Benchmark](https://artifacts.runtime.dev/heap-profile.json)",
			);
			expect(ciDelivery.commentBody).toContain("Wall time: 14200ms");
			expect(ciDelivery.commentBody).toContain("Tool calls: 4");

			// GitHub Delivery
			const ghDelivery = formatGitHubDelivery(sampleOutcome);
			expect(ghDelivery.label).toBe("engineering-runtime:completed");
			expect(ghDelivery.commentBody).toContain("## 🤖 Engineering Runtime Delivery");
			expect(ghDelivery.commentBody).toContain("`task-delivery-789`");
			expect(ghDelivery.commentBody).toContain("[CI Run Logs](https://ci.runtime.dev/runs/789)");
			expect(ghDelivery.commentBody).toContain(
				"[Memory Benchmark](https://artifacts.runtime.dev/heap-profile.json)",
			);
			expect(ghDelivery.commentBody).toContain("Wall time: 14200ms");
		});

		it("routes pending status for needs-approval outcomes", () => {
			const pendingOutcome: DeliveryOutcome = {
				taskId: "task-deploy-gate",
				status: "needs-approval",
				summary: "Production deployment requires manual human approval",
				evidenceLinks: [{ label: "Deploy Diff", ref: "https://ci.runtime.dev/diff/123" }],
			};

			const ciDelivery = formatCIDelivery(pendingOutcome);
			expect(ciDelivery.state).toBe("pending");
			expect(ciDelivery.commentBody).toContain("NEEDS-APPROVAL");

			const ghDelivery = formatGitHubDelivery(pendingOutcome);
			expect(ghDelivery.label).toBe("engineering-runtime:needs-approval");
			expect(ghDelivery.commentBody).toContain("needs-approval");
		});

		it("routes failure status for failed outcomes", () => {
			const failedOutcome: DeliveryOutcome = {
				taskId: "task-failed-gate",
				status: "failed",
				summary: "Verification failed on 2 tests",
				evidenceLinks: [{ label: "Failure Report", ref: "https://ci.runtime.dev/failures/1" }],
			};

			const ciDelivery = formatCIDelivery(failedOutcome);
			expect(ciDelivery.state).toBe("failure");
			expect(ciDelivery.commentBody).toContain("FAILED");

			const ghDelivery = formatGitHubDelivery(failedOutcome);
			expect(ghDelivery.label).toBe("engineering-runtime:failed");
		});
	});

	describe("Stateless edge translators", () => {
		it("adapters are stateless edge translators (no internal database / state)", () => {
			const payload = loadFixture("ci-failure.json");

			// Running translation repeatedly yields identical output
			const run1 = normalizeCIEvent(payload);
			const run2 = normalizeCIEvent(payload);
			expect(run1).toEqual(run2);

			// Mutating run1 does not impact subsequent normalization
			run1.objective = "tampered objective";
			run1.constraints.repository = "tampered-repo";

			const run3 = normalizeCIEvent(payload);
			expect(run3).toEqual(run2);
			expect(run3.constraints.repository).toBe("engineering-runtime/repo");
			expect(run3.objective).toContain("failing");
		});
	});
});
