import { randomUUID } from "node:crypto";
import type { Capability, CapabilityGrant, FilesystemScope, NetworkScope, ProcessScope } from "./capability-policy.ts";
import type { ContextBudget, ContextPurpose } from "./context.ts";
import { SqliteConnection, type SqliteDatabase } from "./storage/sqlite.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export type EngineeringTaskStatus = "active" | "completed" | "failed" | "aborted";
export type TaskRunOutcome = Exclude<EngineeringTaskStatus, "active">;

export interface SubtaskDelegationContract {
	objective: string;
	authority: {
		capabilities: Capability[];
		filesystemScope?: FilesystemScope;
		processScope?: ProcessScope;
		networkScope?: NetworkScope;
	};
	budget?: ContextBudget;
	contextContract?: {
		purposes?: ContextPurpose[];
		maxItems?: number;
	};
	expectedEvidence?: string[];
}

export interface EngineeringTaskSnapshot {
	/** Schema for this disposable materialized projection. Events remain authoritative. */
	schemaVersion: 2;
	id: string;
	parentTaskId?: string;
	objective: string | undefined;
	status: EngineeringTaskStatus;
	workspace: { cwd: string };
	version: number;
	createdAt: string;
	updatedAt: string;
	/** Runtime-owned materialized state. compatibility session data is a compatibility attachment, not task state. */
	sessions: TaskSessionAttachment[];
	inputs: Array<{ id: string; ref: string }>;
	runs: Record<string, TaskRunOutcome>;
	artifacts: Record<string, Record<string, unknown>>;
	executions: Record<string, Record<string, unknown>>;
	verifications: Record<string, Record<string, unknown>>;
	context: TaskContextItem[];
	/** Provider-neutral continuation facts used by the runtime-owned ContextCompiler. */
	observations: TaskObservation[];
	compactions: Record<string, TaskCompaction>;
	runDecisions: Record<string, TaskRunDecision>;
	extensionObservations: Record<string, TaskExtensionObservation>;
	/** Optimization hints only; never canonical task truth. */
	opaqueContinuations: Record<string, OpaqueProviderContinuation>;
	delegatedSubtasks?: Record<string, SubtaskDelegationContract>;
	subtaskContract?: SubtaskDelegationContract;
	grant?: CapabilityGrant;
	detachedExecution?: {
		runId: string;
		worktreePath: string;
		leaseId?: string;
		detachedAt: string;
		status: "detached" | "reattached";
	};
}

export interface TaskContextItem {
	id: string;
	role: "user" | "assistant";
	text: string;
	sourceRef: string;
}

export type TaskContentPart =
	| { type: "text"; text: string }
	| { type: "artifact"; artifactId: string; mediaType: string; sha256?: string; sizeBytes?: number; label?: string };

/** Provider-neutral semantic information required to continue a task. */
export interface TaskObservation {
	id: string;
	kind: "user-input" | "assistant-observation" | "tool-result" | "extension-observation" | "compaction-summary";
	role: "user" | "assistant" | "tool" | "extension" | "system";
	content: TaskContentPart[];
	source: Record<string, unknown>;
	createdAt: string;
	toolCall?: { id: string; name: string; arguments?: unknown };
	toolResult?: { toolCallId: string; toolName: string; isError: boolean; details?: unknown };
}

export interface TaskCompaction {
	id: string;
	summary: string;
	inputObservationIds: string[];
	firstKeptObservationId?: string;
	producer: string;
	producerVersion: string;
	source: Record<string, unknown>;
}

export interface TaskRunDecision {
	id: string;
	runId: string;
	kind: "retry" | "cancellation";
	decision: "scheduled" | "attempted" | "completed" | "cancelled" | "rejected";
	reason?: string;
	source: Record<string, unknown>;
}

export interface TaskExtensionObservation {
	id: string;
	extension: string;
	scope: "context" | "display" | "private";
	content: TaskContentPart[];
	source: Record<string, unknown>;
}

/** An optional same-provider optimization, intentionally excluded from canonical truth. */
export interface OpaqueProviderContinuation {
	id: string;
	provider: string;
	model: string;
	capabilities: string[];
	payload: unknown;
	source: Record<string, unknown>;
	canonical: false;
}

export type TaskEventType =
	| "TaskCreated"
	| "SessionAttached"
	| "ObjectiveUpdated"
	| "TaskInputRecorded"
	| "TaskRunSettled"
	| "TaskStatusChanged"
	| "ArtifactRecorded"
	| "ExecutionRecorded"
	| "VerificationRecorded"
	| "ContextObservationRecorded"
	| "TaskObservationRecorded"
	| "CompactionRecorded"
	| "RunDecisionRecorded"
	| "ExtensionObservationRecorded"
	| "ProviderContinuationRecorded"
	| "ContextCompiled"
	| "TaskDelegated"
	| "SubtaskCancelled"
	| "SubtaskDetached"
	| "SubtaskReattached";

export interface TaskEvent {
	sequence: number;
	taskId: string;
	type: TaskEventType;
	idempotencyKey: string;
	payload: Record<string, unknown>;
	occurredAt: string;
}

export interface TaskSessionAttachment {
	kind: "compatibility-transcript";
	workspaceCwd: string;
	sessionId: string;
	sessionPath?: string;
	parentSessionId?: string;
}

