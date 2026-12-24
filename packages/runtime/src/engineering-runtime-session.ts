import { randomUUID } from "node:crypto";
import { ArtifactStore } from "./artifact-store.ts";
import { type CompatibilityEventSource, type DeferredRecord, TaskIngestionJournal } from "./task-ingestion-journal.ts";
import {
	type EngineeringTaskSnapshot,
	type OpaqueProviderContinuation,
	type TaskCompaction,
	type TaskExtensionObservation,
	type TaskObservation,
	type TaskRunDecision,
	type TaskRunOutcome,
	type TaskSessionAttachment,
	TaskStore,
} from "./task-store.ts";
import {
	type VerificationEvidence,
	VerificationGate,
	type VerificationPlan,
	type VerificationResult,
} from "./verification.ts";

export interface EngineeringRuntimeSessionOptions {
	databasePath: string;
	artifactDirectory: string;
	journalPath: string;
	attachment: TaskSessionAttachment;
	taskId?: string;
	parentTaskId?: string;
	onReconciliationRequired?: (record: DeferredRecord, error: unknown) => void;
}

/**
 * Runtime-owned lifecycle facade for one durable EngineeringTask.
 *
 * During migration, compatibility transcript writes happen first. Derived task
 * writes therefore use an explicit outbox when the runtime store is unavailable;
 * a successful compatibility interaction is never changed retroactively.
 */
export class EngineeringRuntimeSession {
	readonly taskId: string;
	readonly attachment: TaskSessionAttachment;
	private readonly store: TaskStore;
	private readonly artifacts: ArtifactStore;
	private readonly journal: TaskIngestionJournal;
	private readonly onReconciliationRequired: (record: DeferredRecord, error: unknown) => void;
	private closed = false;

	private constructor(
		store: TaskStore,
		artifacts: ArtifactStore,
		journal: TaskIngestionJournal,
		task: EngineeringTaskSnapshot,
		attachment: TaskSessionAttachment,
		onReconciliationRequired?: (record: DeferredRecord, error: unknown) => void,
	) {
		this.store = store;
		this.artifacts = artifacts;
		this.journal = journal;
		this.taskId = task.id;
		this.attachment = attachment;
		this.onReconciliationRequired =
			onReconciliationRequired ??
			((record) =>
				process.emitWarning(`EngineeringTask reconciliation required for ${describeDeferredRecord(record)}`));
	}

	static async open(options: EngineeringRuntimeSessionOptions): Promise<EngineeringRuntimeSession> {
		if (options.taskId && options.parentTaskId) {
			throw new Error("taskId and parentTaskId are mutually exclusive");
		}
		const store = await TaskStore.open(options.databasePath);
		try {
			const artifacts = new ArtifactStore(options.artifactDirectory);
			const journal = new TaskIngestionJournal(options.journalPath);
			journal.reconcile(store, artifacts);
			const task = options.parentTaskId
				? store.forkTask(options.parentTaskId, options.attachment)
				: store.ensureTask(options.attachment, options.taskId);
			return new EngineeringRuntimeSession(
				store,
				artifacts,
				journal,
				task,
				options.attachment,
				options.onReconciliationRequired,
			);
		} catch (error) {
			store.close();
			throw error;
		}
	}

	createRunId(): string {
		return randomUUID();
	}

	snapshot(): EngineeringTaskSnapshot {
		this.assertOpen();
		const snapshot = this.store.getTask(this.taskId);
		if (!snapshot) throw new Error(`EngineeringTask disappeared: ${this.taskId}`);
		return snapshot;
	}

