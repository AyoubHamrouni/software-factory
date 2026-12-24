import type { TaskEvent } from "../task-store.ts";

export interface TaskTelemetry {
	taskId: string;
	outcome: string;
	totalEvents: number;
	wallTimeMs: number;
	startedAt: string;
	completedAt?: string;
	totalToolCalls: number;
	toolCallsByName: Record<string, number>;
	estimatedTokens: number;
	cost: {
		input: number;
		output: number;
		total: number;
	};
	verificationsCount: {
		passed: number;
		failed: number;
	};
	subtasksCount: number;
}

function roundCost(num: number): number {
	return Math.round((num + Number.EPSILON) * 1e6) / 1e6;
}

function extractCostAndTokens(obj: unknown, costAcc: { input: number; output: number; total: number }): number {
	if (!obj || typeof obj !== "object") return 0;
	const record = obj as Record<string, unknown>;
	let tokens = 0;

	// 1. Tokens
	if (typeof record.estimatedTokens === "number") {
		tokens += record.estimatedTokens;
	} else if (typeof record.tokens === "number") {
		tokens += record.tokens;
	} else if (record.tokens && typeof record.tokens === "object") {
		const t = record.tokens as Record<string, unknown>;
		if (typeof t.total === "number") {
			tokens += t.total;
		} else {
			tokens += (typeof t.input === "number" ? t.input : 0) + (typeof t.output === "number" ? t.output : 0);
		}
	}

	if (record.usage && typeof record.usage === "object") {
		const u = record.usage as Record<string, unknown>;
		if (typeof u.totalTokens === "number") {
			tokens += u.totalTokens;
		} else if (typeof u.total === "number") {
			tokens += u.total;
		} else {
			tokens += (typeof u.input === "number" ? u.input : 0) + (typeof u.output === "number" ? u.output : 0);
		}

		if (u.cost && typeof u.cost === "object") {
			const uc = u.cost as Record<string, unknown>;
			const inputCost = typeof uc.input === "number" ? uc.input : 0;
			const outputCost = typeof uc.output === "number" ? uc.output : 0;
			const totalCost = typeof uc.total === "number" ? uc.total : inputCost + outputCost;
			costAcc.input += inputCost;
			costAcc.output += outputCost;
			costAcc.total += totalCost;
		}
	}

	if (record.metrics && typeof record.metrics === "object") {
		const m = record.metrics as Record<string, unknown>;
		if (typeof m.tokens === "number") {
			tokens += m.tokens;
		} else if (typeof m.estimatedTokens === "number") {
			tokens += m.estimatedTokens;
		}
		if (m.cost && typeof m.cost === "object") {
			const mc = m.cost as Record<string, unknown>;
			const inputCost = typeof mc.input === "number" ? mc.input : 0;
			const outputCost = typeof mc.output === "number" ? mc.output : 0;
			const totalCost = typeof mc.total === "number" ? mc.total : inputCost + outputCost;
			costAcc.input += inputCost;
			costAcc.output += outputCost;
			costAcc.total += totalCost;
		}
	}

	// 2. Cost
	if (record.cost !== undefined) {
		if (typeof record.cost === "number") {
			costAcc.total += record.cost;
		} else if (typeof record.cost === "object" && record.cost !== null) {
			const c = record.cost as Record<string, unknown>;
			const inputCost = typeof c.input === "number" ? c.input : 0;
			const outputCost = typeof c.output === "number" ? c.output : 0;
			const totalCost = typeof c.total === "number" ? c.total : inputCost + outputCost;
			costAcc.input += inputCost;
			costAcc.output += outputCost;
			costAcc.total += totalCost;
		}
	}

	return tokens;
}

/**
 * Deterministically projects task telemetry from an immutable TaskEvent stream.
 *
 * Projections are disposable views over events; events remain the sole authoritative
 * source of task truth.
 */
