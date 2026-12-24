import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ArtifactStore } from "./artifact-store.ts";
import type {
	OpaqueProviderContinuation,
	TaskCompaction,
	TaskExtensionObservation,
	TaskObservation,
	TaskRunDecision,
	TaskStore,
} from "./task-store.ts";

export interface CompatibilityEventSource {
	system: "compatibility-session";
	sessionId: string;
	entryId: string;
	kind:
		| "assistant-message"
		| "tool-result"
		| "tool-execution"
		| "user-message"
		| "run-settlement"
		| "compaction"
		| "run-decision"
		| "extension-observation"
		| "provider-continuation";
	runId?: string;
	toolCallId?: string;
	toolName?: string;
}

/**
 * A deferred artifact write. The serialized compatibility result is retained only until its
 * content-addressed body and corresponding task event have both been recorded.
 */
export interface DeferredToolResultArtifact {
	type: "artifact";
	taskId: string;
	source: CompatibilityEventSource;
	artifactId: string;
	body: string;
	mediaType: string;
	artifact: Record<string, unknown>;
}

export interface DeferredTaskInput {
	type: "input";
	taskId: string;
	source: CompatibilityEventSource;
	text: string;
}

export interface DeferredRunSettlement {
	type: "run-settlement";
	taskId: string;
	runId: string;
	outcome: "completed" | "failed" | "aborted";
	source: CompatibilityEventSource;
}

export interface DeferredExecution {
	type: "execution";
	taskId: string;
	toolCallId: string;
	execution: Record<string, unknown>;
	source: CompatibilityEventSource;
}

export interface DeferredContextObservation {
	type: "context-observation";
	taskId: string;
	observationId: string;
	role: "assistant";
	text: string;
	source: CompatibilityEventSource;
}

export interface DeferredObservation {
	type: "observation";
	taskId: string;
	observation: TaskObservation;
}

export interface DeferredCompaction {
	type: "compaction";
	taskId: string;
	compaction: TaskCompaction;
}

export interface DeferredRunDecision {
	type: "run-decision";
	taskId: string;
	decision: TaskRunDecision;
}

export interface DeferredExtensionObservation {
	type: "extension-observation";
	taskId: string;
	observation: TaskExtensionObservation;
}

export interface DeferredOpaqueContinuation {
	type: "provider-continuation";
	taskId: string;
	continuation: OpaqueProviderContinuation;
}

export type DeferredRecord =
	| DeferredToolResultArtifact
	| DeferredTaskInput
	| DeferredRunSettlement
	| DeferredExecution
	| DeferredContextObservation
	| DeferredObservation
	| DeferredCompaction
	| DeferredRunDecision
	| DeferredExtensionObservation
	| DeferredOpaqueContinuation;

/**
 * Transitional outbox for state derived from the compatibility transcript, which owns the live
 * interaction; this journal makes a failed runtime-state write observable and
 * replayable without changing that interaction's result.
 */
export class TaskIngestionJournal {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	append(record: DeferredRecord): void {
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "a" });
	}

	reconcile(taskStore: TaskStore, artifactStore: ArtifactStore): number {
		const records = this.read();
		const remaining: DeferredRecord[] = [];
		let recovered = 0;
		for (const record of records) {
			try {
				if (record.type === "input") {
					taskStore.recordInput(record.taskId, record.source.entryId, record.source.entryId, record.text);
				} else if (record.type === "artifact") {
					const reference = artifactStore.putText(record.body, record.mediaType);
					taskStore.recordArtifact(
						record.taskId,
						record.artifactId,
						{ ...record.artifact, ...reference },
						{ ...record.source },
					);
				} else if (record.type === "run-settlement") {
					taskStore.recordRunSettled(record.taskId, record.runId, record.outcome, { ...record.source });
				} else if (record.type === "execution") {
					taskStore.recordExecution(record.taskId, record.toolCallId, record.execution);
				} else if (record.type === "observation") {
					taskStore.recordObservation(record.taskId, record.observation);
				} else if (record.type === "compaction") {
					taskStore.recordCompaction(record.taskId, record.compaction);
				} else if (record.type === "run-decision") {
					taskStore.recordRunDecision(record.taskId, record.decision);
				} else if (record.type === "extension-observation") {
					taskStore.recordExtensionObservation(record.taskId, record.observation);
				} else if (record.type === "provider-continuation") {
					taskStore.recordOpaqueProviderContinuation(record.taskId, record.continuation);
				} else {
					taskStore.recordContextObservation(
						record.taskId,
						record.observationId,
						record.role,
						record.text,
						record.source.entryId,
					);
				}
				recovered++;
			} catch {
				remaining.push(record);
			}
		}
		this.replace(remaining);
		return recovered;
	}

	private read(): DeferredRecord[] {
		if (!existsSync(this.path)) return [];
		return readFileSync(this.path, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					const value = JSON.parse(line) as unknown;
					return isDeferredRecord(value) ? [value] : [];
				} catch {
					return [];
				}
			});
	}

	private replace(records: DeferredRecord[]): void {
		if (records.length === 0) {
			if (existsSync(this.path)) writeFileSync(this.path, "", "utf8");
			return;
		}
		mkdirSync(dirname(this.path), { recursive: true });
		const temporaryPath = `${this.path}.${process.pid}.tmp`;
		writeFileSync(temporaryPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
		renameSync(temporaryPath, this.path);
	}
}