	recordCompatibilityInput(source: CompatibilityEventSource, text: string): void {
		const deferred = { type: "input" as const, taskId: this.taskId, source, text };
		try {
			this.assertOpen();
			this.store.recordInput(this.taskId, source.entryId, source.entryId, text);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordCompatibilityToolResult(
		source: CompatibilityEventSource,
		body: string,
		metadata: Record<string, unknown>,
		mediaType = "text/plain; charset=utf-8",
	): void {
		const artifactId = source.entryId;
		const deferred = {
			type: "artifact" as const,
			taskId: this.taskId,
			source,
			artifactId,
			body,
			mediaType,
			artifact: metadata,
		};
		try {
			this.assertOpen();
			const reference = this.artifacts.putText(body, mediaType);
			this.store.recordArtifact(this.taskId, artifactId, { ...metadata, ...reference }, { ...source });
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordCompatibilityAssistant(source: CompatibilityEventSource, text: string): void {
		const deferred = {
			type: "context-observation" as const,
			taskId: this.taskId,
			observationId: source.entryId,
			role: "assistant" as const,
			text,
			source,
		};
		try {
			this.assertOpen();
			this.store.recordContextObservation(this.taskId, source.entryId, "assistant", text, source.entryId);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	/**
	 * Persist a provider-neutral continuation observation. The compatibility transcript
	 * may already have settled; a runtime failure is therefore journalled, not thrown.
	 */
	recordObservation(observation: TaskObservation): void {
		const deferred = { type: "observation" as const, taskId: this.taskId, observation };
		try {
			this.assertOpen();
			this.store.recordObservation(this.taskId, observation);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordCompaction(compaction: TaskCompaction): void {
		const deferred = { type: "compaction" as const, taskId: this.taskId, compaction };
		try {
			this.assertOpen();
			this.store.recordCompaction(this.taskId, compaction);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordRunDecision(decision: TaskRunDecision): void {
		const deferred = { type: "run-decision" as const, taskId: this.taskId, decision };
		try {
			this.assertOpen();
			this.store.recordRunDecision(this.taskId, decision);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordExtensionObservation(observation: TaskExtensionObservation): void {
		const deferred = { type: "extension-observation" as const, taskId: this.taskId, observation };
		try {
			this.assertOpen();
			this.store.recordExtensionObservation(this.taskId, observation);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordOpaqueProviderContinuation(continuation: OpaqueProviderContinuation): void {
		const deferred = { type: "provider-continuation" as const, taskId: this.taskId, continuation };
		try {
			this.assertOpen();
			this.store.recordOpaqueProviderContinuation(this.taskId, continuation);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordCompatibilityRunSettlement(runId: string, outcome: TaskRunOutcome, source: CompatibilityEventSource): void {
		const deferred = { type: "run-settlement" as const, taskId: this.taskId, runId, outcome, source };
		try {
			this.assertOpen();
			this.store.recordRunSettled(this.taskId, runId, outcome, { ...source });
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordExecution(toolCallId: string, execution: Record<string, unknown>): void {
		const source: CompatibilityEventSource = {
			system: "compatibility-session",
			sessionId: this.attachment.sessionId,
			entryId: `execution:${toolCallId}`,
			kind: "tool-execution",
			runId: typeof execution.runId === "string" ? execution.runId : undefined,
			toolCallId,
			toolName: typeof execution.toolName === "string" ? execution.toolName : undefined,
		};
		const deferred = { type: "execution" as const, taskId: this.taskId, toolCallId, execution, source };
		try {
			this.assertOpen();
			this.store.recordExecution(this.taskId, toolCallId, execution);
		} catch (error) {
			this.defer(deferred, error);
		}
	}

	recordVerification(evidenceId: string, evidence: Record<string, unknown>): void {
		this.assertOpen();
		this.store.recordVerification(this.taskId, evidenceId, evidence);
	}

	verifyAndSettle(plan: VerificationPlan, evidence: readonly VerificationEvidence[]): VerificationResult {
		this.assertOpen();
		for (const item of evidence) {
			this.store.recordVerification(this.taskId, item.id, {
				...item,
				trusted: false,
				source: "session-claim",
			});
		}
		const result = new VerificationGate().evaluate(plan, evidence);
		this.store.setStatus(this.taskId, result.passed ? "completed" : "failed");
		return result;
	}

	setStatus(status: EngineeringTaskSnapshot["status"]): EngineeringTaskSnapshot {
		this.assertOpen();
		return this.store.setStatus(this.taskId, status);
	}

	close(): void {
		if (this.closed) return;
		this.store.close();
		this.closed = true;
	}

	private defer(record: DeferredRecord, error: unknown): void {
		try {
			this.journal.append(record);
		} catch (journalError) {
			this.reportReconciliationRequired(
				record,
				new AggregateError([error, journalError], "Task outbox write failed"),
			);
			return;
		}
		this.reportReconciliationRequired(record, error);
	}

	private reportReconciliationRequired(record: DeferredRecord, error: unknown): void {
		try {
			this.onReconciliationRequired(record, error);
		} catch {
			// Observability callbacks cannot change the already-settled compatibility interaction.
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("EngineeringRuntimeSession is closed");
	}
}

function describeDeferredRecord(record: DeferredRecord): string {
	if ("source" in record) return record.source.entryId;
	if ("observation" in record) return record.observation.id;
	if ("compaction" in record) return record.compaction.id;
	if ("decision" in record) return record.decision.id;
	if ("continuation" in record) return record.continuation.id;
	const fallback = record as unknown as { taskId: string; type: string };
	return `${fallback.taskId}:${fallback.type}`;
}
