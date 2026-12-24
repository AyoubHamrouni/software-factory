import { describe, expect, it } from "vitest";
import { projectTaskTelemetry, type TaskEvent, type TaskTelemetry } from "../src/index.ts";

describe("Telemetry built on task events (Task 2)", () => {
	const sampleEvents: TaskEvent[] = [
		{
			sequence: 1,
			taskId: "task-telemetry-1",
			type: "TaskCreated",
			idempotencyKey: "task-created:task-telemetry-1",
			payload: {
				id: "task-telemetry-1",
				workspaceCwd: "/workspace/project",
				status: "active",
			},
			occurredAt: "2026-09-21T10:00:00.000Z",
		},
		{
			sequence: 2,
			taskId: "task-telemetry-1",
			type: "ExecutionRecorded",
			idempotencyKey: "exec:task-telemetry-1:call-1",
			payload: {
				toolCallId: "call-1",
				execution: {
					toolName: "bash",
					status: "completed",
					usage: {
						totalTokens: 1200,
						cost: { input: 0.003, output: 0.006, total: 0.009 },
					},
				},
			},
			occurredAt: "2026-09-21T10:00:05.000Z",
		},
		{
			sequence: 3,
			taskId: "task-telemetry-1",
			type: "ExecutionRecorded",
			idempotencyKey: "exec:task-telemetry-1:call-2",
			payload: {
				toolCallId: "call-2",
				execution: {
					toolName: "read",
					status: "completed",
					estimatedTokens: 300,
					cost: { input: 0.001, output: 0.001, total: 0.002 },
				},
			},
			occurredAt: "2026-09-21T10:00:08.000Z",
		},
		{
			sequence: 4,
			taskId: "task-telemetry-1",
			type: "ExecutionRecorded",
			idempotencyKey: "exec:task-telemetry-1:call-3",
			payload: {
				toolCallId: "call-3",
				execution: {
					toolName: "bash",
					status: "completed",
					tokens: 500,
					cost: 0.004,
				},
			},
			occurredAt: "2026-09-21T10:00:15.000Z",
		},
		{
			sequence: 5,
			taskId: "task-telemetry-1",
			type: "TaskDelegated",
			idempotencyKey: "delegated:task-telemetry-1:child-1",
			payload: {
				parentTaskId: "task-telemetry-1",
				childTaskId: "child-subtask-1",
				contract: { objective: "sub-problem 1" },
			},
			occurredAt: "2026-09-21T10:00:20.000Z",
		},
		{
			sequence: 6,
			taskId: "task-telemetry-1",
			type: "VerificationRecorded",
			idempotencyKey: "verify:task-telemetry-1:test-1",
			payload: {
				evidenceId: "test-1",
				evidence: {
					kind: "test",
					passed: true,
					summary: "unit tests passed",
				},
			},
			occurredAt: "2026-09-21T10:00:25.000Z",
		},
		{
			sequence: 7,
			taskId: "task-telemetry-1",
			type: "VerificationRecorded",
			idempotencyKey: "verify:task-telemetry-1:lint-1",
			payload: {
				evidenceId: "lint-1",
				evidence: {
					kind: "lint",
					passed: false,
					summary: "lint error found",
				},
			},
			occurredAt: "2026-09-21T10:00:28.000Z",
		},
		{
			sequence: 8,
			taskId: "task-telemetry-1",
			type: "TaskRunSettled",
			idempotencyKey: "settled:task-telemetry-1:run-1",
			payload: {
				runId: "run-1",
				outcome: "completed",
				cost: { input: 0.002, output: 0.003, total: 0.005 },
			},
			occurredAt: "2026-09-21T10:00:30.000Z",
		},
	];

	it("projects cost, latency, tool calls, and outcome from task events alone", () => {
		const telemetry: TaskTelemetry = projectTaskTelemetry(sampleEvents);

		expect(telemetry.taskId).toBe("task-telemetry-1");
		expect(telemetry.outcome).toBe("completed");
		expect(telemetry.totalEvents).toBe(8);
		// 10:00:00.000Z to 10:00:30.000Z is 30,000ms
		expect(telemetry.wallTimeMs).toBe(30000);
		expect(telemetry.startedAt).toBe("2026-09-21T10:00:00.000Z");
		expect(telemetry.completedAt).toBe("2026-09-21T10:00:30.000Z");

		// Tool calls
		expect(telemetry.totalToolCalls).toBe(3);
		expect(telemetry.toolCallsByName).toEqual({
			bash: 2,
			read: 1,
		});

		// Tokens: 1200 (call-1) + 300 (call-2) + 500 (call-3) = 2000
		expect(telemetry.estimatedTokens).toBe(2000);

		// Cost:
		// call-1: input 0.003, output 0.006, total 0.009
		// call-2: input 0.001, output 0.001, total 0.002
		// call-3: total 0.004
		// run-1: input 0.002, output 0.003, total 0.005
		// sum input = 0.006, sum output = 0.010, sum total = 0.020
		expect(telemetry.cost.input).toBe(0.006);
		expect(telemetry.cost.output).toBe(0.01);
		expect(telemetry.cost.total).toBe(0.02);

		// Verifications
		expect(telemetry.verificationsCount).toEqual({
			passed: 1,
			failed: 1,
		});

		// Subtasks
		expect(telemetry.subtasksCount).toBe(1);
	});

	it("determinism: rebuilding projection twice on identical events yields deep-equal output", () => {
		const proj1 = projectTaskTelemetry(sampleEvents);
		const proj2 = projectTaskTelemetry(sampleEvents);

		expect(proj1).toEqual(proj2);
		expect(JSON.stringify(proj1)).toBe(JSON.stringify(proj2));
	});

	it("events remain authoritative: modifying or deleting telemetry does not affect task state", () => {
		const telemetry = projectTaskTelemetry(sampleEvents);

		// Mutate projection object
		telemetry.cost.total = 999999;
		telemetry.outcome = "fake-outcome";
		telemetry.toolCallsByName.bash = 0;

		// Re-projecting from immutable events yields pristine values
		const freshTelemetry = projectTaskTelemetry(sampleEvents);
		expect(freshTelemetry.cost.total).toBe(0.02);
		expect(freshTelemetry.outcome).toBe("completed");
		expect(freshTelemetry.toolCallsByName.bash).toBe(2);

		// Events themselves are unchanged
		expect(sampleEvents[0].payload.status).toBe("active");
		expect(sampleEvents[7].payload.outcome).toBe("completed");
	});

	it("handles active/unfinished tasks without completedAt", () => {
		const activeEvents: TaskEvent[] = [
			{
				sequence: 1,
				taskId: "task-active",
				type: "TaskCreated",
				idempotencyKey: "created",
				payload: { id: "task-active", workspaceCwd: "/workspace" },
				occurredAt: "2026-09-21T12:00:00.000Z",
			},
			{
				sequence: 2,
				taskId: "task-active",
				type: "ExecutionRecorded",
				idempotencyKey: "call",
				payload: { toolCallId: "c1", toolName: "edit" },
				occurredAt: "2026-09-21T12:00:10.000Z",
			},
		];

		const telemetry = projectTaskTelemetry(activeEvents);
		expect(telemetry.taskId).toBe("task-active");
		expect(telemetry.outcome).toBe("active");
		expect(telemetry.completedAt).toBeUndefined();
		expect(telemetry.wallTimeMs).toBe(10000);
		expect(telemetry.totalToolCalls).toBe(1);
		expect(telemetry.toolCallsByName).toEqual({ edit: 1 });
		expect(telemetry.verificationsCount).toEqual({ passed: 0, failed: 0 });
	});

	it("handles empty events array safely", () => {
		const telemetry = projectTaskTelemetry([]);
		expect(telemetry.taskId).toBe("");
		expect(telemetry.outcome).toBe("unknown");
		expect(telemetry.totalEvents).toBe(0);
		expect(telemetry.wallTimeMs).toBe(0);
		expect(telemetry.startedAt).toBe("");
		expect(telemetry.completedAt).toBeUndefined();
		expect(telemetry.totalToolCalls).toBe(0);
		expect(telemetry.toolCallsByName).toEqual({});
		expect(telemetry.estimatedTokens).toBe(0);
		expect(telemetry.cost).toEqual({ input: 0, output: 0, total: 0 });
		expect(telemetry.verificationsCount).toEqual({ passed: 0, failed: 0 });
		expect(telemetry.subtasksCount).toBe(0);
	});
});