/** Pure reducer used both for recovery and for materialized snapshots. */
export function reduceTaskEvents(events: TaskEvent[]): EngineeringTaskSnapshot | undefined {
	const created = events.find((event) => event.type === "TaskCreated");
	if (!created) return undefined;
	const { id, workspaceCwd } = created.payload;
	if (typeof id !== "string" || typeof workspaceCwd !== "string") {
		throw new Error("TaskCreated event is incomplete");
	}
	const sessions: TaskSessionAttachment[] = [];
	const inputs: Array<{ id: string; ref: string }> = [];
	const runs: Record<string, TaskRunOutcome> = {};
	const artifacts: Record<string, Record<string, unknown>> = {};
	const executions: Record<string, Record<string, unknown>> = {};
	const verifications: Record<string, Record<string, unknown>> = {};
	const context: TaskContextItem[] = [];
	const observations: TaskObservation[] = [];
	const compactions: Record<string, TaskCompaction> = {};
	const runDecisions: Record<string, TaskRunDecision> = {};
	const extensionObservations: Record<string, TaskExtensionObservation> = {};
	const opaqueContinuations: Record<string, OpaqueProviderContinuation> = {};
	const parentTaskId = typeof created.payload.parentTaskId === "string" ? created.payload.parentTaskId : undefined;
	let objective: string | undefined =
		typeof created.payload.objective === "string" ? created.payload.objective : undefined;
	let status: EngineeringTaskStatus = "active";
	let delegatedSubtasks: Record<string, SubtaskDelegationContract> | undefined;
	let subtaskContract: SubtaskDelegationContract | undefined;
	let detachedExecution:
		| {
				runId: string;
				worktreePath: string;
				leaseId?: string;
				detachedAt: string;
				status: "detached" | "reattached";
		  }
		| undefined;
	for (const event of events) {
		if (event.type === "SessionAttached") {
			const sessionCwd = event.payload.workspaceCwd;
			const sessionId = event.payload.sessionId ?? event.payload.piSessionId;
			const sessionPath = event.payload.sessionPath ?? event.payload.piSessionPath;
			const parentSessionId = event.payload.parentSessionId;
			if (typeof sessionCwd === "string" && typeof sessionId === "string") {
				sessions.push({
					kind: "compatibility-transcript",
					workspaceCwd: sessionCwd,
					sessionId: sessionId,
					...(typeof sessionPath === "string" ? { sessionPath: sessionPath } : {}),
					...(typeof parentSessionId === "string" ? { parentSessionId } : {}),
				});
			}
		} else if (event.type === "ObjectiveUpdated" && typeof event.payload.objective === "string") {
			objective = event.payload.objective;
		} else if (
			event.type === "TaskInputRecorded" &&
			typeof event.payload.id === "string" &&
			typeof event.payload.inputRef === "string"
		) {
			inputs.push({ id: event.payload.id, ref: event.payload.inputRef });
			if (typeof event.payload.text === "string") {
				context.push({
					id: event.payload.id,
					role: "user",
					text: event.payload.text,
					sourceRef: event.payload.inputRef,
				});
				observations.push({
					id: event.payload.id,
					kind: "user-input",
					role: "user",
					content: [{ type: "text", text: event.payload.text }],
					source: { inputRef: event.payload.inputRef },
					createdAt: event.occurredAt,
				});
			}
		} else if (
			event.type === "TaskRunSettled" &&
			typeof event.payload.runId === "string" &&
			isTaskRunOutcome(event.payload.outcome)
		) {
			runs[event.payload.runId] = event.payload.outcome;
		} else if (event.type === "TaskStatusChanged" && isTaskStatus(event.payload.status)) {
			status = event.payload.status;
		} else if (
			event.type === "ArtifactRecorded" &&
			typeof event.payload.artifactId === "string" &&
			isRecord(event.payload.artifact)
		) {
			const source = event.payload.source;
			const sourceEntryId = isRecord(source) && typeof source.entryId === "string" ? source.entryId : undefined;
			artifacts[sourceEntryId ? `${sourceEntryId}:${event.payload.artifactId}` : event.payload.artifactId] = {
				...event.payload.artifact,
				...(source ? { source } : {}),
			};
		} else if (
			event.type === "ExecutionRecorded" &&
			typeof event.payload.toolCallId === "string" &&
			isRecord(event.payload.execution)
		) {
			executions[event.payload.toolCallId] = { ...event.payload.execution };
		} else if (
			event.type === "VerificationRecorded" &&
			typeof event.payload.evidenceId === "string" &&
			isRecord(event.payload.evidence)
		) {
			verifications[event.payload.evidenceId] = { ...event.payload.evidence };
		} else if (
			event.type === "ContextObservationRecorded" &&
			typeof event.payload.observationId === "string" &&
			(event.payload.role === "user" || event.payload.role === "assistant") &&
			typeof event.payload.text === "string" &&
			typeof event.payload.sourceRef === "string"
		) {
			context.push({
				id: event.payload.observationId,
				role: event.payload.role,
				text: event.payload.text,
				sourceRef: event.payload.sourceRef,
			});
			observations.push({
				id: event.payload.observationId,
				kind: event.payload.role === "assistant" ? "assistant-observation" : "user-input",
				role: event.payload.role,
				content: [{ type: "text", text: event.payload.text }],
				source: { sourceRef: event.payload.sourceRef },
				createdAt: event.occurredAt,
			});
		} else if (event.type === "TaskObservationRecorded" && isTaskObservation(event.payload.observation)) {
			observations.push(event.payload.observation);
		} else if (event.type === "CompactionRecorded" && isTaskCompaction(event.payload.compaction)) {
			compactions[event.payload.compaction.id] = event.payload.compaction;
		} else if (event.type === "RunDecisionRecorded" && isTaskRunDecision(event.payload.decision)) {
			runDecisions[event.payload.decision.id] = event.payload.decision;
		} else if (
			event.type === "ExtensionObservationRecorded" &&
			isTaskExtensionObservation(event.payload.observation)
		) {
			extensionObservations[event.payload.observation.id] = event.payload.observation;
		} else if (
			event.type === "ProviderContinuationRecorded" &&
			isOpaqueProviderContinuation(event.payload.continuation)
		) {
			opaqueContinuations[event.payload.continuation.id] = event.payload.continuation;
		} else if (event.type === "TaskDelegated" && isRecord(event.payload.contract)) {
			const contract = event.payload.contract as unknown as SubtaskDelegationContract;
			const childTaskId = typeof event.payload.childTaskId === "string" ? event.payload.childTaskId : undefined;
			if (childTaskId && childTaskId !== id) {
				delegatedSubtasks = delegatedSubtasks ?? {};
				delegatedSubtasks[childTaskId] = contract;
			} else {
				subtaskContract = contract;
				if (!objective && typeof contract.objective === "string") {
					objective = contract.objective;
				}
			}
		} else if (
			event.type === "SubtaskDetached" &&
			typeof event.payload.runId === "string" &&
			typeof event.payload.worktreePath === "string"
		) {
			detachedExecution = {
				runId: event.payload.runId,
				worktreePath: event.payload.worktreePath,
				...(typeof event.payload.leaseId === "string" ? { leaseId: event.payload.leaseId } : {}),
				detachedAt: typeof event.payload.detachedAt === "string" ? event.payload.detachedAt : event.occurredAt,
				status: "detached",
			};
		} else if (event.type === "SubtaskReattached") {
			if (detachedExecution) {
				detachedExecution = {
					...detachedExecution,
					status: "reattached",
				};
			}
		}
	}
	const latest = events.at(-1) ?? created;
	return {
		schemaVersion: 2,
		id,
		...(parentTaskId ? { parentTaskId } : {}),
		objective,
		status,
		workspace: { cwd: workspaceCwd },
		version: latest.sequence,
		createdAt: created.occurredAt,
		updatedAt: latest.occurredAt,
		sessions,
		inputs,
		runs,
		artifacts,
		executions,
		verifications,
		context,
		observations,
		compactions,
		runDecisions,
		extensionObservations,
		opaqueContinuations,
		...(delegatedSubtasks ? { delegatedSubtasks } : {}),
		...(subtaskContract ? { subtaskContract } : {}),
		...(detachedExecution ? { detachedExecution } : {}),
	};
}