export function projectTaskTelemetry(events: readonly TaskEvent[]): TaskTelemetry {
	let taskId = "";
	let outcome = "unknown";
	let startedAt = "";
	let completedAt: string | undefined;
	let totalToolCalls = 0;
	const toolCallsByName: Record<string, number> = {};
	let estimatedTokens = 0;
	const cost = { input: 0, output: 0, total: 0 };
	const verificationsCount = { passed: 0, failed: 0 };
	const subtaskIds = new Set<string>();
	let anonymousSubtasks = 0;

	if (events.length > 0) {
		taskId = events[0].taskId;
		startedAt = events[0].occurredAt;
	}

	for (const event of events) {
		if (!taskId && event.taskId) {
			taskId = event.taskId;
		}

		if (event.type === "TaskCreated") {
			if (typeof event.payload.id === "string") {
				taskId = event.payload.id;
			}
			if (event.occurredAt) {
				startedAt = event.occurredAt;
			}
			outcome = typeof event.payload.status === "string" ? event.payload.status : "active";
		} else if (event.type === "TaskStatusChanged") {
			if (typeof event.payload.status === "string") {
				outcome = event.payload.status;
				if (outcome === "completed" || outcome === "failed" || outcome === "aborted") {
					completedAt = event.occurredAt;
				}
			}
		} else if (event.type === "TaskRunSettled") {
			if (typeof event.payload.outcome === "string") {
				outcome = event.payload.outcome;
				completedAt = event.occurredAt;
			}
		} else if (event.type === "ExecutionRecorded") {
			totalToolCalls++;
			const execution = (event.payload.execution ?? {}) as Record<string, unknown>;
			const toolName =
				(typeof execution.toolName === "string" && execution.toolName) ||
				(typeof execution.name === "string" && execution.name) ||
				(typeof execution.tool === "string" && execution.tool) ||
				(typeof event.payload.toolName === "string" && event.payload.toolName) ||
				"unknown";
			toolCallsByName[toolName] = (toolCallsByName[toolName] ?? 0) + 1;

			estimatedTokens += extractCostAndTokens(execution, cost);
		} else if (event.type === "VerificationRecorded") {
			const evidence = (event.payload.evidence ?? {}) as Record<string, unknown>;
			const passed =
				typeof evidence.passed === "boolean"
					? evidence.passed
					: typeof event.payload.passed === "boolean"
						? event.payload.passed
						: undefined;

			if (passed === true) {
				verificationsCount.passed++;
			} else if (passed === false) {
				verificationsCount.failed++;
			}
		} else if (event.type === "TaskDelegated") {
			const childTaskId = typeof event.payload.childTaskId === "string" ? event.payload.childTaskId : undefined;
			if (childTaskId && childTaskId !== taskId) {
				subtaskIds.add(childTaskId);
			} else if (childTaskId === undefined && event.payload.contract) {
				anonymousSubtasks++;
			}
		}

		// Also extract any cost or token numbers from event payload
		estimatedTokens += extractCostAndTokens(event.payload, cost);
	}

	// Compute deterministic wallTimeMs from timestamps alone
	let wallTimeMs = 0;
	if (startedAt) {
		const startMs = Date.parse(startedAt);
		const endTimestamp = completedAt ?? (events.length > 0 ? events[events.length - 1].occurredAt : undefined);
		if (endTimestamp) {
			const endMs = Date.parse(endTimestamp);
			if (!Number.isNaN(startMs) && !Number.isNaN(endMs)) {
				wallTimeMs = Math.max(0, endMs - startMs);
			}
		}
	}

	return {
		taskId,
		outcome,
		totalEvents: events.length,
		wallTimeMs,
		startedAt,
		completedAt,
		totalToolCalls,
		toolCallsByName,
		estimatedTokens,
		cost: {
			input: roundCost(cost.input),
			output: roundCost(cost.output),
			total: roundCost(cost.total),
		},
		verificationsCount,
		subtasksCount: subtaskIds.size + anonymousSubtasks,
	};
}
