import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../src/control/index.ts";
import { createBoundApprovalGate, evaluateProjectApproval, rehydrateApprovalGate } from "../src/project/approvals.ts";
import { InsufficientBudgetError, type RecordUsageInput } from "../src/project/budget.ts";
import { ProjectService, ProjectStore, ValidationError } from "../src/project/index.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-budget-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "runtime.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

async function createProject(service: ProjectService, projectId: string, actor = "owner:alice"): Promise<number> {
	const result = await service.createProject({
		commandId: `cmd-create-${projectId}`,
		expectedRevision: null,
		actor,
		input: { id: projectId, objective: "Governed milestone work" },
	});
	return result.revision;
}

async function allocate(service: ProjectService, projectId: string, amountMinor = 10_000): Promise<void> {
	await service.allocateBudget({
		actor: "owner:alice",
		projectId,
		amountMinor,
		currency: "USD",
		pricingVersion: "pricing-2026-09",
	});
}

describe("project durable approvals", () => {
	it("commits the approval as a project event before any effect is evaluated", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-1");
			const recorded = await service.recordApproval({
				commandId: "cmd-approve-1",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-1",
				input: {
					id: "approval-1",
					operationDigest: "digest-op-1",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
					policyReference: "policy-default",
				},
			});

			expect(recorded.result.actor).toBe("owner:alice");
			expect(recorded.result.operationDigest).toBe("digest-op-1");

			const events = await service.getProjectEvents("proj-approval-1");
			const approvalEvents = events.filter((e) => e.type === "ApprovalRecorded");
			expect(approvalEvents).toHaveLength(1);

			const evaluation = await service.evaluateApproval("proj-approval-1", {
				operation: "model.invoke",
				operationDigest: "digest-op-1",
				planRevision: 1,
			});
			expect(evaluation.approved).toBe(true);
			expect(evaluation.outcome).toBe("allowed");
		} finally {
			service.close();
		}
	});

	it("rehydrates approvals from the event log after reopen (durable, not in-memory)", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);
		const revision = await createProject(service, "proj-approval-2");
		await service.recordApproval({
			commandId: "cmd-approve-reopen",
			expectedRevision: revision,
			actor: "owner:alice",
			projectId: "proj-approval-2",
			input: {
				id: "approval-reopen",
				operationDigest: "digest-reopen",
				planRevision: 2,
				operations: ["model.invoke"],
				approved: true,
			},
		});
		service.close();

		const reopened = await ProjectService.open(dbPath);
		try {
			const approvals = await reopened.listApprovals("proj-approval-2");
			expect(approvals).toHaveLength(1);
			expect(approvals[0].id).toBe("approval-reopen");
			const evaluation = await reopened.evaluateApproval("proj-approval-2", {
				operation: "model.invoke",
				operationDigest: "digest-reopen",
				planRevision: 2,
			});
			expect(evaluation.approved).toBe(true);
		} finally {
			reopened.close();
		}
	});

	it("denies a digest/revision-mismatched operation through every enforcement path", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-binding");
			await service.recordApproval({
				commandId: "cmd-approve-binding",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-binding",
				input: {
					id: "approval-binding",
					operationDigest: "digest-bound",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
					policyReference: "policy-default",
				},
			});
			const approvals = await service.listApprovals("proj-approval-binding");

			// Durable evaluator: digest mismatch and revision mismatch both denied.
			for (const request of [
				{ operation: "model.invoke", operationDigest: "digest-tampered", planRevision: 1 },
				{ operation: "model.invoke", operationDigest: "digest-bound", planRevision: 2 },
			]) {
				expect(evaluateProjectApproval(approvals, request).approved).toBe(false);
				expect((await service.evaluateApproval("proj-approval-binding", request)).approved).toBe(false);
			}

			// Bound gate wrapper: same mismatches denied, exact binding allowed.
			const bound = createBoundApprovalGate(approvals, "proj-approval-binding");
			expect(
				bound.evaluate({ operation: "model.invoke", operationDigest: "digest-tampered", planRevision: 1 }).approved,
			).toBe(false);
			expect(
				bound.evaluate({ operation: "model.invoke", operationDigest: "digest-bound", planRevision: 2 }).approved,
			).toBe(false);
			expect(
				bound.evaluate({ operation: "model.invoke", operationDigest: "digest-bound", planRevision: 1 }).approved,
			).toBe(true);

			// Raw rehydrated gate is a display projection, not enforcement:
			// a bare operation lookup must fail closed (never allow).
			const gate = rehydrateApprovalGate(approvals, "proj-approval-binding");
			expect(gate.evaluate("proj-approval-binding", "model.invoke").approved).toBe(false);
		} finally {
			service.close();
		}
	});

	it("rejects cross-actor use of a recorded approval", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-actor");
			await service.recordApproval({
				commandId: "cmd-approve-actor",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-actor",
				input: {
					id: "approval-actor",
					operationDigest: "digest-actor",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
				},
			});
			const approvals = await service.listApprovals("proj-approval-actor");

			// Different actor is rejected by the pure evaluator, the bound
			// wrapper, and the service path; the recorded actor still passes.
			const crossActor = { operation: "model.invoke", operationDigest: "digest-actor", planRevision: 1 };
			const pureDenial = evaluateProjectApproval(approvals, { ...crossActor, actor: "owner:bob" });
			expect(pureDenial.approved).toBe(false);
			expect(pureDenial.reason).toMatch(/actor/i);
			const bound = createBoundApprovalGate(approvals, "proj-approval-actor");
			expect(bound.evaluate({ ...crossActor, actor: "owner:bob" }).approved).toBe(false);
			const serviceDenial = await service.evaluateApproval("proj-approval-actor", {
				...crossActor,
				actor: "owner:bob",
			});
			expect(serviceDenial.approved).toBe(false);
			expect(serviceDenial.reason).toMatch(/actor/i);

			expect(evaluateProjectApproval(approvals, { ...crossActor, actor: "owner:alice" }).approved).toBe(true);
			expect(
				(await service.evaluateApproval("proj-approval-actor", { ...crossActor, actor: "owner:alice" })).approved,
			).toBe(true);
		} finally {
			service.close();
		}
	});

	it("rehydrates the existing ApprovalGate evaluator from persisted approvals", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-3");
			await service.recordApproval({
				commandId: "cmd-approve-gate",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-3",
				input: {
					id: "approval-gate-1",
					operationDigest: "digest-gate",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
				},
			});
			const approvals = await service.listApprovals("proj-approval-3");
			const gate = rehydrateApprovalGate(approvals, "proj-approval-3");
			expect(gate).toBeInstanceOf(ApprovalGate);
			expect(gate.getDecisions()).toHaveLength(1);
			expect(gate.getDecisions()[0].approver).toBe("owner:alice");
		} finally {
			service.close();
		}
	});

	it("refuses evaluation when the operation digest does not match the approval scope", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-4");
			await service.recordApproval({
				commandId: "cmd-approve-digest",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-4",
				input: {
					id: "approval-digest",
					operationDigest: "digest-exact",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
				},
			});
			const evaluation = await service.evaluateApproval("proj-approval-4", {
				operation: "model.invoke",
				operationDigest: "digest-tampered",
				planRevision: 1,
			});
			expect(evaluation.approved).toBe(false);
			expect(evaluation.outcome).toBe("needs-approval");
		} finally {
			service.close();
		}
	});

	it("refuses evaluation when the candidate/plan revision does not match", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-5");
			await service.recordApproval({
				commandId: "cmd-approve-rev",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-5",
				input: {
					id: "approval-rev",
					operationDigest: "digest-rev",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
				},
			});
			const evaluation = await service.evaluateApproval("proj-approval-5", {
				operation: "model.invoke",
				operationDigest: "digest-rev",
				planRevision: 2,
			});
			expect(evaluation.approved).toBe(false);
			expect(evaluation.reason).toMatch(/revision/i);
		} finally {
			service.close();
		}
	});

	it("treats expired approvals as needing re-approval", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-6");
			await service.recordApproval({
				commandId: "cmd-approve-expired",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-6",
				input: {
					id: "approval-expired",
					operationDigest: "digest-exp",
					planRevision: 1,
					operations: ["model.invoke"],
					approved: true,
					expiresAt: "2020-01-01T00:00:00.000Z",
				},
			});
			const evaluation = await service.evaluateApproval(
				"proj-approval-6",
				{
					operation: "model.invoke",
					operationDigest: "digest-exp",
					planRevision: 1,
				},
				"2026-09-23T00:00:00.000Z",
			);
			expect(evaluation.approved).toBe(false);
			expect(evaluation.outcome).toBe("needs-approval");
			expect(evaluation.reason).toMatch(/expir/i);
		} finally {
			service.close();
		}
	});

	it("scope acceptance does not authorize push, merge, deploy, or increased spending", async () => {
		const approvals = [
			{
				id: "approval-scope",
				operationDigest: "digest-scope",
				planRevision: 1,
				actor: "owner:alice",
				operations: ["scope.accept"],
				approved: true,
				recordedAt: "2026-09-23T00:00:00.000Z",
			},
		];
		for (const operation of ["push", "merge", "deploy", "budget.spend"]) {
			const evaluation = evaluateProjectApproval(approvals, {
				operation,
				operationDigest: "digest-scope",
				planRevision: 1,
			});
			expect(evaluation.approved).toBe(false);
		}
	});

	it("records a denial durably and evaluates denied operations as denied", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-7");
			await service.recordApproval({
				commandId: "cmd-approve-deny",
				expectedRevision: revision,
				actor: "owner:alice",
				projectId: "proj-approval-7",
				input: {
					id: "approval-deny",
					operationDigest: "digest-deny",
					planRevision: 1,
					operations: ["deploy"],
					approved: false,
					reason: "Not reviewed yet",
				},
			});
			const evaluation = await service.evaluateApproval("proj-approval-7", {
				operation: "deploy",
				operationDigest: "digest-deny",
				planRevision: 1,
			});
			expect(evaluation.approved).toBe(false);
			expect(evaluation.outcome).toBe("denied");
		} finally {
			service.close();
		}
	});

	it("rejects approvals without an authenticated actor, digest, operations, or revision binding", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			const revision = await createProject(service, "proj-approval-8");
			await expect(
				service.recordApproval({
					commandId: "cmd-bad-actor",
					expectedRevision: revision,
					actor: "   ",
					projectId: "proj-approval-8",
					input: {
						id: "bad-actor",
						operationDigest: "d",
						planRevision: 1,
						operations: ["model.invoke"],
						approved: true,
					},
				}),
			).rejects.toThrow(ValidationError);
			await expect(
				service.recordApproval({
					commandId: "cmd-bad-digest",
					expectedRevision: revision,
					actor: "owner:alice",
					projectId: "proj-approval-8",
					input: {
						id: "bad-digest",
						operationDigest: "  ",
						planRevision: 1,
						operations: ["model.invoke"],
						approved: true,
					},
				}),
			).rejects.toThrow(ValidationError);
			await expect(
				service.recordApproval({
					commandId: "cmd-bad-ops",
					expectedRevision: revision,
					actor: "owner:alice",
					projectId: "proj-approval-8",
					input: {
						id: "bad-ops",
						operationDigest: "d",
						planRevision: 1,
						operations: [],
						approved: true,
					},
				}),
			).rejects.toThrow(ValidationError);
			await expect(
				service.recordApproval({
					commandId: "cmd-bad-rev",
					expectedRevision: revision,
					actor: "owner:alice",
					projectId: "proj-approval-8",
					input: {
						id: "bad-rev",
						operationDigest: "d",
						operations: ["model.invoke"],
						approved: true,
					},
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});
});