function isTaskStatus(value: unknown): value is EngineeringTaskStatus {
	return value === "active" || value === "completed" || value === "failed" || value === "aborted";
}

function isTaskRunOutcome(value: unknown): value is TaskRunOutcome {
	return value === "completed" || value === "failed" || value === "aborted";
}

function isContentPart(value: unknown): value is TaskContentPart {
	return (
		isRecord(value) &&
		((value.type === "text" && typeof value.text === "string") ||
			(value.type === "artifact" && typeof value.artifactId === "string" && typeof value.mediaType === "string"))
	);
}
function isTaskObservation(value: unknown): value is TaskObservation {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.kind === "string" &&
		typeof value.role === "string" &&
		Array.isArray(value.content) &&
		value.content.every(isContentPart) &&
		isRecord(value.source) &&
		typeof value.createdAt === "string"
	);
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
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.extension === "string" &&
		["context", "display", "private"].includes(String(value.scope)) &&
		Array.isArray(value.content) &&
		value.content.every(isContentPart) &&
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

type TaskRow = {
	id: string;
	parent_task_id: string | null;
	objective: string | null;
	status: EngineeringTaskStatus;
	workspace_cwd: string;
	session_id: string | null;
	session_path: string | null;
	version: number;
	created_at: string;
	updated_at: string;
};

/**
 * Small, local task event store. compatibility sessions remain the compatibility transcript;
 * this store owns only task identity, lifecycle events, and rebuildable snapshots.
 */
export class TaskStore {
	private readonly connection: SqliteConnection;
	private readonly ownsConnection: boolean;
	private closed = false;

	private get db(): SqliteDatabase {
		return this.connection.rawDb;
	}

	private constructor(connection: SqliteConnection, ownsConnection: boolean) {
		this.connection = connection;
		this.ownsConnection = ownsConnection;
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
		this.migrateLegacyColumnNames();
		this.db.exec(`
			PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS engineering_tasks (
				id TEXT PRIMARY KEY,
				parent_task_id TEXT REFERENCES engineering_tasks(id),
				objective TEXT,
				status TEXT NOT NULL,
				workspace_cwd TEXT NOT NULL,
				session_id TEXT,
				session_path TEXT,
				version INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS engineering_task_events (
				sequence INTEGER PRIMARY KEY AUTOINCREMENT,
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				type TEXT NOT NULL,
				idempotency_key TEXT NOT NULL UNIQUE,
				payload_json TEXT NOT NULL,
				occurred_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS engineering_task_snapshots (
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				version INTEGER NOT NULL,
				state_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY(task_id, version)
			);
			CREATE TABLE IF NOT EXISTS engineering_task_sessions (
				task_id TEXT NOT NULL REFERENCES engineering_tasks(id),
				workspace_cwd TEXT NOT NULL,
				session_id TEXT NOT NULL,
				session_path TEXT,
				attached_at TEXT NOT NULL,
				PRIMARY KEY(task_id, workspace_cwd, session_id),
				UNIQUE(workspace_cwd, session_id)
			);
			INSERT OR IGNORE INTO engineering_task_sessions
				(task_id, workspace_cwd, session_id, session_path, attached_at)
			SELECT id, workspace_cwd, session_id, session_path, created_at FROM engineering_tasks
			WHERE session_id IS NOT NULL;
		`);
	}

	static async open(databasePath: string): Promise<TaskStore> {
		const connection = await SqliteConnection.open(databasePath);
		return new TaskStore(connection, true);
	}

	static fromConnection(connection: SqliteConnection): TaskStore {
		return new TaskStore(connection, false);
	}

	getConnection(): SqliteConnection {
		return this.connection;
	}