function isDeferredRecord(value: unknown): value is DeferredRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (record.type === "input") {
		return (
			typeof record.taskId === "string" && typeof record.text === "string" && isSource(record.source, "user-message")
		);
	}
	if (record.type === "run-settlement") {
		return (
			typeof record.taskId === "string" &&
			typeof record.runId === "string" &&
			(record.outcome === "completed" || record.outcome === "failed" || record.outcome === "aborted") &&
			isSource(record.source, "run-settlement")
		);
	}
	if (record.type === "execution") {
		return (
			typeof record.taskId === "string" &&
			typeof record.toolCallId === "string" &&
			typeof record.execution === "object" &&
			record.execution !== null &&
			isSource(record.source, "tool-execution")
		);
	}
	if (record.type === "context-observation") {
		return (
			typeof record.taskId === "string" &&
			typeof record.observationId === "string" &&
			record.role === "assistant" &&
			typeof record.text === "string" &&
			isSource(record.source, "assistant-message")
		);
	}
	if (record.type === "observation") {
		return typeof record.taskId === "string" && isTaskObservation(record.observation);
	}
	if (record.type === "compaction") {
		return typeof record.taskId === "string" && isTaskCompaction(record.compaction);
	}
	if (record.type === "run-decision") {
		return typeof record.taskId === "string" && isTaskRunDecision(record.decision);
	}
	if (record.type === "extension-observation") {
		return typeof record.taskId === "string" && isTaskExtensionObservation(record.observation);
	}
	if (record.type === "provider-continuation") {
		return typeof record.taskId === "string" && isOpaqueProviderContinuation(record.continuation);
	}
	return (
		record.type === "artifact" &&
		typeof record.taskId === "string" &&
		typeof record.artifactId === "string" &&
		typeof record.body === "string" &&
		typeof record.mediaType === "string" &&
		typeof record.artifact === "object" &&
		record.artifact !== null &&
		isSource(record.source, "tool-result")
	);
}

function isTaskObservation(value: unknown): value is TaskObservation {
	if (typeof value !== "object" || value === null) return false;
	const observation = value as Partial<TaskObservation>;
	return (
		typeof observation.id === "string" &&
		typeof observation.kind === "string" &&
		typeof observation.role === "string" &&
		Array.isArray(observation.content) &&
		typeof observation.createdAt === "string" &&
		typeof observation.source === "object" &&
		observation.source !== null
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isTaskCompaction(value: unknown): value is TaskCompaction {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.summary === "string" &&
		Array.isArray(value.inputObservationIds) &&
		value.inputObservationIds.every((id) => typeof id === "string") &&
		typeof value.producer === "string" &&
		typeof value.producerVersion === "string" &&
		isRecord(value.source)
	);
}

function isTaskRunDecision(value: unknown): value is TaskRunDecision {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.runId === "string" &&
		(value.kind === "retry" || value.kind === "cancellation") &&
		["scheduled", "attempted", "completed", "cancelled", "rejected"].includes(String(value.decision)) &&
		isRecord(value.source)
	);
}

function isTaskExtensionObservation(value: unknown): value is TaskExtensionObservation {
	if (!isRecord(value)) return false;
	const content = value.content;
	return (
		typeof value.id === "string" &&
		typeof value.extension === "string" &&
		["context", "display", "private"].includes(String(value.scope)) &&
		Array.isArray(content) &&
		isRecord(value.source)
	);
}

function isOpaqueProviderContinuation(value: unknown): value is OpaqueProviderContinuation {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.provider === "string" &&
		typeof value.model === "string" &&
		Array.isArray(value.capabilities) &&
		value.capabilities.every((capability) => typeof capability === "string") &&
		value.canonical === false &&
		isRecord(value.source)
	);
}

function isSource(value: unknown, kind: CompatibilityEventSource["kind"]): value is CompatibilityEventSource {
	if (typeof value !== "object" || value === null) return false;
	const source = value as Partial<CompatibilityEventSource>;
	return (
		source.system === "compatibility-session" &&
		typeof source.sessionId === "string" &&
		typeof source.entryId === "string" &&
		source.kind === kind
	);
}