describe("project budget ledger", () => {
	it("admits a reservation transactionally within the allocation", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-1");
			await allocate(service, "proj-budget-1", 10_000);
			const reservation = await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-1",
				reservationId: "res-1",
				upperBoundMinor: 3_000,
				operationDigest: "digest-op-1",
			});
			expect(reservation.status).toBe("reserved");
			expect(reservation.upperBoundMinor).toBe(3_000);
			const view = await service.getBudgetView("proj-budget-1");
			expect(view.allocationMinor).toBe(10_000);
			expect(view.availableMinor).toBe(7_000);
			expect(view.pricingVersion).toBe("pricing-2026-09");
		} finally {
			service.close();
		}
	});

	it("sequential admissions cannot exceed the available allocation (single-connection unit check)", async () => {
		// Limit of this test: service calls on one connection execute their
		// synchronous SQLite transactions one after another, so this proves
		// the admission arithmetic, not thread-level concurrency. Real
		// cross-connection contention is covered by the worker-based test
		// below ("cross-connection contention cannot exceed ...").
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-race");
			await allocate(service, "proj-budget-race", 10_000);
			const attempts = Array.from({ length: 5 }, (_, index) =>
				service.reserveBudget({
					actor: "owner:alice",
					projectId: "proj-budget-race",
					reservationId: `res-race-${index}`,
					upperBoundMinor: 3_000,
				}),
			);
			const outcomes = await Promise.allSettled(attempts);
			const admitted = outcomes.filter((o) => o.status === "fulfilled");
			const refused = outcomes.filter((o) => o.status === "rejected");
			expect(admitted.length).toBe(3);
			expect(refused.length).toBe(2);
			for (const rejection of refused) {
				expect(rejection).toMatchObject({ status: "rejected" });
				if (rejection.status === "rejected") {
					expect(rejection.reason).toBeInstanceOf(InsufficientBudgetError);
				}
			}
			const view = await service.getBudgetView("proj-budget-race");
			expect(view.activeReservedMinor).toBe(9_000);
			expect(view.availableMinor).toBe(1_000);
		} finally {
			service.close();
		}
	});

	it("cross-connection contention cannot exceed the available allocation", async () => {
		// Real concurrency: one worker thread (and OS-level SQLite
		// connection) per admission attempt. Each worker opens its own
		// SqliteConnection to the same file, so BEGIN IMMEDIATE lock
		// contention plus the 5s busy_timeout is exercised for real; the
		// atomic check-and-insert inside one transaction must serialize the
		// admissions. Allocation 10_000 with 4 x 4_000 attempts admits
		// exactly 2 and refuses 2 with InsufficientBudgetError semantics.
		const directory = mkdtempSync(join(tmpdir(), "project-budget-race-"));
		temporaryDirectories.push(directory);
		const databasePath = join(directory, "runtime.sqlite");
		const setup = await ProjectService.open(databasePath);
		try {
			await createProject(setup, "proj-budget-contention");
			await allocate(setup, "proj-budget-contention", 10_000);
		} finally {
			setup.close();
		}

		const workerPath = join(__dirname, "helpers", "budget-race-worker.ts");
		const attempts = [0, 1, 2, 3].map(
			(index) =>
				new Promise<{ ok: boolean; code?: string; message?: string; reservationId?: string }>((resolve, reject) => {
					const worker = new Worker(workerPath, {
						workerData: {
							databasePath,
							projectId: "proj-budget-contention",
							reservationId: `res-contention-${index}`,
							upperBoundMinor: 4_000,
							actor: "owner:alice",
						},
					});
					worker.on("message", (message) => {
						void worker.terminate().then(() => resolve(message));
					});
					worker.on("error", reject);
				}),
		);
		const outcomes = await Promise.all(attempts);
		const admitted = outcomes.filter((o) => o.ok);
		const refused = outcomes.filter((o) => !o.ok);
		expect(admitted.length).toBe(2);
		expect(refused.length).toBe(2);
		for (const refusal of refused) {
			expect(refusal.code).toBe("exceeds-available");
		}

		const verify = await ProjectService.open(databasePath);
		try {
			const view = await verify.getBudgetView("proj-budget-contention");
			expect(view.activeReservedMinor).toBe(8_000);
			expect(view.availableMinor).toBe(2_000);
		} finally {
			verify.close();
		}
	}, 30_000);

	it("refuses reservations with unknown cost instead of treating them as zero", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-unknown");
			await allocate(service, "proj-budget-unknown", 10_000);
			const refusal = await service
				.reserveBudget({
					actor: "owner:alice",
					projectId: "proj-budget-unknown",
					reservationId: "res-unknown",
				})
				.then(
					() => null,
					(error: unknown) => error,
				);
			expect(refusal).toBeInstanceOf(InsufficientBudgetError);
			expect((refusal as InsufficientBudgetError).code).toBe("unknown-upper-bound");
			const view = await service.getBudgetView("proj-budget-unknown");
			expect(view.activeReservedMinor).toBe(0);
			expect(view.availableMinor).toBe(10_000);
		} finally {
			service.close();
		}
	});

	it("refuses further spend when no defensible upper bound fits, disclosing limits", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-refuse");
			await allocate(service, "proj-budget-refuse", 5_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-refuse",
				reservationId: "res-inflight",
				upperBoundMinor: 4_000,
			});
			const refusal = await service
				.reserveBudget({
					actor: "owner:alice",
					projectId: "proj-budget-refuse",
					reservationId: "res-too-big",
					upperBoundMinor: 2_000,
				})
				.then(
					() => null,
					(error: unknown) => error,
				);
			expect(refusal).toBeInstanceOf(InsufficientBudgetError);
			const disclosure = (refusal as InsufficientBudgetError).disclosure;
			expect(disclosure.availableMinor).toBe(1_000);
			expect(disclosure.requestedUpperBoundMinor).toBe(2_000);
			expect(disclosure.inFlightMinor).toBe(4_000);
			expect(disclosure.limitNote).toMatch(/in flight/i);
			expect((refusal as Error).message).toMatch(/1_?000|1000/);
		} finally {
			service.close();
		}
	});

	it("records usage incrementally with stable usage IDs and settles once", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-settle");
			await allocate(service, "proj-budget-settle", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-settle",
				reservationId: "res-settle",
				upperBoundMinor: 5_000,
			});
			const first = await service.recordUsage({
				reservationId: "res-settle",
				usageId: "usage-stable-1",
				amountMinor: 1_200,
				tokensInput: 400,
				tokensOutput: 800,
				elapsedMs: 1_500,
				outcome: "completed",
			});
			expect(first.amountMinor).toBe(1_200);
			expect(first.tokensInput).toBe(400);
			expect(first.tokensOutput).toBe(800);

			const duplicate = await service.recordUsage({
				reservationId: "res-settle",
				usageId: "usage-stable-1",
				amountMinor: 1_200,
				tokensInput: 400,
				tokensOutput: 800,
				elapsedMs: 1_500,
				outcome: "completed",
			});
			expect(duplicate).toEqual(first);

			const settlement = await service.settleReservation({
				actor: "owner:alice",
				reservationId: "res-settle",
			});
			expect(settlement.spentMinor).toBe(1_200);
			expect(settlement.releasedMinor).toBe(3_800);

			const secondSettlement = await service.settleReservation({
				actor: "owner:alice",
				reservationId: "res-settle",
			});
			expect(secondSettlement).toEqual(settlement);

			const view = await service.getBudgetView("proj-budget-settle");
			expect(view.settledSpentMinor).toBe(1_200);
			expect(view.availableMinor).toBe(8_800);
		} finally {
			service.close();
		}
	});

	it("usage recorded before settle is not double-counted against availability", async () => {
		// The live reservation bound already covers the maximum future spend,
		// so incremental usage under a still-reserved reservation must not be
		// subtracted a second time: available stays allocation minus bound
		// until settle moves the known spend into settled totals.
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-presettle");
			await allocate(service, "proj-budget-presettle", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-presettle",
				reservationId: "res-presettle",
				upperBoundMinor: 5_000,
			});
			await service.recordUsage({
				reservationId: "res-presettle",
				usageId: "usage-presettle-1",
				amountMinor: 1_200,
				outcome: "completed",
			});
			const beforeSettle = await service.getBudgetView("proj-budget-presettle");
			expect(beforeSettle.settledSpentMinor).toBe(0);
			expect(beforeSettle.activeReservedMinor).toBe(5_000);
			expect(beforeSettle.availableMinor).toBe(5_000);

			const settlement = await service.settleReservation({
				actor: "owner:alice",
				reservationId: "res-presettle",
			});
			expect(settlement.spentMinor).toBe(1_200);
			const afterSettle = await service.getBudgetView("proj-budget-presettle");
			expect(afterSettle.settledSpentMinor).toBe(1_200);
			expect(afterSettle.availableMinor).toBe(8_800);
		} finally {
			service.close();
		}
	});

	it("rejects a conflicting payload under an already-used usage ID", async () => {
		const store = await ProjectStore.open(createDatabasePath());
		try {
			const service = new ProjectService(store);
			await createProject(service, "proj-budget-conflict");
			await allocate(service, "proj-budget-conflict", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-conflict",
				reservationId: "res-conflict",
				upperBoundMinor: 5_000,
			});
			const usage: RecordUsageInput = {
				reservationId: "res-conflict",
				usageId: "usage-conflict",
				amountMinor: 500,
				outcome: "completed",
			};
			await service.recordUsage(usage);
			await expect(service.recordUsage({ ...usage, amountMinor: 900 })).rejects.toThrow(
				/already recorded with different payload/,
			);
		} finally {
			store.close();
		}
	});

	it("records usage on failed attempts instead of dropping the cost", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-failed");
			await allocate(service, "proj-budget-failed", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-failed",
				reservationId: "res-failed",
				upperBoundMinor: 5_000,
			});
			await service.recordUsage({
				reservationId: "res-failed",
				usageId: "usage-failed-1",
				amountMinor: 700,
				outcome: "failed",
			});
			const settlement = await service.settleReservation({
				actor: "owner:alice",
				reservationId: "res-failed",
			});
			expect(settlement.spentMinor).toBe(700);
			const view = await service.getBudgetView("proj-budget-failed");
			expect(view.settledSpentMinor).toBe(700);
			expect(view.availableMinor).toBe(9_300);
		} finally {
			service.close();
		}
	});

	it("keeps unknown usage as unknown: excluded from spend, counted separately", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-unk-usage");
			await allocate(service, "proj-budget-unk-usage", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-unk-usage",
				reservationId: "res-unk",
				upperBoundMinor: 4_000,
			});
			const recorded = await service.recordUsage({
				reservationId: "res-unk",
				usageId: "usage-unknown-1",
				outcome: "completed",
			});
			expect(recorded.amountMinor).toBeNull();
			const view = await service.getBudgetView("proj-budget-unk-usage");
			expect(view.unknownUsageCount).toBe(1);
			expect(view.settledSpentMinor).toBe(0);
		} finally {
			service.close();
		}
	});

	it("reconciles interrupted reservations without re-executing them", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-reconcile");
			await allocate(service, "proj-budget-reconcile", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-reconcile",
				reservationId: "res-stale",
				upperBoundMinor: 6_000,
			});
			const released = await service.reconcileReservations({
				actor: "owner:alice",
				projectId: "proj-budget-reconcile",
				staleBefore: new Date(Date.now() + 60_000).toISOString(),
			});
			expect(released.map((r) => r.reservationId)).toContain("res-stale");
			const view = await service.getBudgetView("proj-budget-reconcile");
			expect(view.activeReservedMinor).toBe(0);
			expect(view.availableMinor).toBe(10_000);
			const events = await service.getProjectEvents("proj-budget-reconcile");
			expect(events.some((e) => e.type === "BudgetReservationReleased")).toBe(true);
		} finally {
			service.close();
		}
	});

	it("requires integer currency units and a pricing-version reference", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-units");
			await expect(
				service.allocateBudget({
					actor: "owner:alice",
					projectId: "proj-budget-units",
					amountMinor: 10.5,
					currency: "USD",
					pricingVersion: "pricing-2026-09",
				}),
			).rejects.toThrow(ValidationError);
			await expect(
				service.allocateBudget({
					actor: "owner:alice",
					projectId: "proj-budget-units",
					amountMinor: 1_000,
					currency: "USD",
					pricingVersion: "   ",
				}),
			).rejects.toThrow(ValidationError);
			await allocate(service, "proj-budget-units", 1_000);
			await expect(
				service.reserveBudget({
					actor: "owner:alice",
					projectId: "proj-budget-units",
					reservationId: "res-frac",
					upperBoundMinor: 1.5,
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("persists budget events in the same project event stream", async () => {
		const service = await ProjectService.open(createDatabasePath());
		try {
			await createProject(service, "proj-budget-events");
			await allocate(service, "proj-budget-events", 10_000);
			await service.reserveBudget({
				actor: "owner:alice",
				projectId: "proj-budget-events",
				reservationId: "res-ev",
				upperBoundMinor: 2_000,
			});
			await service.recordUsage({
				reservationId: "res-ev",
				usageId: "usage-ev-1",
				amountMinor: 500,
				outcome: "completed",
			});
			await service.settleReservation({ actor: "owner:alice", reservationId: "res-ev" });
			const events = await service.getProjectEvents("proj-budget-events");
			const types = events.map((e) => e.type);
			expect(types).toContain("BudgetAllocated");
			expect(types).toContain("BudgetReserved");
			expect(types).toContain("BudgetUsageRecorded");
			expect(types).toContain("BudgetSettled");
		} finally {
			service.close();
		}
	});

	it("keeps the runtime dependency arrow CLI-ward: new modules import no outer CLI code", () => {
		for (const module of ["budget.ts", "approvals.ts"]) {
			const source = readFileSync(join(__dirname, "..", "src", "project", module), "utf8");
			expect(source).not.toContain("apps/cli");
			expect(source).not.toContain("@engineering-runtime/cli");
		}
	});
});