	/**
	 * Creates a native engineering task without requiring a fabricated compatibility transcript session.
	 */
	createTask(options: {
		id?: string;
		objective?: string;
		workspaceCwd: string;
		parentTaskId?: string;
	}): EngineeringTaskSnapshot {
		return this.transaction(() => {
			if (options.parentTaskId) {
				this.requireTask(options.parentTaskId);
			}
			const id = options.id ?? randomUUID();
			const existing = this.db.prepare("SELECT id FROM engineering_tasks WHERE id = ?").get(id);
			if (existing) {
				throw new Error(`Engineering task '${id}' already exists`);
			}

			const now = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO engineering_tasks
						(id, parent_task_id, objective, status, workspace_cwd, session_id, session_path, version, created_at, updated_at)
					 VALUES (?, ?, ?, 'active', ?, NULL, NULL, 0, ?, ?)`,
				)
				.run(id, options.parentTaskId ?? null, options.objective ?? null, options.workspaceCwd, now, now);

			this.appendEvent(
				id,
				"TaskCreated",
				`task-created:${id}`,
				{
					id,
					status: "active",
					workspaceCwd: options.workspaceCwd,
					...(options.parentTaskId ? { parentTaskId: options.parentTaskId } : {}),
					...(options.objective ? { objective: options.objective } : {}),
				},
				now,
			);

			if (options.objective) {
				this.appendEvent(id, "ObjectiveUpdated", `objective:${id}`, { objective: options.objective }, now);
			}

			return this.refreshSnapshot(id, now);
		});
	}

	forkTask(parentTaskId: string, session: TaskSessionAttachment): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(parentTaskId);
			const parent = this.loadProjection(parentTaskId);
			const existing = this.findTaskRow(session);
			if (existing) throw new Error(`compatibility session is already attached to engineering task ${existing.id}`);
			const id = randomUUID();
			const now = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO engineering_tasks
						(id, parent_task_id, objective, status, workspace_cwd, session_id, session_path, version, created_at, updated_at)
					 VALUES (?, ?, NULL, 'active', ?, ?, ?, 0, ?, ?)`,
				)
				.run(id, parentTaskId, session.workspaceCwd, session.sessionId, session.sessionPath ?? null, now, now);
			this.appendEvent(
				id,
				"TaskCreated",
				`task-created:${id}`,
				{ id, status: "active", parentTaskId, ...session },
				now,
			);
			this.attachSession(id, session, now);
			// A fork is a new task with a replayable inherited working set, not a pointer
			// to a parent transcript. Provider messages are rebuilt later from these facts.
			if (parent?.objective)
				this.appendEvent(id, "ObjectiveUpdated", `fork-objective:${id}`, { objective: parent.objective }, now);
			for (const observation of parent?.observations ?? []) {
				this.appendEvent(
					id,
					"TaskObservationRecorded",
					`fork-observation:${id}:${observation.id}`,
					{ observation },
					now,
				);
			}
			for (const [artifactId, artifact] of Object.entries(parent?.artifacts ?? {})) {
				this.appendEvent(
					id,
					"ArtifactRecorded",
					`fork-artifact:${id}:${artifactId}`,
					{ artifactId, artifact },
					now,
				);
			}
			for (const compaction of Object.values(parent?.compactions ?? {})) {
				this.appendEvent(id, "CompactionRecorded", `fork-compaction:${id}:${compaction.id}`, { compaction }, now);
			}
			for (const decision of Object.values(parent?.runDecisions ?? {})) {
				this.appendEvent(id, "RunDecisionRecorded", `fork-run-decision:${id}:${decision.id}`, { decision }, now);
			}
			for (const observation of Object.values(parent?.extensionObservations ?? {})) {
				this.appendEvent(
					id,
					"ExtensionObservationRecorded",
					`fork-extension-observation:${id}:${observation.id}`,
					{ observation },
					now,
				);
			}
			for (const continuation of Object.values(parent?.opaqueContinuations ?? {})) {
				this.appendEvent(
					id,
					"ProviderContinuationRecorded",
					`fork-provider-continuation:${id}:${continuation.id}`,
					{ continuation },
					now,
				);
			}
			return this.refreshSnapshot(id, now);
		});
	}

	ensureTask(session: TaskSessionAttachment, taskId?: string): EngineeringTaskSnapshot {
		return this.transaction(() => {
			const existing = this.findTaskRow(session);
			if (existing) {
				if (taskId && taskId !== existing.id) {
					throw new Error(`compatibility session is already attached to engineering task ${existing.id}`);
				}
				return this.loadProjection(existing.id) as EngineeringTaskSnapshot;
			}
			if (taskId) {
				this.requireTask(taskId);
				const now = new Date().toISOString();
				const attached = this.attachSession(taskId, session, now);
				return attached
					? this.refreshSnapshot(taskId, now)
					: (this.loadProjection(taskId) as EngineeringTaskSnapshot);
			}

			const id = randomUUID();
			const now = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO engineering_tasks
						(id, parent_task_id, objective, status, workspace_cwd, session_id, session_path, version, created_at, updated_at)
					 VALUES (?, NULL, NULL, 'active', ?, ?, ?, 0, ?, ?)`,
				)
				.run(id, session.workspaceCwd, session.sessionId, session.sessionPath ?? null, now, now);
			this.appendEvent(id, "TaskCreated", `task-created:${id}`, { id, status: "active", ...session }, now);
			this.attachSession(id, session, now);
			return this.refreshSnapshot(id, now);
		});
	}

	recordInput(taskId: string, inputId: string, inputRef: string, inputText: string): EngineeringTaskSnapshot {
		return this.transaction(() => {
			const task = this.requireTask(taskId);
			const now = new Date().toISOString();
			let changed = false;
			if (!task.objective && inputText.trim()) {
				changed =
					this.appendEvent(taskId, "ObjectiveUpdated", `objective:${taskId}`, { objective: inputText }, now) ||
					changed;
				if (changed) this.updateLegacyCache(taskId, { objective: inputText, updatedAt: now });
			}
			changed =
				this.appendEvent(
					taskId,
					"TaskInputRecorded",
					`input:${taskId}:${inputId}`,
					{ id: inputId, inputRef, text: inputText },
					now,
				) || changed;
			return changed ? this.refreshSnapshot(taskId, now) : (this.loadProjection(taskId) as EngineeringTaskSnapshot);
		});
	}

	recordRunSettled(
		taskId: string,
		runId: string,
		outcome: TaskRunOutcome,
		source?: Record<string, unknown>,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const changed = this.appendEvent(
				taskId,
				"TaskRunSettled",
				`run-settled:${taskId}:${typeof source?.entryId === "string" ? source.entryId : runId}`,
				{ runId, outcome, ...(source ? { source } : {}) },
				now,
			);
			if (!changed) return this.loadProjection(taskId) as EngineeringTaskSnapshot;
			return this.refreshSnapshot(taskId, now);
		});
	}

	recordExecution(taskId: string, toolCallId: string, execution: Record<string, unknown>): EngineeringTaskSnapshot {
		return this.recordStructuredEvent(taskId, "ExecutionRecorded", toolCallId, "toolCallId", "execution", execution);
	}

	recordVerification(taskId: string, evidenceId: string, evidence: Record<string, unknown>): EngineeringTaskSnapshot {
		return this.recordStructuredEvent(taskId, "VerificationRecorded", evidenceId, "evidenceId", "evidence", evidence);
	}

	recordContextObservation(
		taskId: string,
		observationId: string,
		role: TaskContextItem["role"],
		text: string,
		sourceRef: string,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const changed = this.appendEvent(
				taskId,
				"ContextObservationRecorded",
				`context:${taskId}:${observationId}`,
				{ observationId, role, text, sourceRef },
				now,
			);
			return changed ? this.refreshSnapshot(taskId, now) : (this.loadProjection(taskId) as EngineeringTaskSnapshot);
		});
	}

	recordObservation(taskId: string, observation: TaskObservation): EngineeringTaskSnapshot {
		return this.recordDomainEvent(taskId, "TaskObservationRecorded", observation.id, "observation", observation);
	}

	recordCompaction(taskId: string, compaction: TaskCompaction): EngineeringTaskSnapshot {
		return this.recordDomainEvent(taskId, "CompactionRecorded", compaction.id, "compaction", compaction);
	}

	recordRunDecision(taskId: string, decision: TaskRunDecision): EngineeringTaskSnapshot {
		return this.recordDomainEvent(taskId, "RunDecisionRecorded", decision.id, "decision", decision);
	}

	recordExtensionObservation(taskId: string, observation: TaskExtensionObservation): EngineeringTaskSnapshot {
		return this.recordDomainEvent(taskId, "ExtensionObservationRecorded", observation.id, "observation", observation);
	}

	recordOpaqueProviderContinuation(taskId: string, continuation: OpaqueProviderContinuation): EngineeringTaskSnapshot {
		if (continuation.canonical !== false)
			throw new Error("Provider continuation metadata cannot be canonical task truth");
		return this.recordDomainEvent(
			taskId,
			"ProviderContinuationRecorded",
			continuation.id,
			"continuation",
			continuation,
		);
	}

	/** Record a content-addressed artifact reference, never its potentially large body. */
	recordArtifact(
		taskId: string,
		artifactId: string,
		artifact: Record<string, unknown>,
		source?: Record<string, unknown>,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const changed = this.appendEvent(
				taskId,
				"ArtifactRecorded",
				`artifact:${taskId}:${typeof source?.entryId === "string" ? source.entryId : artifactId}:${artifactId}`,
				{ artifactId, artifact, ...(source ? { source } : {}) },
				now,
			);
			return changed ? this.refreshSnapshot(taskId, now) : (this.loadProjection(taskId) as EngineeringTaskSnapshot);
		});
	}

	private readonly grants = new Map<string, CapabilityGrant>();

	recordGrant(taskId: string, grant: CapabilityGrant): EngineeringTaskSnapshot {
		this.grants.set(taskId, grant);
		const current = this.getTask(taskId);
		if (!current) throw new Error(`Unknown engineering task: ${taskId}`);
		return current;
	}

	getGrant(taskId: string): CapabilityGrant | undefined {
		return this.grants.get(taskId);
	}

	private getParentCapabilities(parent: EngineeringTaskSnapshot): Set<Capability> | undefined {
		if (parent.subtaskContract?.authority?.capabilities) {
			return new Set(parent.subtaskContract.authority.capabilities);
		}
		const grant = this.grants.get(parent.id) ?? parent.grant;
		if (grant?.capabilities) {
			return new Set(grant.capabilities);
		}
		return undefined;
	}

	delegateTask(
		parentTaskId: string,
		contract: SubtaskDelegationContract,
		session?: TaskSessionAttachment,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(parentTaskId);
			const parent = this.loadProjection(parentTaskId);
			if (!parent) throw new Error(`Unknown engineering task: ${parentTaskId}`);
			if (parent.status !== "active") {
				throw new Error(
					`Cannot delegate subtask from non-active parent task: ${parentTaskId} (status: ${parent.status})`,
				);
			}

			const parentCaps = this.getParentCapabilities(parent);
			if (parentCaps) {
				const missing = contract.authority.capabilities.filter((c) => !parentCaps.has(c));
				if (missing.length > 0) {
					throw new Error(
						`Child subtask requested capabilities [${missing.join(", ")}] not granted to parent task '${parentTaskId}' (parent has [${Array.from(parentCaps).join(", ")}])`,
					);
				}
			}

			const childId = randomUUID();
			const now = new Date().toISOString();
			const workspaceCwd = contract.authority.filesystemScope?.workspaceRoot ?? parent.workspace.cwd;
			const actualSession: TaskSessionAttachment = session ?? {
				kind: "compatibility-transcript",
				workspaceCwd,
				sessionId: `subtask-${childId}`,
				...(parent.sessions[0]?.sessionId ? { parentSessionId: parent.sessions[0].sessionId } : {}),
			};

			const existing = this.findTaskRow(actualSession);
			if (existing) {
				throw new Error(`compatibility session is already attached to engineering task ${existing.id}`);
			}

			this.db
				.prepare(
					`INSERT INTO engineering_tasks
						(id, parent_task_id, objective, status, workspace_cwd, session_id, session_path, version, created_at, updated_at)
					 VALUES (?, ?, ?, 'active', ?, ?, ?, 0, ?, ?)`,
				)
				.run(
					childId,
					parentTaskId,
					contract.objective ?? null,
					actualSession.workspaceCwd,
					actualSession.sessionId,
					actualSession.sessionPath ?? null,
					now,
					now,
				);

			this.appendEvent(
				childId,
				"TaskCreated",
				`task-created:${childId}`,
				{ id: childId, status: "active", parentTaskId, ...actualSession },
				now,
			);
			this.attachSession(childId, actualSession, now);
			this.appendEvent(
				childId,
				"TaskDelegated",
				`task-delegated:${childId}`,
				{ parentTaskId, childTaskId: childId, contract },
				now,
			);

			this.appendEvent(
				parentTaskId,
				"TaskDelegated",
				`task-delegated:${parentTaskId}:${childId}`,
				{ parentTaskId, childTaskId: childId, contract },
				now,
			);
			this.refreshSnapshot(parentTaskId, now);

			return this.refreshSnapshot(childId, now);
		});
	}

	detachSubtask(
		subtaskId: string,
		runId: string,
		metadata: { worktreePath: string; leaseId?: string },
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(subtaskId);
			const current = this.loadProjection(subtaskId);
			if (!current) throw new Error(`Unknown engineering task: ${subtaskId}`);
			if (current.status !== "active") {
				throw new Error(`Cannot detach non-active task: ${subtaskId} (status: ${current.status})`);
			}
			const now = new Date().toISOString();
			this.appendEvent(
				subtaskId,
				"SubtaskDetached",
				`subtask-detached:${subtaskId}:${runId}`,
				{
					runId,
					worktreePath: metadata.worktreePath,
					...(metadata.leaseId ? { leaseId: metadata.leaseId } : {}),
					detachedAt: now,
				},
				now,
			);
			return this.refreshSnapshot(subtaskId, now);
		});
	}

	reattachSubtask(subtaskId: string): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(subtaskId);
			const current = this.loadProjection(subtaskId);
			if (!current) throw new Error(`Unknown engineering task: ${subtaskId}`);
			if (!current.detachedExecution || current.detachedExecution.status !== "detached") {
				throw new Error(`Task '${subtaskId}' is not in detached state`);
			}
			const now = new Date().toISOString();
			const runId = current.detachedExecution.runId;
			this.appendEvent(
				subtaskId,
				"SubtaskReattached",
				`subtask-reattached:${subtaskId}:${runId}`,
				{ runId, reattachedAt: now },
				now,
			);
			return this.refreshSnapshot(subtaskId, now);
		});
	}

	cancelTask(taskId: string, reason?: string): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const cancelReason = reason ?? `Task ${taskId} was cancelled`;
			const decisionId = randomUUID();
			this.appendEvent(
				taskId,
				"RunDecisionRecorded",
				`cancel-decision:${taskId}:${decisionId}`,
				{
					decision: {
						id: decisionId,
						runId: `run-${taskId}`,
						kind: "cancellation",
						decision: "cancelled",
						reason: cancelReason,
						source: { taskId, cancelledBy: "cancelTask" },
					},
				},
				now,
			);
			this.cancelActiveSubtasks(taskId, `Parent task ${taskId} was cancelled: ${cancelReason}`, now);
			this.appendEvent(taskId, "TaskStatusChanged", `status:${taskId}:aborted`, { status: "aborted" }, now);
			this.updateLegacyCache(taskId, { status: "aborted", updatedAt: now });
			return this.refreshSnapshot(taskId, now);
		});
	}

	private cancelActiveSubtasks(parentTaskId: string, reason: string, now: string): boolean {
		const activeSubtaskRows = this.db
			.prepare("SELECT * FROM engineering_tasks WHERE parent_task_id = ? AND status = 'active'")
			.all(parentTaskId)
			.map((row) => this.readTaskRow(row))
			.filter((row): row is TaskRow => row !== undefined);

		if (activeSubtaskRows.length === 0) return false;

		for (const subtask of activeSubtaskRows) {
			this.appendEvent(
				parentTaskId,
				"SubtaskCancelled",
				`subtask-cancelled:${parentTaskId}:${subtask.id}:${now}`,
				{ subtaskId: subtask.id, reason },
				now,
			);
			this.appendEvent(
				subtask.id,
				"SubtaskCancelled",
				`subtask-cancelled:${subtask.id}:${now}`,
				{ parentTaskId, reason },
				now,
			);
			const decisionId = randomUUID();
			this.appendEvent(
				subtask.id,
				"RunDecisionRecorded",
				`cancel-decision:${subtask.id}:${decisionId}`,
				{
					decision: {
						id: decisionId,
						runId: `run-${subtask.id}`,
						kind: "cancellation",
						decision: "cancelled",
						reason,
						source: { parentTaskId, cancelledBy: "parent" },
					},
				},
				now,
			);
			this.cancelActiveSubtasks(
				subtask.id,
				`Parent task ${subtask.id} cancelled due to ancestor cancellation: ${reason}`,
				now,
			);
			this.appendEvent(subtask.id, "TaskStatusChanged", `status:${subtask.id}:aborted`, { status: "aborted" }, now);
			this.updateLegacyCache(subtask.id, { status: "aborted", updatedAt: now });
			this.refreshSnapshot(subtask.id, now);
		}
		return true;
	}

	setStatus(taskId: string, status: EngineeringTaskStatus): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			let subtasksCancelled = false;
			if (status === "aborted" || status === "failed") {
				subtasksCancelled = this.cancelActiveSubtasks(taskId, `Parent task ${taskId} was set to ${status}`, now);
			}
			const changed = this.appendEvent(taskId, "TaskStatusChanged", `status:${taskId}:${status}`, { status }, now);
			if (!changed && !subtasksCancelled) return this.getTask(taskId) as EngineeringTaskSnapshot;
			this.updateLegacyCache(taskId, { status, updatedAt: now });
			return this.refreshSnapshot(taskId, now);
		});
	}

	getTask(taskId: string): EngineeringTaskSnapshot | undefined {
		if (!this.readTaskRow(this.db.prepare("SELECT * FROM engineering_tasks WHERE id = ?").get(taskId)))
			return undefined;
		return this.loadProjection(taskId);
	}

	getEvents(taskId: string): TaskEvent[] {
		return this.db
			.prepare("SELECT * FROM engineering_task_events WHERE task_id = ? ORDER BY sequence")
			.all(taskId)
			.map((row) => this.toEvent(row));
	}

	/** Rebuild the current task projection from its append-only event stream. */
	rebuildSnapshot(taskId: string): EngineeringTaskSnapshot | undefined {
		const events = this.getEvents(taskId);
		return reduceTaskEvents(events);
	}

	close(): void {
		if (this.closed) return;
		if (this.ownsConnection) {
			this.connection.close();
		}
		this.closed = true;
	}

	transaction<T>(operation: () => T): T {
		return this.connection.transaction(operation);
	}

	private recordStructuredEvent(
		taskId: string,
		type: "ExecutionRecorded" | "VerificationRecorded",
		id: string,
		idField: "toolCallId" | "evidenceId",
		valueField: "execution" | "evidence",
		value: object,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const changed = this.appendEvent(
				taskId,
				type,
				`${type}:${taskId}:${id}`,
				{ [idField]: id, [valueField]: value },
				now,
			);
			return changed ? this.refreshSnapshot(taskId, now) : (this.loadProjection(taskId) as EngineeringTaskSnapshot);
		});
	}

	private recordDomainEvent(
		taskId: string,
		type:
			| "TaskObservationRecorded"
			| "CompactionRecorded"
			| "RunDecisionRecorded"
			| "ExtensionObservationRecorded"
			| "ProviderContinuationRecorded",
		id: string,
		field: "observation" | "compaction" | "decision" | "continuation",
		value: object,
	): EngineeringTaskSnapshot {
		return this.transaction(() => {
			this.requireTask(taskId);
			const now = new Date().toISOString();
			const changed = this.appendEvent(taskId, type, `${type}:${taskId}:${id}`, { [field]: value }, now);
			return changed ? this.refreshSnapshot(taskId, now) : (this.loadProjection(taskId) as EngineeringTaskSnapshot);
		});
	}

	private migrateLegacyColumnNames(): void {
		const taskInfo = this.db
			.prepare("PRAGMA table_info(engineering_tasks)")
			.all()
			.filter((row): row is Record<string, unknown> => isRecord(row));
		const taskColumns = new Set(taskInfo.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
		if (taskColumns.has("pi_session_id") && !taskColumns.has("session_id"))
			this.db.exec("ALTER TABLE engineering_tasks RENAME COLUMN pi_session_id TO session_id");
		if (taskColumns.has("pi_session_path") && !taskColumns.has("session_path"))
			this.db.exec("ALTER TABLE engineering_tasks RENAME COLUMN pi_session_path TO session_path");
		if (taskColumns.size > 0 && !taskColumns.has("parent_task_id"))
			this.db.exec("ALTER TABLE engineering_tasks ADD COLUMN parent_task_id TEXT REFERENCES engineering_tasks(id)");

		const sessionIdCol = taskInfo.find((col) => col.name === "session_id");
		if (sessionIdCol && sessionIdCol.notnull === 1) {
			this.db.exec(`
				PRAGMA foreign_keys = OFF;
				CREATE TABLE engineering_tasks_migrated (
					id TEXT PRIMARY KEY,
					parent_task_id TEXT REFERENCES engineering_tasks(id),
					objective TEXT,
					status TEXT NOT NULL,
					workspace_cwd TEXT NOT NULL,
					session_id TEXT,
					session_path TEXT,
					version INTEGER NOT NULL,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);
				INSERT INTO engineering_tasks_migrated SELECT id, parent_task_id, objective, status, workspace_cwd, session_id, session_path, version, created_at, updated_at FROM engineering_tasks;
				DROP TABLE engineering_tasks;
				ALTER TABLE engineering_tasks_migrated RENAME TO engineering_tasks;
				PRAGMA foreign_keys = ON;
			`);
		}

		const sessionColumns = new Set(
			this.db
				.prepare("PRAGMA table_info(engineering_task_sessions)")
				.all()
				.flatMap((row) => (isRecord(row) && typeof row.name === "string" ? [row.name] : [])),
		);
		if (sessionColumns.has("pi_session_id") && !sessionColumns.has("session_id"))
			this.db.exec("ALTER TABLE engineering_task_sessions RENAME COLUMN pi_session_id TO session_id");
		if (sessionColumns.has("pi_session_path") && !sessionColumns.has("session_path"))
			this.db.exec("ALTER TABLE engineering_task_sessions RENAME COLUMN pi_session_path TO session_path");
	}

	private findTaskRow(session: TaskSessionAttachment): TaskRow | undefined {
		return this.readTaskRow(
			this.db
				.prepare(
					`SELECT engineering_tasks.* FROM engineering_tasks
					 INNER JOIN engineering_task_sessions ON engineering_task_sessions.task_id = engineering_tasks.id
					 WHERE engineering_task_sessions.workspace_cwd = ? AND engineering_task_sessions.session_id = ?`,
				)
				.get(session.workspaceCwd, session.sessionId),
		);
	}

	private attachSession(taskId: string, session: TaskSessionAttachment, occurredAt: string): boolean {
		const insert = this.db
			.prepare(
				`INSERT OR IGNORE INTO engineering_task_sessions
					(task_id, workspace_cwd, session_id, session_path, attached_at)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(taskId, session.workspaceCwd, session.sessionId, session.sessionPath ?? null, occurredAt);
		if (insert.changes !== 1) return false;
		return this.appendEvent(
			taskId,
			"SessionAttached",
			`session-attached:${taskId}:${session.workspaceCwd}:${session.sessionId}`,
			{ ...session },
			occurredAt,
		);
	}

	private requireTask(taskId: string): TaskRow {
		const task = this.readTaskRow(this.db.prepare("SELECT * FROM engineering_tasks WHERE id = ?").get(taskId));
		if (!task) throw new Error(`Unknown engineering task: ${taskId}`);
		return task;
	}

	private readTaskRow(row: unknown): TaskRow | undefined {
		if (!isRecord(row)) return undefined;
		const id = row.id;
		const parentTaskId = row.parent_task_id;
		const objective = row.objective;
		const status = row.status;
		const workspaceCwd = row.workspace_cwd;
		const sessionId = row.session_id;
		const sessionPath = row.session_path;
		const version = row.version;
		const createdAt = row.created_at;
		const updatedAt = row.updated_at;
		if (
			typeof id !== "string" ||
			(parentTaskId !== undefined && parentTaskId !== null && typeof parentTaskId !== "string") ||
			(objective !== null && typeof objective !== "string") ||
			(status !== "active" && status !== "completed" && status !== "failed" && status !== "aborted") ||
			typeof workspaceCwd !== "string" ||
			(sessionId !== null && typeof sessionId !== "string") ||
			(sessionPath !== null && typeof sessionPath !== "string") ||
			typeof version !== "number" ||
			typeof createdAt !== "string" ||
			typeof updatedAt !== "string"
		) {
			throw new Error("Invalid engineering task row");
		}
		return {
			id,
			parent_task_id: typeof parentTaskId === "string" ? parentTaskId : null,
			objective,
			status,
			workspace_cwd: workspaceCwd,
			session_id: typeof sessionId === "string" ? sessionId : null,
			session_path: sessionPath,
			version,
			created_at: createdAt,
			updated_at: updatedAt,
		};
	}

	private toEvent(row: unknown): TaskEvent {
		if (!isRecord(row)) throw new Error("Invalid engineering task event row");
		const sequence = row.sequence;
		const taskId = row.task_id;
		const type = row.type;
		const idempotencyKey = row.idempotency_key;
		const payload = row.payload_json;
		const occurredAt = row.occurred_at;
		if (
			typeof sequence !== "number" ||
			typeof taskId !== "string" ||
			(type !== "TaskCreated" &&
				type !== "SessionAttached" &&
				type !== "ObjectiveUpdated" &&
				type !== "TaskInputRecorded" &&
				type !== "TaskRunSettled" &&
				type !== "TaskStatusChanged" &&
				type !== "ArtifactRecorded" &&
				type !== "ExecutionRecorded" &&
				type !== "VerificationRecorded" &&
				type !== "ContextObservationRecorded" &&
				type !== "TaskObservationRecorded" &&
				type !== "CompactionRecorded" &&
				type !== "RunDecisionRecorded" &&
				type !== "ExtensionObservationRecorded" &&
				type !== "ProviderContinuationRecorded" &&
				type !== "ContextCompiled" &&
				type !== "TaskDelegated" &&
				type !== "SubtaskCancelled" &&
				type !== "SubtaskDetached" &&
				type !== "SubtaskReattached") ||
			typeof idempotencyKey !== "string" ||
			typeof payload !== "string" ||
			typeof occurredAt !== "string"
		) {
			throw new Error("Invalid engineering task event row");
		}
		return {
			sequence,
			taskId,
			type,
			idempotencyKey,
			payload: JSON.parse(payload) as Record<string, unknown>,
			occurredAt,
		};
	}

	private appendEvent(
		taskId: string,
		type: TaskEventType,
		idempotencyKey: string,
		payload: Record<string, unknown>,
		occurredAt: string,
	): boolean {
		const result = this.db
			.prepare(
				"INSERT OR IGNORE INTO engineering_task_events (task_id, type, idempotency_key, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(taskId, type, idempotencyKey, JSON.stringify(payload), occurredAt);
		return result.changes === 1;
	}

	private refreshSnapshot(taskId: string, createdAt: string): EngineeringTaskSnapshot {
		const snapshot = this.rebuildSnapshot(taskId);
		if (!snapshot) throw new Error(`Cannot snapshot task without events: ${taskId}`);
		this.updateLegacyCache(taskId, { version: snapshot.version, updatedAt: createdAt });
		this.db
			.prepare(
				"INSERT OR IGNORE INTO engineering_task_snapshots (task_id, version, state_json, created_at) VALUES (?, ?, ?, ?)",
			)
			.run(taskId, snapshot.version, JSON.stringify(snapshot), createdAt);
		return snapshot;
	}

	private loadProjection(taskId: string): EngineeringTaskSnapshot | undefined {
		const stored = this.db
			.prepare("SELECT state_json FROM engineering_task_snapshots WHERE task_id = ? ORDER BY version DESC LIMIT 1")
			.get(taskId);
		if (isRecord(stored) && typeof stored.state_json === "string") {
			const snapshot = JSON.parse(stored.state_json) as EngineeringTaskSnapshot;
			if (
				snapshot.schemaVersion === 2 &&
				typeof snapshot.version === "number" &&
				Array.isArray(snapshot.sessions) &&
				snapshot.workspace !== undefined &&
				snapshot.executions !== undefined &&
				snapshot.verifications !== undefined &&
				Array.isArray(snapshot.observations)
			) {
				const tail = this.db
					.prepare("SELECT * FROM engineering_task_events WHERE task_id = ? AND sequence > ? ORDER BY sequence")
					.all(taskId, snapshot.version)
					.map((row) => this.toEvent(row));
				return tail.length === 0 ? snapshot : reduceTaskEvents([...this.getEvents(taskId)]);
			}
		}
		return this.rebuildSnapshot(taskId);
	}

	private updateLegacyCache(
		taskId: string,
		update: { objective?: string; status?: EngineeringTaskStatus; version?: number; updatedAt: string },
	): void {
		if (update.objective !== undefined)
			this.db
				.prepare("UPDATE engineering_tasks SET objective = ?, updated_at = ? WHERE id = ?")
				.run(update.objective, update.updatedAt, taskId);
		if (update.status !== undefined)
			this.db
				.prepare("UPDATE engineering_tasks SET status = ?, updated_at = ? WHERE id = ?")
				.run(update.status, update.updatedAt, taskId);
		if (update.version !== undefined)
			this.db
				.prepare("UPDATE engineering_tasks SET version = ?, updated_at = ? WHERE id = ?")
				.run(update.version, update.updatedAt, taskId);
	}
}
