import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	ApprovalGate,
	type CapabilityGrant,
	CapabilityPolicy,
	type DeliveryOutcome,
	ExecutionGateway,
	type ExecutionRequest,
	evaluateOrganizationPolicy,
	formatCIDelivery,
	normalizeCIEvent,
	type OrganizationPolicy,
	projectTaskTelemetry,
	TaskStore,
	type ToolExecutor,
	type VerificationEvidence,
	VerificationGate,
	type VerificationPlan,
} from "../src/index.ts";

const FIXTURES_DIR = fileURLToPath(new URL("./fixtures/intake", import.meta.url));

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-factory-loop-"));
	temporaryDirectories.push(directory);
	return join(directory, "tasks.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("End-to-End Factory Loop Demonstration", () => {
	it("demonstrates the complete factory loop: intake -> policy & approvals -> execution -> verification -> delivery -> telemetry", async () => {
		// =========================================================================
		// Step 1: Event-Driven Intake
		// Normalize ci-failure.json webhook payload into a normalized EngineeringTask intake request
		// =========================================================================
		const rawPayload = JSON.parse(readFileSync(join(FIXTURES_DIR, "ci-failure.json"), "utf-8"));

		const intake = normalizeCIEvent(rawPayload);

		expect(intake).toBeDefined();
		expect(intake.objective).toContain("Fix failing CI workflow 'build-and-test'");
		expect(intake.constraints.repository).toBe("engineering-runtime/repo");
		expect(intake.constraints.branch).toBe("feat/api-layer");
		expect(intake.constraints.revision).toBe("a1b2c3d4e5f67890abcdef1234567890abcdef12");
		expect(intake.source).toEqual({
			system: "ci",
			eventId: "894372105",
			eventType: "workflow_run",
		});
		expect(intake.expectedEvidence).toContain(
			"https://github.com/engineering-runtime/repo/actions/runs/894372105/logs",
		);

		// =========================================================================
		// Step 2: Policy & Approvals
		// Evaluate organization policy and gate sensitive operations with ApprovalGate
		// =========================================================================
		const orgPolicy: OrganizationPolicy = {
			orgId: "org-engineering",
			repoId: "engineering-runtime/repo",
			deniedCapabilities: ["network.request"],
			capabilityCeilings: ["filesystem.read", "filesystem.write", "process.execute"],
			maxBudgetTokens: 100_000,
			approvalTriggers: [
				{
					name: "production-deploy",
					pattern: "deploy:prod",
					requiresHumanApproval: true,
				},
				{
					name: "privileged-apply-patch",
					pattern: "execute:apply-patch",
					requiresHumanApproval: true,
				},
			],
		};

		// 2a. Allowed capability check against org policy
		const readCheck = evaluateOrganizationPolicy(orgPolicy, {
			capability: "filesystem.read",
			operation: "read-source",
		});
		expect(readCheck.outcome).toBe("allowed");

		// 2b. Denied capability check (network egress forbidden by org policy)
		const networkCheck = evaluateOrganizationPolicy(orgPolicy, {
			capability: "network.request",
			operation: "fetch-external-package",
		});
		expect(networkCheck.outcome).toBe("denied");

		// 2c. Approval trigger: privileged patch application routes to needs-approval
		const patchApprovalCheck = evaluateOrganizationPolicy(orgPolicy, {
			capability: "filesystem.write",
			operation: "execute:apply-patch",
		});
		expect(patchApprovalCheck.outcome).toBe("needs-approval");

		// 2d. Evaluate and record human approval via ApprovalGate
		const approvalGate = new ApprovalGate();
		const approvalTaskId = `task-ci-${intake.source.eventId}`;

		const initialGateEval = approvalGate.evaluate(approvalTaskId, "execute:apply-patch");
		expect(initialGateEval.approved).toBe(false);
		expect(initialGateEval.outcome).toBe("needs-approval");

		const approvalDecision = approvalGate.recordApproval({
			id: "approval-decision-101",
			taskId: approvalTaskId,
			approver: "lead-maintainer@engineering-runtime.org",
			scope: "execute:apply-patch",
			approved: true,
			reason: "Approved fix patch application to branch feat/api-layer",
			recordedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
		expect(approvalDecision.approved).toBe(true);

		const settledGateEval = approvalGate.evaluate(approvalTaskId, "execute:apply-patch");
		expect(settledGateEval.approved).toBe(true);
		expect(settledGateEval.outcome).toBe("allowed");

		// =========================================================================
		// Step 3: Execution
		// Create task in TaskStore, execute actions via ExecutionGateway under scoped CapabilityGrant
		// =========================================================================
		const dbPath = createDatabasePath();
		const store = await TaskStore.open(dbPath);

		// 3a. Create task in authoritative TaskStore
		const taskSnapshot = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: "/workspace/engineering-runtime",
			sessionId: `ci-session-${intake.source.eventId}`,
		});
		const taskId = taskSnapshot.id;
		expect(taskSnapshot.status).toBe("active");

		store.recordInput(taskId, "run-1", "input-ci-event", intake.objective);

		// Also record the approval decision on this task in the approval gate
		approvalGate.recordApproval({
			id: "approval-decision-task",
			taskId,
			approver: "lead-maintainer@engineering-runtime.org",
			scope: "execute:apply-patch",
			approved: true,
			recordedAt: new Date().toISOString(),
		});
		expect(approvalGate.isApproved(taskId, "execute:apply-patch")).toBe(true);

		// 3b. Establish capability grant bounded by policy ceilings
		const capabilityPolicy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId,
			capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"]),
			issuedBy: "external-authority",
		};
		const executionGateway = new ExecutionGateway(capabilityPolicy, grant);

		// 3c. Mock tool executor with auditable results
		const toolCallsExecuted: string[] = [];
		const toolExecutor: ToolExecutor = {
			execute: async (req) => {
				toolCallsExecuted.push(req.toolName);
				if (req.toolName === "patch_writer") {
					return { filesModified: ["src/api/handler.ts"], status: "patched" };
				}
				if (req.toolName === "test_runner") {
					return { testsPassed: 42, testsFailed: 0, exitCode: 0 };
				}
				return { ok: true };
			},
		};

		// 3d. Execute tool action 1 (filesystem.write)
		const patchReq: ExecutionRequest = {
			taskId,
			runId: "run-1",
			toolCallId: "call-patch-1",
			toolName: "patch_writer",
			capability: "filesystem.write",
			input: { path: "src/api/handler.ts", patch: "fix-null-check" },
		};
		const patchResult = await executionGateway.execute(patchReq, toolExecutor);
		expect(patchResult.decision.allowed).toBe(true);
		expect(patchResult.output).toEqual({ filesModified: ["src/api/handler.ts"], status: "patched" });

		store.recordExecution(taskId, patchReq.toolCallId, {
			toolName: patchReq.toolName,
			capability: patchReq.capability,
			input: patchReq.input,
			output: patchResult.output,
			tokens: 450,
			cost: { input: 0.0015, output: 0.003, total: 0.0045 },
		});

		// 3e. Execute tool action 2 (process.execute)
		const testReq: ExecutionRequest = {
			taskId,
			runId: "run-1",
			toolCallId: "call-test-2",
			toolName: "test_runner",
			capability: "process.execute",
			input: { command: "npm test -- test/api.test.ts" },
		};
		const testResult = await executionGateway.execute(testReq, toolExecutor);
		expect(testResult.decision.allowed).toBe(true);
		expect(testResult.output).toEqual({ testsPassed: 42, testsFailed: 0, exitCode: 0 });

		store.recordExecution(taskId, testReq.toolCallId, {
			toolName: testReq.toolName,
			capability: testReq.capability,
			input: testReq.input,
			output: testResult.output,
			tokens: 650,
			cost: { input: 0.002, output: 0.004, total: 0.006 },
		});

		// 3f. Prove gateway denies unauthorized action (e.g. network egress)
		const deniedReq: ExecutionRequest = {
			taskId,
			runId: "run-1",
			toolCallId: "call-unauthorized",
			toolName: "curl_fetch",
			capability: "network.request",
			input: { host: "https://evil.external.net" },
		};
		await expect(executionGateway.execute(deniedReq, toolExecutor)).rejects.toThrow(
			/Execution denied for curl_fetch/i,
		);

		// =========================================================================
		// Step 4: Verification
		// Record verification evidence in TaskStore and evaluate VerificationGate
		// =========================================================================
		const verificationEvidence: VerificationEvidence = {
			id: "verify-test-suite-ci-fix",
			kind: "test",
			passed: true,
			artifactIds: ["artifact-vitest-log-01"],
			summary: "Vitest test suite: 42 tests passed, 0 failures, 100% assertions green",
			producedAt: new Date().toISOString(),
		};

		// Record in authoritative TaskStore
		store.recordVerification(taskId, verificationEvidence.id, {
			kind: verificationEvidence.kind,
			passed: verificationEvidence.passed,
			summary: verificationEvidence.summary,
			artifactIds: verificationEvidence.artifactIds,
		});

		// Evaluate VerificationGate against required plan
		const verificationGate = new VerificationGate();
		const verificationPlan: VerificationPlan = {
			requiredKinds: ["test"],
		};
		const gateOutcome = verificationGate.evaluate(verificationPlan, [verificationEvidence]);

		expect(gateOutcome.passed).toBe(true);
		expect(gateOutcome.missingKinds).toEqual([]);

		// Settle task run in TaskStore as completed
		store.recordRunSettled(taskId, "run-1", "completed");

		// =========================================================================
		// Step 5: Evidenced Delivery
		// Format outward delivery payload with evidence links via formatCIDelivery
		// =========================================================================
		const deliveryOutcome: DeliveryOutcome = {
			taskId,
			status: "completed",
			summary: "Resolved CI test failure by applying fix patch in src/api/handler.ts",
			evidenceLinks: [
				{
					label: "CI Workflow Run",
					ref: intake.expectedEvidence[0],
				},
				{
					label: "Test Verification Evidence",
					ref: `urn:engineering-runtime:evidence:${verificationEvidence.id}`,
				},
			],
			metrics: {
				wallTimeMs: 1850,
				toolCalls: 2,
			},
		};

		const outwardDelivery = formatCIDelivery(deliveryOutcome);

		expect(outwardDelivery.statusContext).toBe("engineering-runtime/ci");
		expect(outwardDelivery.state).toBe("success");
		expect(outwardDelivery.description).toContain("Resolved CI test failure");
		expect(outwardDelivery.commentBody).toContain("### 🤖 Engineering Runtime CI Delivery");
		expect(outwardDelivery.commentBody).toContain(taskId);
		expect(outwardDelivery.commentBody).toContain("CI Workflow Run");
		expect(outwardDelivery.commentBody).toContain("Test Verification Evidence");
		expect(outwardDelivery.commentBody).toContain("Wall time: 1850ms");

		// =========================================================================
		// Step 6: Telemetry
		// Deterministically project telemetry from immutable TaskEvents alone
		// =========================================================================
		const taskEvents = store.getEvents(taskId);
		const telemetry = projectTaskTelemetry(taskEvents);

		expect(telemetry.taskId).toBe(taskId);
		expect(telemetry.outcome).toBe("completed");
		expect(telemetry.totalEvents).toBeGreaterThanOrEqual(5);
		expect(telemetry.totalToolCalls).toBe(2);
		expect(telemetry.toolCallsByName.patch_writer).toBe(1);
		expect(telemetry.toolCallsByName.test_runner).toBe(1);
		expect(telemetry.estimatedTokens).toBe(1100); // 450 + 650
		expect(telemetry.cost.total).toBe(0.0105); // 0.0045 + 0.006
		expect(telemetry.verificationsCount.passed).toBe(1);
		expect(telemetry.verificationsCount.failed).toBe(0);
		expect(telemetry.wallTimeMs).toBeGreaterThanOrEqual(0);

		// Rebuilding projection twice yields identical output (deterministic projection)
		const telemetryReprojection = projectTaskTelemetry(taskEvents);
		expect(telemetryReprojection).toEqual(telemetry);

		store.close();
	});
});
