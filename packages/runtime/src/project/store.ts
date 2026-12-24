import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { SqliteConnection } from "../storage/sqlite.ts";
import { TaskStore } from "../task-store.ts";
import type { VerificationRequest, VerificationRun, VerificationRunStatus } from "../verification/types.ts";
import { validateWorkerResult } from "../worker/protocol.ts";
import { evaluateProjectApproval } from "./approvals.ts";
import {
	type BudgetAllocation,
	type BudgetDisclosure,
	type BudgetReservation,
	type BudgetReservationStatus,
	type BudgetSettlement,
	type BudgetUsageOutcome,
	type BudgetUsageRecord,
	computeAvailability,
	formatLimitNote,
	InsufficientBudgetError,
	isIntegerMinorUnits,
	type ProjectBudgetView,
	type RecordUsageInput,
} from "./budget.ts";
import { migrateProjectSchema } from "./migrations.ts";
import { collectCitedSourceIds, computeProposalPayloadDigest } from "./proposal-digest.ts";
import type { WorkerRunStatus, WorkerRunView } from "./recovery.ts";
import {
	attemptWorkspacePath,
	computeReadyTasks,
	computeTransitiveDependents,
	detectTaskDependencyCycle,
	MAX_RUN_ATTEMPTS_PER_TASK,
	type ProjectRunState,
	type ProjectRunView,
	type RunAttemptState,
	type RunAttemptView,
	type RunPendingEffect,
	type RunSuspendedTask,
} from "./runs.ts";
import {
	type BriefRevision,
	type Decision,
	type LinkTaskRequest,
	type PlanProposal,
	type ProjectApproval,
	type ProjectEvent,
	type ProjectEventType,
	type ProjectLifecycle,
	type ProjectSnapshot,
	type ProposeRevisionInput,
	reduceProjectEvents,
	type SourceReference,
	type TaskLink,
} from "./types.ts";

export class ValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ValidationError";
	}
}

export class RevisionConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RevisionConflictError";
	}
}

export class IdempotencyConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IdempotencyConflictError";
	}
}

export class CommandConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CommandConflictError";
	}
}

export class ProjectNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectNotFoundError";
	}
}

export class ProjectStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectStateError";
	}
}

export class ProjectAlreadyExistsError extends RevisionConflictError {
	constructor(message: string) {
		super(message);
		this.name = "ProjectAlreadyExistsError";
	}
}

export interface StoredCommandRecord<T = unknown> {
	commandId: string;
	projectId: string;
	revision: number;
	eventIds: number[];
	input: unknown;
	result: T;
	createdAt: string;
}

export interface ExecuteCommandOptions<TInput, TResult> {
	commandId: string;
	projectId: string;
	expectedRevision?: number | null;
	actor: string;
	input: TInput;
	execute: (current: ProjectSnapshot | undefined) => {
		events: Array<{
			type: ProjectEventType;
			idempotencyKey: string;
			payload: Record<string, unknown>;
		}>;
		result?: TResult;
		getResult?: (snapshot: ProjectSnapshot) => TResult;
	};
}

export interface CommandExecutionResult<TResult> {
	projectId: string;
	revision: number;
	eventIds: number[];
	result: TResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Storage and event store for Projects, Milestones, Proposals, Decisions, and TaskLinks.
 * Operates against the shared runtime SQLite database with transaction coordination with TaskStore.
 */
export class ProjectStore {
	readonly connection: SqliteConnection;
	readonly taskStore: TaskStore;
	private readonly ownsConnection: boolean;
	private closed = false;

	private constructor(connection: SqliteConnection, ownsConnection: boolean) {
		this.connection = connection;
		this.ownsConnection = ownsConnection;
		this.taskStore = TaskStore.fromConnection(connection);
	}

	static async open(databasePath: string): Promise<ProjectStore> {
		const connection = await SqliteConnection.open(databasePath);
		migrateProjectSchema(connection);
		return new ProjectStore(connection, true);
	}

	static fromConnection(connection: SqliteConnection): ProjectStore {
		migrateProjectSchema(connection);
		return new ProjectStore(connection, false);
	}

	transaction<T>(operation: () => T): T {
		return this.connection.transaction(operation);
	}

	close(): void {
		if (this.closed) return;
		this.taskStore.close();
		if (this.ownsConnection) {
			this.connection.close();
		}
		this.closed = true;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/**
	 * Append an event to the project's append-only event stream.
	 * Strictly enforces event idempotency:
	 * - Same idempotency_key + same payload returns existing event
	 * - Same idempotency_key + different payload throws IdempotencyConflictError
	 */
	appendEvent(
		projectId: string,
		event: {
			type: ProjectEventType;
			idempotencyKey: string;
			payload: Record<string, unknown>;
			occurredAt?: string;
		},
	): ProjectEvent {
		const existingRow = this.connection
			.prepare("SELECT * FROM project_events WHERE idempotency_key = ?")
			.get(event.idempotencyKey);

		if (existingRow) {
			const existingEvent = this.toEvent(existingRow);
			if (JSON.stringify(existingEvent.payload) === JSON.stringify(event.payload)) {
				return existingEvent;
			}
			throw new IdempotencyConflictError(
				`Idempotency key '${event.idempotencyKey}' already exists with different payload`,
			);
		}

		const occurredAt = event.occurredAt ?? new Date().toISOString();
		this.connection
			.prepare(
				"INSERT INTO project_events (project_id, type, idempotency_key, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(projectId, event.type, event.idempotencyKey, JSON.stringify(event.payload), occurredAt);

		const insertedRow = this.connection
			.prepare("SELECT * FROM project_events WHERE idempotency_key = ?")
			.get(event.idempotencyKey);

		if (!insertedRow) {
			throw new Error(`Failed to retrieve inserted project event for key '${event.idempotencyKey}'`);
		}

		return this.toEvent(insertedRow);
	}

	/**
	 * Get all events for a project ordered by sequence.
	 */
	getEvents(projectId: string): ProjectEvent[] {
		return this.connection
			.prepare("SELECT * FROM project_events WHERE project_id = ? ORDER BY sequence")
			.all(projectId)
			.map((row) => this.toEvent(row));
	}

	/**
	 * Rebuild current project snapshot from its append-only event log.
	 */
	rebuildSnapshot(projectId: string): ProjectSnapshot | undefined {
		const events = this.getEvents(projectId);
		return reduceProjectEvents(events);
	}

	/**
	 * Load project snapshot, rebuilding from events if missing or tail events exist.
	 */
	getProject(projectId: string): ProjectSnapshot | undefined {
		const stored = this.connection
			.prepare(
				"SELECT state_json, revision FROM project_snapshots WHERE project_id = ? ORDER BY revision DESC LIMIT 1",
			)
			.get(projectId);

		if (isRecord(stored) && typeof stored.state_json === "string") {
			const snapshot = JSON.parse(stored.state_json) as ProjectSnapshot;
			if (snapshot.schemaVersion === 1 && typeof snapshot.aggregateRevision === "number") {
				// Snapshots cached before 09.2 carry no approvals map; normalize
				// so rehydrated views stay additive.
				if (snapshot.approvals === undefined || snapshot.approvals === null) {
					snapshot.approvals = {};
				}
				const tail = this.connection
					.prepare(
						"SELECT sequence FROM project_events WHERE project_id = ? AND sequence > ? ORDER BY sequence LIMIT 1",
					)
					.get(projectId, snapshot.aggregateRevision);

				if (!tail) {
					return snapshot;
				}
			}
		}

		return this.rebuildSnapshot(projectId);
	}

	/**
	 * List all projects known to this store.
	 */
	listProjects(): ProjectSnapshot[] {
		const rows = this.connection.prepare("SELECT id FROM projects ORDER BY created_at").all();

		const projects: ProjectSnapshot[] = [];
		for (const row of rows) {
			if (isRecord(row) && typeof row.id === "string") {
				const project = this.getProject(row.id);
				if (project) {
					projects.push(project);
				}
			}
		}
		return projects;
	}

	/**
	 * Re-evaluates snapshot from events and saves it to cache.
	 */
	refreshSnapshot(projectId: string, createdAt?: string): ProjectSnapshot {
		const snapshot = this.rebuildSnapshot(projectId);
		if (!snapshot) {
			throw new Error(`Cannot snapshot project without events: ${projectId}`);
		}
		const timestamp = createdAt ?? new Date().toISOString();

		this.connection
			.prepare(
				`INSERT INTO projects
					(id, owner_reference, objective, lifecycle, aggregate_revision, accepted_plan_revision, repository_identity, policy_reference, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
					objective = excluded.objective,
					lifecycle = excluded.lifecycle,
					aggregate_revision = excluded.aggregate_revision,
					accepted_plan_revision = excluded.accepted_plan_revision,
					updated_at = excluded.updated_at`,
			)
			.run(
				snapshot.id,
				snapshot.ownerReference,
				snapshot.objective,
				snapshot.lifecycle,
				snapshot.aggregateRevision,
				snapshot.acceptedPlanRevision,
				snapshot.repositoryIdentity,
				snapshot.policyReference ?? null,
				snapshot.createdAt,
				timestamp,
			);

		this.connection
			.prepare(
				"INSERT OR REPLACE INTO project_snapshots (project_id, revision, state_json, created_at) VALUES (?, ?, ?, ?)",
			)
			.run(snapshot.id, snapshot.aggregateRevision, JSON.stringify(snapshot), timestamp);

		return snapshot;
	}

	/**
	 * Retrieve a stored command result.
	 */
	getCommandResult<T = unknown>(commandId: string): StoredCommandRecord<T> | undefined {
		const row = this.connection.prepare("SELECT * FROM project_command_results WHERE command_id = ?").get(commandId);

		if (!isRecord(row)) return undefined;

		const { input, result } = JSON.parse(row.result_json as string) as {
			input: unknown;
			result: T;
		};
		const eventIds = JSON.parse(row.event_ids as string) as number[];

		return {
			commandId: row.command_id as string,
			projectId: row.project_id as string,
			revision: row.revision as number,
			eventIds,
			input,
			result,
			createdAt: row.created_at as string,
		};
	}

	/**
	 * Record a command result for deduplication.
	 */
	recordCommandResult<T>(record: StoredCommandRecord<T>): void {
		const resultJson = JSON.stringify({
			input: record.input,
			result: record.result,
		});
		this.connection
			.prepare(
				"INSERT INTO project_command_results (command_id, project_id, revision, event_ids, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				record.commandId,
				record.projectId,
				record.revision,
				JSON.stringify(record.eventIds),
				resultJson,
				record.createdAt,
			);
	}

	/**
	 * Executes a mutating command within an atomic SQLite transaction.
	 * Handles command deduplication, revision CAS, event append, and snapshot materialization.
	 */
	executeCommand<TInput, TResult>(options: ExecuteCommandOptions<TInput, TResult>): CommandExecutionResult<TResult> {
		return this.transaction(() => {
			// 1. Deduplication check
			const existingCmd = this.getCommandResult<TResult>(options.commandId);
			if (existingCmd) {
				if (JSON.stringify(existingCmd.input) === JSON.stringify(options.input)) {
					return {
						projectId: existingCmd.projectId,
						revision: existingCmd.revision,
						eventIds: existingCmd.eventIds,
						result: existingCmd.result,
					};
				}
				throw new CommandConflictError(`Command '${options.commandId}' already executed with different payload`);
			}

			// 2. CAS check
			const current = this.getProject(options.projectId);
			if (options.expectedRevision === null) {
				if (current) {
					throw new ProjectAlreadyExistsError(`Project '${options.projectId}' already exists`);
				}
			} else if (options.expectedRevision !== undefined) {
				if (
					typeof options.expectedRevision !== "number" ||
					!Number.isInteger(options.expectedRevision) ||
					options.expectedRevision < 0
				) {
					throw new Error(`Invalid expectedRevision: ${options.expectedRevision}`);
				}
				if (!current) {
					throw new ProjectNotFoundError(`Project '${options.projectId}' not found`);
				}
				if (current.aggregateRevision !== options.expectedRevision) {
					throw new RevisionConflictError(
						`Revision conflict for project '${options.projectId}': expected revision ${options.expectedRevision}, but current revision is ${current.aggregateRevision}`,
					);
				}
			} else {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${options.projectId}' not found`);
				}
			}

			// 3. Run execution logic
			const execution = options.execute(current);
			const now = new Date().toISOString();
			const eventIds: number[] = [];

			// 4. Append events
			for (const ev of execution.events) {
				const appended = this.appendEvent(options.projectId, {
					type: ev.type,
					idempotencyKey: ev.idempotencyKey,
					payload: ev.payload,
					occurredAt: now,
				});
				eventIds.push(appended.sequence);
			}

			// 5. Refresh snapshot
			const snapshot = this.refreshSnapshot(options.projectId, now);
			const finalResult = execution.getResult ? execution.getResult(snapshot) : (execution.result as TResult);

			// 6. Record command result
			this.recordCommandResult({
				commandId: options.commandId,
				projectId: options.projectId,
				revision: snapshot.aggregateRevision,
				eventIds,
				input: options.input,
				result: finalResult,
				createdAt: now,
			});

			return {
				projectId: options.projectId,
				revision: snapshot.aggregateRevision,
				eventIds,
				result: finalResult,
			};
		});
	}

	/**
	 * Creates a new project.
	 * Requires an explicit absent-revision precondition (expectedRevision must be absent/null).
	 */
	createProject(params: {
		commandId: string;
		expectedRevision?: null;
		actor: string;
		input: {
			id: string;
			ownerReference: string;
			objective: string;
			repositoryIdentity: string;
			policyReference?: string;
			brief?: BriefRevision;
			lifecycle?: ProjectLifecycle;
		};
	}): CommandExecutionResult<ProjectSnapshot> {
		if (params.expectedRevision !== undefined && params.expectedRevision !== null) {
			throw new Error("Expected absent revision for project creation");
		}

		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.input.id,
			expectedRevision: null,
			actor: params.actor,
			input: params.input,
			execute: (current) => {
				if (current) {
					throw new ProjectAlreadyExistsError(`Project '${params.input.id}' already exists`);
				}
				return {
					events: [
						{
							type: "ProjectCreated",
							idempotencyKey: `project-created:${params.input.id}`,
							payload: {
								id: params.input.id,
								ownerReference: params.input.ownerReference,
								objective: params.input.objective,
								repositoryIdentity: params.input.repositoryIdentity,
								...(params.input.policyReference ? { policyReference: params.input.policyReference } : {}),
								...(params.input.brief ? { brief: params.input.brief } : {}),
								...(params.input.lifecycle ? { lifecycle: params.input.lifecycle } : {}),
							},
						},
					],
					getResult: (snapshot) => snapshot,
				};
			},
		});
	}

	/**
	 * Propose a project revision.
	 * Appends ProposalSubmitted event within a transaction with CAS check on expectedRevision.
	 */
	proposeRevision(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		input: ProposeRevisionInput;
		proposal: PlanProposal;
	}): CommandExecutionResult<PlanProposal> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				input: params.input,
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "archived") {
					throw new ProjectStateError(`Project '${params.projectId}' is archived: cannot submit new proposals`);
				}
				return {
					events: [
						{
							type: "ProposalSubmitted",
							idempotencyKey: `proposal-submitted:${params.projectId}:${params.proposal.id}`,
							payload: {
								proposal: params.proposal,
							},
						},
					],
					result: params.proposal,
				};
			},
		});
	}

	/**
	 * Accept a proposed project revision.
	 * Appends ProposalAccepted event within a transaction with CAS check on expectedRevision.
	 */
	acceptRevision(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		proposalId: string;
		expectedPayloadDigest?: string;
	}): CommandExecutionResult<ProjectSnapshot> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				proposalId: params.proposalId,
				...(params.expectedPayloadDigest !== undefined
					? { expectedPayloadDigest: params.expectedPayloadDigest }
					: {}),
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "archived") {
					throw new ProjectStateError(`Project '${params.projectId}' is archived: cannot accept proposals`);
				}

				const proposal = current.proposals[params.proposalId];
				if (!proposal) {
					throw new ValidationError(`Proposal '${params.proposalId}' not found for project '${params.projectId}'`);
				}
				if (proposal.status !== "proposed") {
					throw new ValidationError(
						`Proposal '${params.proposalId}' cannot be accepted because its status is '${proposal.status}' (expected 'proposed')`,
					);
				}

				if (current.acceptedPlanRevision > proposal.basedOnRevision) {
					throw new RevisionConflictError(
						`Proposal '${params.proposalId}' is stale: based on revision ${proposal.basedOnRevision}, but current accepted plan revision is ${current.acceptedPlanRevision}. Recovery: rebase the proposal onto the current revision, re-preview the impact, then re-review before acceptance.`,
					);
				}

				// 08.5: recheck the exact proposal hash at acceptance. The hash
				// covers the exact diff being accepted; a caller-supplied
				// expected digest must match, and the stored digest must still
				// match a recomputation over the proposal content.
				const recomputed = computeProposalPayloadDigest(proposal);
				if (recomputed !== proposal.payloadDigest) {
					throw new ValidationError(
						`Proposal '${params.proposalId}' payload digest mismatch: stored digest does not match recomputed hash over the exact diff being accepted`,
					);
				}
				if (params.expectedPayloadDigest !== undefined && params.expectedPayloadDigest !== proposal.payloadDigest) {
					throw new ValidationError(
						`Proposal '${params.proposalId}' payload digest mismatch: expected digest does not match the proposal hash covering the exact diff being accepted`,
					);
				}

				// 08.5: source revocation invalidates proposal eligibility.
				const revokedIds = new Set(
					Object.values(current.sources)
						.filter((s) => s.revoked)
						.map((s) => s.id),
				);
				if (revokedIds.size > 0) {
					const cited = collectCitedSourceIds(proposal.proposedDelta);
					const revokedCited = cited.filter((id) => revokedIds.has(id));
					if (revokedCited.length > 0) {
						throw new ValidationError(
							`Proposal '${params.proposalId}' is ineligible: cited source(s) revoked: ${revokedCited.join(", ")}`,
						);
					}
				}

				// 09.5 durable revision-change handoff (replaces the 08.5
				// fail-closed refusal stub): a scope-changing acceptance over
				// managed runs no longer refuses. Each active run is held for
				// reconciliation (state needs-reconciliation plus a fencing
				// token rotation so pre-handoff holders cannot settle), open
				// attempts are cancelled while completed output stays
				// historical, tied worker runs are fenced, and every held run
				// is recorded as a RunReconciled event. New work starts only on
				// the new revision; stale settles are refused by the 09.3
				// revision pin. Unmanaged active linked tasks with no durable
				// run still refuse fail-closed below.
				const delta = proposal.proposedDelta;
				const touchesScope =
					(delta.milestones !== undefined && delta.milestones.length > 0) ||
					(delta.criteria !== undefined && delta.criteria.length > 0) ||
					(delta.removedMilestoneIds !== undefined && delta.removedMilestoneIds.length > 0) ||
					(delta.removedCriterionIds !== undefined && delta.removedCriterionIds.length > 0);
				const handoffEvents: Array<{
					type: ProjectEventType;
					idempotencyKey: string;
					payload: Record<string, unknown>;
				}> = [];
				let handoffRunCount = 0;
				if (touchesScope) {
					const activeRunIds = this.connection
						.prepare(
							`SELECT run_id FROM project_runs
						 WHERE project_id = ? AND state IN ('queued', 'running', 'paused', 'verifying')
						 ORDER BY created_at ASC`,
						)
						.all(params.projectId)
						.filter(isRecord)
						.map((row) => String(row.run_id));
					if (activeRunIds.length > 0) {
						const now = new Date().toISOString();
						const nextRevision = current.acceptedPlanRevision + 1;
						for (const runId of activeRunIds) {
							const cancelledAttemptIds = this.holdRunForRevisionHandoff(runId, now);
							handoffEvents.push({
								type: "RunReconciled",
								idempotencyKey: `run-reconciled:${params.projectId}:${runId}:${params.proposalId}`,
								payload: {
									runId,
									proposalId: params.proposalId,
									revision: nextRevision,
									cancelledAttemptIds,
									actor: params.actor,
								},
							});
						}
						handoffRunCount = activeRunIds.length;
					}
				}
				if (touchesScope && handoffRunCount === 0) {
					const activeTaskIds: string[] = [];
					for (const link of Object.values(current.taskLinks)) {
						if (link.disposition !== "active") continue;
						try {
							const task = this.taskStore.getTask(link.taskId);
							if (task && task.status === "active") activeTaskIds.push(link.taskId);
						} catch {
							// A missing task record must not block acceptance; the
							// link itself is historical.
						}
					}
					if (activeTaskIds.length > 0) {
						throw new ProjectStateError(
							`Cannot accept proposal '${params.proposalId}' while ${activeTaskIds.length} linked task run(s) are still active [${activeTaskIds.join(", ")}]: reconciliation-required; start a durable run so the 09.5 revision-change handoff can reconcile in-flight work first`,
						);
					}
				}

				const nextRevision = current.acceptedPlanRevision + 1;

				return {
					events: [
						...handoffEvents,
						{
							type: "ProposalAccepted",
							idempotencyKey: `proposal-accepted:${params.projectId}:${params.proposalId}`,
							payload: {
								proposalId: params.proposalId,
								revision: nextRevision,
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => snapshot,
				};
			},
		});
	}

	/**
	 * Link an engineering task to a project.
	 * Supports atomic task creation if taskId is omitted, milestone validation,
	 * and single owning project enforcement.
	 */
	linkTask(
		requestOrTaskLink: LinkTaskRequest | TaskLink,
		options?: {
			commandId?: string;
			expectedRevision?: number;
			actor?: string;
		},
	): CommandExecutionResult<TaskLink> {
		return this.transaction(() => {
			if ("commandId" in requestOrTaskLink && "expectedRevision" in requestOrTaskLink) {
				const request = requestOrTaskLink as LinkTaskRequest;
				const canonicalInput = {
					projectId: request.projectId,
					expectedRevision: request.expectedRevision,
					...(request.milestoneId !== undefined ? { milestoneId: request.milestoneId } : {}),
					...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
					...(request.taskInput !== undefined ? { taskInput: request.taskInput } : {}),
					declaredDependencies: request.declaredDependencies ?? [],
					criteriaIds: request.criteriaIds ?? [],
				};

				// 1. Check cross-project link rejection first if taskId is provided
				if (request.taskId) {
					const existingLink = this.connection
						.prepare("SELECT project_id FROM project_task_links WHERE task_id = ?")
						.get(request.taskId) as { project_id: string } | undefined;
					if (existingLink && existingLink.project_id !== request.projectId) {
						throw new ValidationError(
							`Task '${request.taskId}' is already linked to project '${existingLink.project_id}'. In this release, a task can only have one owning project.`,
						);
					}
				}

				// 2. Deduplication check
				const existingCmd = this.getCommandResult<TaskLink>(request.commandId);
				if (existingCmd) {
					if (JSON.stringify(existingCmd.input) === JSON.stringify(canonicalInput)) {
						return {
							projectId: existingCmd.projectId,
							revision: existingCmd.revision,
							eventIds: existingCmd.eventIds,
							result: existingCmd.result,
						};
					}
					throw new CommandConflictError(`Command '${request.commandId}' already executed with different payload`);
				}

				// 3. CAS check on project
				const current = this.getProject(request.projectId);
				if (!current) {
					throw new ProjectNotFoundError(`Project '${request.projectId}' not found`);
				}
				if (current.lifecycle === "archived" || current.lifecycle === "paused") {
					throw new ProjectStateError(
						`Project '${request.projectId}' is ${current.lifecycle}: cannot link or dispatch new tasks`,
					);
				}
				if (current.aggregateRevision !== request.expectedRevision) {
					throw new RevisionConflictError(
						`Revision conflict for project '${request.projectId}': expected revision ${request.expectedRevision}, but current revision is ${current.aggregateRevision}`,
					);
				}

				// 4. Resolve or create task atomically
				let taskId = request.taskId;
				let taskRevision = 0;

				if (taskId) {
					const existingTask = this.taskStore.getTask(taskId);
					if (!existingTask) {
						throw new ValidationError(`Task '${taskId}' not found`);
					}
					taskRevision = existingTask.version;
				} else {
					if (!request.taskInput || !request.taskInput.workspaceCwd) {
						throw new ValidationError("Either taskId or taskInput with workspaceCwd is required to link a task");
					}
					const created = this.taskStore.createTask({
						objective: request.taskInput.objective,
						workspaceCwd: request.taskInput.workspaceCwd,
						parentTaskId: request.taskInput.parentTaskId,
					});
					taskId = created.id;
					taskRevision = created.version;
				}

				// 5. Validate milestone if specified
				if (request.milestoneId) {
					const milestone = current.milestones[request.milestoneId];
					if (!milestone) {
						throw new ValidationError(
							`Milestone '${request.milestoneId}' not found in project '${request.projectId}'`,
						);
					}
				}

				// 6. Construct taskLink and execute command
				const taskLink: TaskLink = {
					projectId: request.projectId,
					...(request.milestoneId !== undefined ? { milestoneId: request.milestoneId } : {}),
					taskId,
					taskRevision,
					declaredDependencies: request.declaredDependencies ?? [],
					criteriaIds: request.criteriaIds ?? [],
					disposition: "active",
				};

				const executionResult = this.executeCommand({
					commandId: request.commandId,
					projectId: request.projectId,
					expectedRevision: request.expectedRevision,
					actor: request.actor,
					input: canonicalInput,
					execute: () => ({
						events: [
							{
								type: "TaskLinked",
								idempotencyKey: `task-linked:${request.projectId}:${taskId}:${taskRevision}`,
								payload: { taskLink },
							},
						],
						result: taskLink,
					}),
				});

				this.connection
					.prepare(
						"INSERT OR REPLACE INTO project_task_links (project_id, task_id, milestone_id) VALUES (?, ?, ?)",
					)
					.run(taskLink.projectId, taskLink.taskId, taskLink.milestoneId ?? null);

				return executionResult;
			}

			// Legacy path: taskLink passed directly
			const taskLink = requestOrTaskLink as TaskLink;
			const commandId = options?.commandId ?? `link-task:${taskLink.projectId}:${taskLink.taskId}`;
			const actor = options?.actor ?? "system";

			// Enforce single owning project
			const existingLink = this.connection
				.prepare("SELECT project_id FROM project_task_links WHERE task_id = ?")
				.get(taskLink.taskId) as { project_id: string } | undefined;
			if (existingLink && existingLink.project_id !== taskLink.projectId) {
				throw new ValidationError(
					`Task '${taskLink.taskId}' is already linked to project '${existingLink.project_id}'. In this release, a task can only have one owning project.`,
				);
			}

			const executionResult = this.executeCommand({
				commandId,
				projectId: taskLink.projectId,
				expectedRevision: options?.expectedRevision,
				actor,
				input: taskLink,
				execute: (current) => {
					if (!current) {
						throw new ProjectNotFoundError(`Project '${taskLink.projectId}' not found`);
					}
					return {
						events: [
							{
								type: "TaskLinked",
								idempotencyKey: `task-linked:${taskLink.projectId}:${taskLink.taskId}:${taskLink.taskRevision}`,
								payload: { taskLink },
							},
						],
						result: taskLink,
					};
				},
			});

			this.connection
				.prepare("INSERT OR REPLACE INTO project_task_links (project_id, task_id, milestone_id) VALUES (?, ?, ?)")
				.run(taskLink.projectId, taskLink.taskId, taskLink.milestoneId ?? null);

			return executionResult;
		});
	}

	/**
	 * Record a durable decision on a project.
	 */
	recordDecision(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		decision: Decision;
	}): CommandExecutionResult<Decision> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				decision: params.decision,
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "archived") {
					throw new ProjectStateError(`Project '${params.projectId}' is archived: cannot record new decisions`);
				}

				return {
					events: [
						{
							type: "DecisionRecorded",
							idempotencyKey: `decision-recorded:${params.projectId}:${params.decision.id}`,
							payload: { decision: params.decision },
						},
					],
					result: params.decision,
				};
			},
		});
	}

	/**
	 * Record a durable approval on a project.
	 * The approval is committed as a project event before any effect it
	 * authorizes; evaluation rehydrates from the event log.
	 */
	recordApproval(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		approval: ProjectApproval;
	}): CommandExecutionResult<ProjectApproval> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				approval: params.approval,
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "archived") {
					throw new ProjectStateError(`Project '${params.projectId}' is archived: cannot record new approvals`);
				}

				return {
					events: [
						{
							type: "ApprovalRecorded",
							idempotencyKey: `approval-recorded:${params.projectId}:${params.approval.id}`,
							payload: { approval: params.approval },
						},
					],
					result: params.approval,
				};
			},
		});
	}

	/**
	 * List durable approvals rehydrated from the project event log.
	 */
	getApprovals(projectId: string): ProjectApproval[] {
		const project = this.getProject(projectId);
		if (!project) {
			throw new ProjectNotFoundError(`Project '${projectId}' not found`);
		}
		return Object.values(project.approvals ?? {}).sort((a, b) =>
			a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0,
		);
	}

	/**
	 * Set (or replace) the budget allocation for a project in integer minor
	 * units with a pricing-version reference. Committed in the same SQLite
	 * transaction as the companion BudgetAllocated project event.
	 */
	allocateBudget(params: {
		actor: string;
		projectId: string;
		amountMinor: number;
		currency: string;
		pricingVersion: string;
	}): BudgetAllocation {
		return this.transaction(() => {
			const current = this.getProject(params.projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
			}
			if (!isIntegerMinorUnits(params.amountMinor)) {
				throw new ValidationError("amountMinor must be a non-negative integer in minor currency units");
			}
			if (!params.currency?.trim()) {
				throw new ValidationError("currency is required and must be a non-empty string");
			}
			if (!params.pricingVersion?.trim()) {
				throw new ValidationError("pricingVersion is required and must be a non-empty string");
			}

			const now = new Date().toISOString();
			const allocation: BudgetAllocation = {
				projectId: params.projectId,
				amountMinor: params.amountMinor,
				currency: params.currency.trim(),
				pricingVersion: params.pricingVersion.trim(),
				updatedAt: now,
			};
			this.connection
				.prepare(
					`INSERT INTO project_budget_allocations (project_id, amount_minor, currency, pricing_version, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(project_id) DO UPDATE SET
						amount_minor = excluded.amount_minor,
						currency = excluded.currency,
						pricing_version = excluded.pricing_version,
						updated_at = excluded.updated_at`,
				)
				.run(allocation.projectId, allocation.amountMinor, allocation.currency, allocation.pricingVersion, now);

			this.appendEvent(params.projectId, {
				type: "BudgetAllocated",
				idempotencyKey: `budget-allocated:${params.projectId}:${allocation.amountMinor}:${allocation.currency}:${allocation.pricingVersion}`,
				payload: { allocation, actor: params.actor },
				occurredAt: now,
			});
			this.refreshSnapshot(params.projectId, now);
			return allocation;
		});
	}

	/**
	 * Reserve budget transactionally before model/compute work. The
	 * check-and-insert runs inside a single synchronous SQLite transaction, so
	 * concurrent admissions cannot exceed the available allocation. Unknown
	 * cost (no defensible upper bound) is refused, never treated as zero.
	 */
	reserveBudget(params: {
		actor: string;
		projectId: string;
		reservationId: string;
		upperBoundMinor?: number | null;
		operationDigest?: string;
	}): BudgetReservation {
		return this.transaction(() => {
			const current = this.getProject(params.projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
			}
			if (!params.reservationId?.trim()) {
				throw new ValidationError("reservationId is required and must be a non-empty string");
			}
			const reservationId = params.reservationId.trim();

			const existing = this.getReservationRow(reservationId);
			if (existing) {
				const samePayload =
					existing.project_id === params.projectId &&
					existing.upper_bound_minor === params.upperBoundMinor &&
					(existing.operation_digest ?? undefined) === params.operationDigest;
				if (samePayload) return this.toReservation(existing);
				throw new IdempotencyConflictError(`Reservation '${reservationId}' already exists with different payload`);
			}

			const sums = this.budgetSums(params.projectId);
			const disclosureBase = {
				inFlightMinor: sums.activeReservedMinor,
				settledSpentMinor: sums.settledSpentMinor,
				unknownUsageCount: sums.unknownUsageCount,
				pricingVersion: sums.pricingVersion,
			};

			if (params.upperBoundMinor === undefined || params.upperBoundMinor === null) {
				throw new InsufficientBudgetError("unknown-upper-bound", {
					availableMinor: sums.availableMinor ?? 0,
					requestedUpperBoundMinor: null,
					...disclosureBase,
					limitNote:
						`No defensible upper bound was provided for reservation '${reservationId}'; ` +
						`unknown cost is unknown, not zero, so the reservation is refused. ` +
						formatLimitNote(disclosureBase),
				});
			}
			if (!isIntegerMinorUnits(params.upperBoundMinor)) {
				throw new ValidationError("upperBoundMinor must be a non-negative integer in minor currency units");
			}

			if (sums.allocationMinor === null) {
				throw new InsufficientBudgetError("no-allocation", {
					availableMinor: 0,
					requestedUpperBoundMinor: params.upperBoundMinor,
					...disclosureBase,
					limitNote:
						`Project '${params.projectId}' has no budget allocation; further spend is refused. ` +
						formatLimitNote(disclosureBase),
				});
			}

			const available = computeAvailability({
				allocationMinor: sums.allocationMinor,
				activeReservedMinor: sums.activeReservedMinor,
				settledSpentMinor: sums.settledSpentMinor,
			}) as number;
			if (params.upperBoundMinor > available) {
				const disclosure: BudgetDisclosure = {
					availableMinor: available,
					requestedUpperBoundMinor: params.upperBoundMinor,
					...disclosureBase,
					limitNote: formatLimitNote(disclosureBase),
				};
				throw new InsufficientBudgetError("exceeds-available", disclosure);
			}

			const now = new Date().toISOString();
			this.connection
				.prepare(
					`INSERT INTO budget_reservations
						(reservation_id, project_id, upper_bound_minor, status, operation_digest, created_at, updated_at)
					 VALUES (?, ?, ?, 'reserved', ?, ?, ?)`,
				)
				.run(
					reservationId,
					params.projectId,
					params.upperBoundMinor,
					params.operationDigest?.trim() || null,
					now,
					now,
				);
			this.appendEvent(params.projectId, {
				type: "BudgetReserved",
				idempotencyKey: `budget-reserved:${params.projectId}:${reservationId}`,
				payload: {
					reservationId,
					upperBoundMinor: params.upperBoundMinor,
					operationDigest: params.operationDigest?.trim(),
					actor: params.actor,
				},
				occurredAt: now,
			});
			this.refreshSnapshot(params.projectId, now);
			const row = this.getReservationRow(reservationId);
			if (!row) throw new Error(`Failed to retrieve inserted reservation '${reservationId}'`);
			return this.toReservation(row);
		});
	}

	/**
	 * Record usage incrementally under a reservation. Stable usage IDs are
	 * deduplicated: the same ID with the same payload returns the existing
	 * record, while a conflicting payload is rejected. Usage is recorded for
	 * failed attempts as well; unknown cost is stored as null (unknown, not
	 * zero). Token counts and elapsed time are recorded separately.
	 */
	recordUsage(params: RecordUsageInput): BudgetUsageRecord {
		return this.transaction(() => {
			if (!params.usageId?.trim()) {
				throw new ValidationError("usageId is required and must be a non-empty string");
			}
			if (!params.reservationId?.trim()) {
				throw new ValidationError("reservationId is required and must be a non-empty string");
			}
			if (!["completed", "failed", "aborted"].includes(params.outcome)) {
				throw new ValidationError("outcome must be 'completed', 'failed', or 'aborted'");
			}
			if (params.amountMinor !== undefined && params.amountMinor !== null) {
				if (!isIntegerMinorUnits(params.amountMinor)) {
					throw new ValidationError("amountMinor must be a non-negative integer in minor currency units");
				}
			}
			for (const [field, value] of [
				["tokensInput", params.tokensInput],
				["tokensOutput", params.tokensOutput],
				["elapsedMs", params.elapsedMs],
			] as const) {
				if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
					throw new ValidationError(`${field} must be a non-negative integer if provided`);
				}
			}

			const usageId = params.usageId.trim();
			const reservationId = params.reservationId.trim();

			const existingUsage = this.getUsageRow(usageId);
			const candidate = {
				reservationId,
				amountMinor: params.amountMinor ?? null,
				tokensInput: params.tokensInput,
				tokensOutput: params.tokensOutput,
				elapsedMs: params.elapsedMs,
				outcome: params.outcome,
			};
			if (existingUsage) {
				const current = this.toUsage(existingUsage);
				const samePayload =
					current.reservationId === candidate.reservationId &&
					current.amountMinor === candidate.amountMinor &&
					current.tokensInput === candidate.tokensInput &&
					current.tokensOutput === candidate.tokensOutput &&
					current.elapsedMs === candidate.elapsedMs &&
					current.outcome === candidate.outcome;
				if (samePayload) return current;
				throw new IdempotencyConflictError(`Usage '${usageId}' already recorded with different payload`);
			}

			const reservation = this.getReservationRow(reservationId);
			if (!reservation) {
				throw new ValidationError(`Reservation '${reservationId}' not found`);
			}
			if (reservation.status === "settled") {
				throw new ValidationError(`Reservation '${reservationId}' is already settled: usage is closed`);
			}
			if (reservation.status === "released") {
				throw new ValidationError(`Reservation '${reservationId}' was released: usage is closed`);
			}
			const projectId = reservation.project_id as string;

			const now = new Date().toISOString();
			this.connection
				.prepare(
					`INSERT INTO budget_usage
						(usage_id, project_id, reservation_id, amount_minor, tokens_input, tokens_output, elapsed_ms, outcome, recorded_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					usageId,
					projectId,
					reservationId,
					(params.amountMinor ?? null) as number | null,
					(params.tokensInput ?? null) as number | null,
					(params.tokensOutput ?? null) as number | null,
					(params.elapsedMs ?? null) as number | null,
					params.outcome,
					now,
				);
			this.appendEvent(projectId, {
				type: "BudgetUsageRecorded",
				idempotencyKey: `budget-usage:${usageId}`,
				payload: { usageId, ...candidate },
				occurredAt: now,
			});
			this.refreshSnapshot(projectId, now);
			const row = this.getUsageRow(usageId);
			if (!row) throw new Error(`Failed to retrieve inserted usage '${usageId}'`);
			return this.toUsage(row);
		});
	}

	/**
	 * Settle a reservation once. Settles the known usage total, releases the
	 * remaining bound, and is idempotent: settling an already-settled
	 * reservation returns the original settlement without double-counting.
	 */
	settleReservation(params: { actor: string; reservationId: string }): BudgetSettlement {
		return this.transaction(() => {
			if (!params.reservationId?.trim()) {
				throw new ValidationError("reservationId is required and must be a non-empty string");
			}
			const reservationId = params.reservationId.trim();
			const reservation = this.getReservationRow(reservationId);
			if (!reservation) {
				throw new ValidationError(`Reservation '${reservationId}' not found`);
			}
			const projectId = reservation.project_id as string;
			const upperBound = reservation.upper_bound_minor as number;

			if (reservation.status === "settled") {
				return this.computeSettlement(projectId, reservationId, upperBound, String(reservation.updated_at));
			}
			if (reservation.status === "released") {
				throw new ValidationError(`Reservation '${reservationId}' was released and cannot be settled`);
			}

			const now = new Date().toISOString();
			this.connection
				.prepare("UPDATE budget_reservations SET status = 'settled', updated_at = ? WHERE reservation_id = ?")
				.run(now, reservationId);
			const settlement = this.computeSettlement(projectId, reservationId, upperBound, now);
			this.appendEvent(projectId, {
				type: "BudgetSettled",
				idempotencyKey: `budget-settled:${reservationId}`,
				payload: { ...settlement, actor: params.actor },
				occurredAt: now,
			});
			this.refreshSnapshot(projectId, now);
			return settlement;
		});
	}

	/**
	 * Release a live reservation (e.g. cancelled work). Settled reservations
	 * cannot be released; releasing an already-released reservation is a no-op.
	 */
	releaseReservation(params: { actor: string; reservationId: string; reason?: string }): BudgetReservation {
		return this.transaction(() => {
			if (!params.reservationId?.trim()) {
				throw new ValidationError("reservationId is required and must be a non-empty string");
			}
			const reservationId = params.reservationId.trim();
			const reservation = this.getReservationRow(reservationId);
			if (!reservation) {
				throw new ValidationError(`Reservation '${reservationId}' not found`);
			}
			if (reservation.status === "settled") {
				throw new ValidationError(`Reservation '${reservationId}' is already settled and cannot be released`);
			}
			const projectId = reservation.project_id as string;
			if (reservation.status === "released") {
				return this.toReservation(reservation);
			}

			const now = new Date().toISOString();
			this.connection
				.prepare("UPDATE budget_reservations SET status = 'released', updated_at = ? WHERE reservation_id = ?")
				.run(now, reservationId);
			this.appendEvent(projectId, {
				type: "BudgetReservationReleased",
				idempotencyKey: `budget-released:${reservationId}:${now}`,
				payload: { reservationId, reason: params.reason?.trim(), actor: params.actor },
				occurredAt: now,
			});
			this.refreshSnapshot(projectId, now);
			const row = this.getReservationRow(reservationId);
			if (!row) throw new Error(`Failed to retrieve released reservation '${reservationId}'`);
			return this.toReservation(row);
		});
	}

	/**
	 * Reconcile interrupted reservations: release live reservations created
	 * before the cutoff so their bound returns to the available allocation.
	 * Reconciliation never re-executes work; it only frees the bound.
	 */
	reconcileReservations(params: { actor: string; projectId: string; staleBefore: string }): BudgetReservation[] {
		return this.transaction(() => {
			const current = this.getProject(params.projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
			}
			if (!params.staleBefore?.trim() || Number.isNaN(Date.parse(params.staleBefore))) {
				throw new ValidationError("staleBefore is required and must be a valid timestamp");
			}

			const stale = this.connection
				.prepare(
					`SELECT * FROM budget_reservations
					 WHERE project_id = ? AND status = 'reserved' AND created_at < ?
					 ORDER BY created_at ASC`,
				)
				.all(params.projectId, new Date(params.staleBefore).toISOString());

			if (stale.length === 0) return [];

			const now = new Date().toISOString();
			const released: BudgetReservation[] = [];
			for (const row of stale) {
				if (!isRecord(row) || typeof row.reservation_id !== "string") continue;
				this.connection
					.prepare("UPDATE budget_reservations SET status = 'released', updated_at = ? WHERE reservation_id = ?")
					.run(now, row.reservation_id);
				this.appendEvent(params.projectId, {
					type: "BudgetReservationReleased",
					idempotencyKey: `budget-released:${row.reservation_id}:${now}`,
					payload: {
						reservationId: row.reservation_id,
						reason: `interrupted reservation reconciled (created before ${params.staleBefore})`,
						actor: params.actor,
					},
					occurredAt: now,
				});
				const updated = this.getReservationRow(row.reservation_id);
				if (updated) released.push(this.toReservation(updated));
			}
			this.refreshSnapshot(params.projectId, now);
			return released;
		});
	}

	/**
	 * Read the current budget view for a project: allocation, in-flight
	 * reservations, settled spend, unknown usage count, and availability.
	 */
	getBudgetView(projectId: string): ProjectBudgetView {
		const current = this.getProject(projectId);
		if (!current) {
			throw new ProjectNotFoundError(`Project '${projectId}' not found`);
		}
		const sums = this.budgetSums(projectId);
		return {
			projectId,
			allocationMinor: sums.allocationMinor,
			currency: sums.currency,
			pricingVersion: sums.pricingVersion,
			activeReservedMinor: sums.activeReservedMinor,
			inFlightCount: sums.inFlightCount,
			settledSpentMinor: sums.settledSpentMinor,
			unknownUsageCount: sums.unknownUsageCount,
			availableMinor: sums.availableMinor,
		};
	}

	private budgetSums(projectId: string): {
		allocationMinor: number | null;
		currency: string | null;
		pricingVersion: string | null;
		activeReservedMinor: number;
		inFlightCount: number;
		settledSpentMinor: number;
		unknownUsageCount: number;
		availableMinor: number | null;
	} {
		const allocation = this.connection
			.prepare("SELECT * FROM project_budget_allocations WHERE project_id = ?")
			.get(projectId);

		const reserved = this.connection
			.prepare(
				`SELECT COUNT(*) as count, COALESCE(SUM(upper_bound_minor), 0) as total
				 FROM budget_reservations WHERE project_id = ? AND status = 'reserved'`,
			)
			.get(projectId) as { count: number; total: number };

		const unknown = this.connection
			.prepare("SELECT COUNT(*) as unknown_count FROM budget_usage WHERE project_id = ? AND amount_minor IS NULL")
			.get(projectId) as { unknown_count: number };
		// Known spend counts settled reservations only. Usage recorded under
		// a still-reserved reservation is already covered by that
		// reservation's upper bound (activeReservedMinor); counting it here
		// too would subtract the same spend twice from availability.
		const known = this.connection
			.prepare(
				`SELECT COALESCE(SUM(u.amount_minor), 0) as total
				 FROM budget_usage u
				 JOIN budget_reservations r ON u.reservation_id = r.reservation_id
				 WHERE u.project_id = ? AND u.amount_minor IS NOT NULL AND r.status = 'settled'`,
			)
			.get(projectId) as { total: number };

		const allocationMinor =
			isRecord(allocation) && typeof allocation.amount_minor === "number" ? allocation.amount_minor : null;
		return {
			allocationMinor,
			currency: isRecord(allocation) && typeof allocation.currency === "string" ? allocation.currency : null,
			pricingVersion:
				isRecord(allocation) && typeof allocation.pricing_version === "string" ? allocation.pricing_version : null,
			activeReservedMinor: reserved.total,
			inFlightCount: reserved.count,
			settledSpentMinor: known.total,
			unknownUsageCount: unknown.unknown_count,
			availableMinor: computeAvailability({
				allocationMinor,
				activeReservedMinor: reserved.total,
				settledSpentMinor: known.total,
			}),
		};
	}

	private computeSettlement(
		projectId: string,
		reservationId: string,
		upperBoundMinor: number,
		settledAt: string,
	): BudgetSettlement {
		const rows = this.connection.prepare("SELECT * FROM budget_usage WHERE reservation_id = ?").all(reservationId);
		let spentMinor = 0;
		let unknownCount = 0;
		for (const row of rows) {
			if (!isRecord(row)) continue;
			if (typeof row.amount_minor === "number") spentMinor += row.amount_minor;
			else unknownCount += 1;
		}
		return {
			reservationId,
			projectId,
			spentMinor,
			unknownCount,
			releasedMinor: Math.max(0, upperBoundMinor - spentMinor),
			settledAt,
		};
	}

	private getReservationRow(reservationId: string): Record<string, unknown> | undefined {
		const row = this.connection
			.prepare("SELECT * FROM budget_reservations WHERE reservation_id = ?")
			.get(reservationId);
		return isRecord(row) ? row : undefined;
	}

	private getUsageRow(usageId: string): Record<string, unknown> | undefined {
		const row = this.connection.prepare("SELECT * FROM budget_usage WHERE usage_id = ?").get(usageId);
		return isRecord(row) ? row : undefined;
	}

	private toReservation(row: Record<string, unknown>): BudgetReservation {
		return {
			reservationId: String(row.reservation_id),
			projectId: String(row.project_id),
			upperBoundMinor: Number(row.upper_bound_minor),
			status: row.status as BudgetReservationStatus,
			...(typeof row.operation_digest === "string" ? { operationDigest: row.operation_digest } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	private toUsage(row: Record<string, unknown>): BudgetUsageRecord {
		return {
			usageId: String(row.usage_id),
			projectId: String(row.project_id),
			reservationId: String(row.reservation_id),
			amountMinor: typeof row.amount_minor === "number" ? row.amount_minor : null,
			...(typeof row.tokens_input === "number" ? { tokensInput: row.tokens_input } : {}),
			...(typeof row.tokens_output === "number" ? { tokensOutput: row.tokens_output } : {}),
			...(typeof row.elapsed_ms === "number" ? { elapsedMs: row.elapsed_ms } : {}),
			outcome: row.outcome as BudgetUsageOutcome,
			recordedAt: String(row.recorded_at),
		};
	}

	/**
	 * Transition project lifecycle (active, paused, archived).
	 */
	setLifecycle(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		lifecycle: ProjectLifecycle;
	}): CommandExecutionResult<ProjectSnapshot> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				lifecycle: params.lifecycle,
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}

				if (current.lifecycle === "archived" && params.lifecycle !== "archived") {
					throw new ProjectStateError(
						`Project '${params.projectId}' is archived: cannot transition from archived to '${params.lifecycle}'`,
					);
				}

				// Valid transitions per contract:
				// draft -> active on scope acceptance (or explicit)
				// active <-> paused by owner
				// draft/active/paused -> archived
				if (current.lifecycle === params.lifecycle) {
					// No-op transition
					return {
						events: [],
						getResult: (snapshot) => snapshot,
					};
				}

				return {
					events: [
						{
							type: "ProjectLifecycleChanged",
							idempotencyKey: `lifecycle-changed:${params.projectId}:${params.lifecycle}:${params.expectedRevision}`,
							payload: { lifecycle: params.lifecycle, actor: params.actor },
						},
					],
					getResult: (snapshot) => snapshot,
				};
			},
		});
	}

	recordSourceReference(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		source: SourceReference;
		input?: unknown;
	}): CommandExecutionResult<SourceReference> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: params.input ?? { source: params.source },
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "paused" || current.lifecycle === "archived") {
					throw new ProjectStateError(`Cannot record source reference on project in '${current.lifecycle}' state`);
				}

				return {
					events: [
						{
							type: "SourceReferenceRecorded",
							idempotencyKey: `source-recorded:${params.projectId}:${params.source.id}:${params.expectedRevision}`,
							payload: { source: params.source },
						},
					],
					result: params.source,
					getResult: (snapshot) => snapshot.sources[params.source.id],
				};
			},
		});
	}

	revokeSourceReference(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		sourceId: string;
		reason?: string;
	}): CommandExecutionResult<SourceReference> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: { sourceId: params.sourceId, reason: params.reason },
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle === "paused" || current.lifecycle === "archived") {
					throw new ProjectStateError(`Cannot revoke source reference on project in '${current.lifecycle}' state`);
				}

				const existing = current.sources[params.sourceId];
				if (!existing) {
					throw new ValidationError(`Source '${params.sourceId}' not found in project '${params.projectId}'`);
				}
				if (existing.revoked) {
					throw new ValidationError(`Source '${params.sourceId}' is already revoked`);
				}

				return {
					events: [
						{
							type: "SourceReferenceRevoked",
							idempotencyKey: `source-revoked:${params.projectId}:${params.sourceId}:${params.expectedRevision}`,
							payload: {
								sourceId: params.sourceId,
								reason: params.reason,
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => snapshot.sources[params.sourceId],
				};
			},
		});
	}

	getTaskLinks(projectId: string): TaskLink[] {
		const project = this.getProject(projectId);
		return project ? Object.values(project.taskLinks) : [];
	}

	getTaskLink(projectId: string, taskId: string): TaskLink | undefined {
		return this.getProject(projectId)?.taskLinks[taskId];
	}

	/**
	 * Plan 09 (slice 09.3) durable serial runs.
	 *
	 * Attempt dispatch rows are persisted inside the same SQLite transaction
	 * that appends the run lifecycle event, so dispatch exists before any
	 * driver work starts. The run row carries the single-run lease
	 * (leaseOwner + fencingToken): only the holder of the current token can
	 * settle, so a second driver or a stale holder cannot settle a newer
	 * attempt. Run completion never touches milestone lifecycle; acceptance
	 * stays a separate gate.
	 */
	startMilestoneRun(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		milestoneId: string;
		candidateBase?: string;
		reservationIds?: string[];
		pendingEffects?: Array<{ operation: string; operationDigest: string }>;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				milestoneId: params.milestoneId,
				...(params.candidateBase !== undefined ? { candidateBase: params.candidateBase } : {}),
				...(params.reservationIds !== undefined ? { reservationIds: params.reservationIds } : {}),
				...(params.pendingEffects !== undefined ? { pendingEffects: params.pendingEffects } : {}),
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				if (current.lifecycle !== "active") {
					throw new ProjectStateError(
						`Project '${params.projectId}' is ${current.lifecycle}: cannot start milestone runs`,
					);
				}
				const milestone = current.milestones[params.milestoneId];
				if (!milestone) {
					throw new ValidationError(
						`Milestone '${params.milestoneId}' not found in project '${params.projectId}'`,
					);
				}
				if (milestone.lifecycle === "cancelled") {
					throw new ValidationError(`Milestone '${params.milestoneId}' is cancelled: cannot start a run`);
				}
				if (milestone.lifecycle === "accepted") {
					throw new ValidationError(
						`Milestone '${params.milestoneId}' is already accepted: runs never re-execute accepted scope`,
					);
				}

				const milestoneTasks = Object.values(current.taskLinks).filter(
					(link) => link.milestoneId === params.milestoneId && link.disposition === "active",
				);
				if (milestoneTasks.length === 0) {
					throw new ValidationError(
						`Milestone '${params.milestoneId}' has no linked tasks: empty work is refused`,
					);
				}
				const nodes = milestoneTasks.map((link) => ({
					taskId: link.taskId,
					declaredDependencies: link.declaredDependencies ?? [],
				}));
				try {
					detectTaskDependencyCycle(nodes);
				} catch (error) {
					throw new ValidationError(
						`Milestone '${params.milestoneId}' task dependencies are cyclic: ${error instanceof Error ? error.message : String(error)}`,
					);
				}

				const leaseHolder = this.connection
					.prepare(
						`SELECT run_id FROM project_runs
						 WHERE project_id = ? AND milestone_id = ?
						 AND state IN ('queued', 'running', 'paused', 'verifying')
						 LIMIT 1`,
					)
					.get(params.projectId, params.milestoneId);
				if (isRecord(leaseHolder) && typeof leaseHolder.run_id === "string") {
					throw new ProjectStateError(
						`Milestone '${params.milestoneId}' already holds an active run lease (run '${leaseHolder.run_id}'): a second driver cannot start`,
					);
				}

				const ready = computeReadyTasks(nodes, new Set(), new Set(), new Set());
				if (ready.length === 0) {
					throw new ValidationError(
						`Milestone '${params.milestoneId}' has no dispatchable tasks: dependencies are unsatisfiable`,
					);
				}

				const runId = randomUUID();
				const now = new Date().toISOString();
				const candidateBase = params.candidateBase?.trim() || null;
				const reservationIds = [...(params.reservationIds ?? [])];
				const pendingEffects: RunPendingEffect[] = (params.pendingEffects ?? []).map((effect) => ({
					operation: effect.operation,
					operationDigest: effect.operationDigest,
					status: "pending" as const,
				}));
				this.connection
					.prepare(
						`INSERT INTO project_runs
							(run_id, project_id, milestone_id, state, accepted_revision, candidate_base,
							 lease_owner, fencing_token, pending_effects_json, verification_refs_json,
							 suspended_json, created_at, updated_at)
						 VALUES (?, ?, ?, 'running', ?, ?, ?, 1, ?, '[]', '[]', ?, ?)`,
					)
					.run(
						runId,
						params.projectId,
						params.milestoneId,
						current.acceptedPlanRevision,
						candidateBase,
						params.actor,
						JSON.stringify(pendingEffects),
						now,
						now,
					);

				const attemptIds: string[] = [];
				// Serial dispatch: exactly one ready task starts. Each settle
				// dispatches at most one successor, so attempts never overlap
				// and a later settle cannot re-dispatch in-flight work.
				const firstTask = ready[0] as string;
				attemptIds.push(
					this.insertRunAttempt({
						runId,
						taskId: firstTask,
						attemptNumber: 1,
						retryCount: 0,
						state: "running",
						workspacePath: attemptWorkspacePath(candidateBase, runId, firstTask, 1),
						fencingToken: 1,
						now,
					}),
				);

				return {
					events: [
						{
							type: "RunStarted",
							idempotencyKey: `run-started:${params.projectId}:${runId}`,
							payload: {
								runId,
								milestoneId: params.milestoneId,
								acceptedRevision: current.acceptedPlanRevision,
								attemptIds,
								reservationIds,
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, runId),
				};
			},
		});
	}

	/**
	 * Settle a dispatched attempt. The presented fencing token must match the
	 * run's current token and the attempt must be the newest for its task;
	 * stale holders and superseded attempts are rejected without mutation.
	 */
	settleRunAttempt(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		attemptId: string;
		fencingToken: number;
		outcome: "completed" | "failed" | "blocked";
		reason?: string;
		verificationRef?: string;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				runId: params.runId,
				attemptId: params.attemptId,
				fencingToken: params.fencingToken,
				outcome: params.outcome,
				...(params.reason !== undefined ? { reason: params.reason } : {}),
				...(params.verificationRef !== undefined ? { verificationRef: params.verificationRef } : {}),
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				const run = this.readRunRow(params.runId);
				if (!run || run.project_id !== params.projectId) {
					throw new ValidationError(`Run '${params.runId}' not found in project '${params.projectId}'`);
				}
				if (current.acceptedPlanRevision !== Number(run.accepted_revision)) {
					this.updateRunState(params.runId, "needs-reconciliation");
					throw new ProjectStateError(
						`Run '${params.runId}' is pinned to accepted revision ${run.accepted_revision} but the project is at ${current.acceptedPlanRevision}: needs-reconciliation; hold dispatch until the 09.5 handoff reconciles it`,
					);
				}
				if (run.state !== "running") {
					throw new ProjectStateError(
						`Run '${params.runId}' is '${run.state}': attempts settle only while running`,
					);
				}
				const attempts = this.listAttemptRows(params.runId);
				const attempt = attempts.find((row) => String(row.attempt_id) === params.attemptId);
				if (!attempt) {
					throw new ValidationError(`Attempt '${params.attemptId}' not found in run '${params.runId}'`);
				}
				if (
					Number(attempt.fencing_token) !== params.fencingToken ||
					params.fencingToken !== Number(run.fencing_token)
				) {
					throw new ProjectStateError(
						`Stale fencing token for run '${params.runId}': presented ${params.fencingToken}, current is ${run.fencing_token}; a stale lease holder cannot settle`,
					);
				}
				const newerExists = attempts.some(
					(row) =>
						String(row.task_id) === String(attempt.task_id) &&
						Number(row.attempt_number) > Number(attempt.attempt_number),
				);
				if (newerExists) {
					throw new ProjectStateError(
						`Attempt '${params.attemptId}' is superseded by a newer attempt for task '${attempt.task_id}': cannot settle an older attempt`,
					);
				}
				if (attempt.state !== "running" && attempt.state !== "queued") {
					throw new ProjectStateError(
						`Attempt '${params.attemptId}' is already '${attempt.state}': duplicate settle is refused`,
					);
				}

				const now = new Date().toISOString();
				const reason = params.reason?.trim() || null;
				this.connection
					.prepare(
						"UPDATE project_run_attempts SET state = ?, outcome = ?, reason = ?, updated_at = ? WHERE attempt_id = ?",
					)
					.run(params.outcome, params.outcome, reason, now, params.attemptId);

				if (params.outcome === "completed" && params.verificationRef?.trim()) {
					const refs = JSON.parse(String(run.verification_refs_json)) as string[];
					refs.push(params.verificationRef.trim());
					this.connection
						.prepare("UPDATE project_runs SET verification_refs_json = ?, updated_at = ? WHERE run_id = ?")
						.run(JSON.stringify(refs), now, params.runId);
				}

				this.advanceRunAfterSettle({
					current,
					runId: params.runId,
					settledTaskId: String(attempt.task_id),
					outcome: params.outcome,
					reason,
					now,
				});

				return {
					events: [
						{
							type: "RunAttemptSettled",
							idempotencyKey: `run-attempt-settled:${params.projectId}:${params.runId}:${params.attemptId}:${params.outcome}`,
							payload: {
								runId: params.runId,
								attemptId: params.attemptId,
								outcome: params.outcome,
								fencingToken: params.fencingToken,
								...(reason ? { reason } : {}),
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, params.runId),
				};
			},
		});
	}

	/**
	 * Pause a running run. The fencing token is preserved so the same driver
	 * can resume; resume rotates the token to fence pre-pause holders.
	 */
	pauseRun(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: { projectId: params.projectId, expectedRevision: params.expectedRevision, runId: params.runId },
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				const run = this.readRunRow(params.runId);
				if (!run || run.project_id !== params.projectId) {
					throw new ValidationError(`Run '${params.runId}' not found in project '${params.projectId}'`);
				}
				if (run.state !== "running") {
					throw new ProjectStateError(`Cannot pause run '${params.runId}' while it is '${run.state}'`);
				}
				this.updateRunState(params.runId, "paused");
				return {
					events: [
						{
							type: "RunPaused",
							idempotencyKey: `run-paused:${params.projectId}:${params.runId}:${params.expectedRevision}`,
							payload: { runId: params.runId, actor: params.actor },
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, params.runId),
				};
			},
		});
	}

	/**
	 * Resume a paused run under a new fencing epoch: the token rotates so any
	 * pre-pause lease holder is fenced off and cannot settle afterwards.
	 */
	resumeRun(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: { projectId: params.projectId, expectedRevision: params.expectedRevision, runId: params.runId },
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				const run = this.readRunRow(params.runId);
				if (!run || run.project_id !== params.projectId) {
					throw new ValidationError(`Run '${params.runId}' not found in project '${params.projectId}'`);
				}
				if (run.state !== "paused") {
					throw new ProjectStateError(
						`Cannot resume run '${params.runId}' while it is '${run.state}' (not paused)`,
					);
				}
				if (current.acceptedPlanRevision !== Number(run.accepted_revision)) {
					this.updateRunState(params.runId, "needs-reconciliation");
					throw new ProjectStateError(
						`Run '${params.runId}' is pinned to accepted revision ${run.accepted_revision} but the project is at ${current.acceptedPlanRevision}: needs-reconciliation`,
					);
				}
				const nextToken = Number(run.fencing_token) + 1;
				const now = new Date().toISOString();
				this.connection
					.prepare(
						"UPDATE project_runs SET state = 'running', fencing_token = ?, lease_owner = ?, updated_at = ? WHERE run_id = ?",
					)
					.run(nextToken, params.actor, now, params.runId);
				return {
					events: [
						{
							type: "RunResumed",
							idempotencyKey: `run-resumed:${params.projectId}:${params.runId}:${nextToken}`,
							payload: { runId: params.runId, fencingToken: nextToken, actor: params.actor },
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, params.runId),
				};
			},
		});
	}

	/**
	 * Cancel a run from running, paused, verifying, or needs-reconciliation.
	 * Open attempts are marked cancelled; completed work is left intact.
	 */
	cancelRun(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		reason?: string;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				runId: params.runId,
				...(params.reason !== undefined ? { reason: params.reason } : {}),
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				const run = this.readRunRow(params.runId);
				if (!run || run.project_id !== params.projectId) {
					throw new ValidationError(`Run '${params.runId}' not found in project '${params.projectId}'`);
				}
				if (!["running", "paused", "verifying", "needs-reconciliation"].includes(String(run.state))) {
					throw new ProjectStateError(`Cannot cancel run '${params.runId}' while it is '${run.state}'`);
				}
				const now = new Date().toISOString();
				this.connection
					.prepare("UPDATE project_runs SET state = 'cancelled', updated_at = ? WHERE run_id = ?")
					.run(now, params.runId);
				this.connection
					.prepare(
						`UPDATE project_run_attempts SET state = 'cancelled', updated_at = ?
						 WHERE run_id = ? AND state IN ('queued', 'running')`,
					)
					.run(now, params.runId);
				return {
					events: [
						{
							type: "RunCancelled",
							idempotencyKey: `run-cancelled:${params.projectId}:${params.runId}`,
							payload: {
								runId: params.runId,
								...(params.reason?.trim() ? { reason: params.reason.trim() } : {}),
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, params.runId),
				};
			},
		});
	}

	/**
	 * Plan 09 (slice 09.5) local worker runs.
	 *
	 * Each row is the durable record of one launched worker process: the run
	 * ID and log path survive child-process death and owner-process death.
	 * Creation takes a {commandId, actor} envelope and is idempotent on
	 * commandId (same payload returns the existing run; a reused commandId
	 * with a different payload conflicts). Transitions take an actor and are
	 * naturally idempotent on repeat; conflicting transitions fail closed.
	 * Heartbeats are worker-originated and carry no actor.
	 */
	launchWorkerRun(params: {
		commandId: string;
		actor: string;
		projectId: string;
		milestoneId?: string;
		taskId?: string;
		attemptId?: string;
		runId?: string;
		logsPath: string;
		leaseTtlMs?: number;
	}): WorkerRunView {
		return this.transaction(() => {
			const commandId = this.requireWorkerString(params.commandId, "commandId");
			const actor = this.requireWorkerString(params.actor, "actor");
			const projectId = this.requireWorkerString(params.projectId, "projectId");
			const logsPath = this.requireWorkerString(params.logsPath, "logsPath");
			const runId = params.runId?.trim() || randomUUID();
			const milestoneId = params.milestoneId?.trim() || null;
			const taskId = params.taskId?.trim() || null;
			const attemptId = params.attemptId?.trim() || null;
			const leaseTtlMs = params.leaseTtlMs ?? 60_000;
			if (!Number.isInteger(leaseTtlMs) || leaseTtlMs <= 0) {
				throw new ValidationError("leaseTtlMs must be a positive integer in milliseconds if provided");
			}

			const byCommand = this.readWorkerRunByCommand(commandId);
			const canonical = JSON.stringify({ runId, projectId, milestoneId, taskId, attemptId, logsPath });
			if (byCommand) {
				const prior = JSON.stringify({
					runId: String(byCommand.run_id),
					projectId: String(byCommand.project_id),
					milestoneId: (byCommand.milestone_id as string | null) ?? null,
					taskId: (byCommand.task_id as string | null) ?? null,
					attemptId: (byCommand.attempt_id as string | null) ?? null,
					logsPath: String(byCommand.logs_path),
				});
				if (prior === canonical) return this.toWorkerRunView(byCommand);
				throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
			}

			const current = this.getProject(projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${projectId}' not found`);
			}
			this.throwWhenWorkerLaneBlocked(projectId, taskId, "launch");

			const now = new Date().toISOString();
			this.connection
				.prepare(
					`INSERT INTO project_worker_runs
						(run_id, command_id, project_id, milestone_id, task_id, attempt_id,
						 accepted_revision, status, pid, owner, logs_path,
						 lease_ttl_ms, lease_expires_at, heartbeat_at, result_json, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
				)
				.run(
					runId,
					commandId,
					projectId,
					milestoneId,
					taskId,
					attemptId,
					current.acceptedPlanRevision,
					actor,
					logsPath,
					leaseTtlMs,
					new Date(Date.now() + leaseTtlMs).toISOString(),
					now,
					now,
				);
			const row = this.readWorkerRunRow(runId);
			if (!row) throw new Error(`Failed to retrieve inserted worker run '${runId}'`);
			return this.toWorkerRunView(row);
		});
	}

	/**
	 * Replay work for a lane: expired leases are reconciled first (never a
	 * blind re-execution), then a live or unreconciled predecessor refuses
	 * the replay. The replacement always carries a fresh durable run ID.
	 */
	replayWorkerRun(params: {
		commandId: string;
		actor: string;
		projectId: string;
		milestoneId?: string;
		taskId?: string;
		attemptId?: string;
		logsPath?: string;
		logsDir?: string;
		leaseTtlMs?: number;
	}): WorkerRunView {
		return this.transaction(() => {
			const commandId = this.requireWorkerString(params.commandId, "commandId");
			const actor = this.requireWorkerString(params.actor, "actor");
			const projectId = this.requireWorkerString(params.projectId, "projectId");
			const taskId = params.taskId?.trim() || null;
			const runId = randomUUID();
			const logsPath = this.resolveReplayLogsPath(projectId, taskId, runId, params.logsPath, params.logsDir);
			const byCommand = this.readWorkerRunByCommand(commandId);
			if (byCommand) {
				const prior = JSON.stringify({
					projectId: String(byCommand.project_id),
					taskId: (byCommand.task_id as string | null) ?? null,
					logsPath: String(byCommand.logs_path),
				});
				const candidate = JSON.stringify({ projectId, taskId, logsPath });
				if (prior === candidate) return this.toWorkerRunView(byCommand);
				throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
			}

			const current = this.getProject(projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${projectId}' not found`);
			}
			// Expired leases trigger reconciliation before any replay: the
			// expired predecessors are terminally reconciled (never blindly
			// re-executed alongside) inside the same transaction that opens
			// the replacement, so a concurrent replay sees the fenced lane.
			this.reconcileExpiredWorkerLeaseRows(projectId, taskId, new Date().toISOString(), false, "reconciled");
			this.throwWhenWorkerLaneBlocked(projectId, taskId, "replay");

			const now = new Date().toISOString();
			const leaseTtlMs = params.leaseTtlMs ?? 60_000;
			if (!Number.isInteger(leaseTtlMs) || leaseTtlMs <= 0) {
				throw new ValidationError("leaseTtlMs must be a positive integer in milliseconds if provided");
			}
			this.connection
				.prepare(
					`INSERT INTO project_worker_runs
						(run_id, command_id, project_id, milestone_id, task_id, attempt_id,
						 accepted_revision, status, pid, owner, logs_path,
						 lease_ttl_ms, lease_expires_at, heartbeat_at, result_json, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
				)
				.run(
					runId,
					commandId,
					projectId,
					params.milestoneId?.trim() || null,
					taskId,
					params.attemptId?.trim() || null,
					current.acceptedPlanRevision,
					actor,
					logsPath,
					leaseTtlMs,
					new Date(Date.now() + leaseTtlMs).toISOString(),
					now,
					now,
				);
			const row = this.readWorkerRunRow(runId);
			if (!row) throw new Error(`Failed to retrieve inserted worker run '${runId}'`);
			return this.toWorkerRunView(row);
		});
	}

	/**
	 * Look up a durable worker run by the launching command ID. Used for
	 * idempotent replay (same command returns the existing run instead of
	 * spawning a duplicate worker). Returns undefined when absent.
	 */
	getWorkerRunByCommand(commandId: string): WorkerRunView | undefined {
		if (typeof commandId !== "string" || !commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		const row = this.readWorkerRunByCommand(commandId.trim());
		return row ? this.toWorkerRunView(row) : undefined;
	}

	/**
	 * Read a durable worker run by ID. The ID is stable across process
	 * death; callers reattach with it after any restart.
	 */
	getWorkerRun(runId: string): WorkerRunView {
		if (typeof runId !== "string" || !runId.trim()) {
			throw new ValidationError("runId is required and must be a non-empty string");
		}
		const row = this.readWorkerRunRow(runId.trim());
		if (!row) {
			throw new ProjectNotFoundError(`Worker run '${runId.trim()}' not found`);
		}
		return this.toWorkerRunView(row);
	}

	/**
	 * Worker-originated heartbeat: renews the lease and adopts the current
	 * PID. Only live rows heartbeat; anything else fails closed.
	 */
	recordWorkerHeartbeat(params: { runId: string; pid?: number }): WorkerRunView {
		return this.transaction(() => {
			if (typeof params.runId !== "string" || !params.runId.trim()) {
				throw new ValidationError("runId is required and must be a non-empty string");
			}
			if (params.pid !== undefined && (!Number.isInteger(params.pid) || params.pid <= 0)) {
				throw new ValidationError("pid must be a positive integer if provided");
			}
			const row = this.readWorkerRunRow(params.runId.trim());
			if (!row) {
				throw new ProjectNotFoundError(`Worker run '${params.runId.trim()}' not found`);
			}
			if (row.status !== "running" && row.status !== "reattached") {
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is '${row.status}': only live runs heartbeat`,
				);
			}
			const now = new Date().toISOString();
			const ttl = typeof row.lease_ttl_ms === "number" ? row.lease_ttl_ms : 60_000;
			this.connection
				.prepare(
					"UPDATE project_worker_runs SET heartbeat_at = ?, lease_expires_at = ?, pid = COALESCE(?, pid), updated_at = ? WHERE run_id = ?",
				)
				.run(now, new Date(Date.now() + ttl).toISOString(), params.pid ?? null, now, params.runId.trim());
			const updated = this.readWorkerRunRow(params.runId.trim());
			if (!updated) throw new Error(`Worker run '${params.runId.trim()}' disappeared during heartbeat`);
			return this.toWorkerRunView(updated);
		});
	}

	/**
	 * Reattach by durable ID after any restart. A live PID adopts the run
	 * (`reattached`); a dead PID moves it to `needs-reconciliation` with
	 * logs and output retained. Reattach never cancels.
	 */
	reattachWorkerRun(params: { actor: string; runId: string; alive: boolean }): WorkerRunView {
		return this.transaction(() => {
			const actor = this.requireWorkerString(params.actor, "actor");
			if (typeof params.runId !== "string" || !params.runId.trim()) {
				throw new ValidationError("runId is required and must be a non-empty string");
			}
			if (typeof params.alive !== "boolean") {
				throw new ValidationError("alive is required and must be a boolean");
			}
			const row = this.readWorkerRunRow(params.runId.trim());
			if (!row) {
				throw new ProjectNotFoundError(`Worker run '${params.runId.trim()}' not found`);
			}
			if (row.status !== "running" && row.status !== "reattached") {
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is '${row.status}': only live runs reattach`,
				);
			}
			void actor;
			const now = new Date().toISOString();
			const next = params.alive ? "reattached" : "needs-reconciliation";
			this.connection
				.prepare("UPDATE project_worker_runs SET status = ?, heartbeat_at = ?, updated_at = ? WHERE run_id = ?")
				.run(next, now, now, params.runId.trim());
			const updated = this.readWorkerRunRow(params.runId.trim());
			if (!updated) throw new Error(`Worker run '${params.runId.trim()}' disappeared during reattach`);
			return this.toWorkerRunView(updated);
		});
	}

	/**
	 * Settle a worker run. Results pinned to a stale accepted revision are
	 * refused (the run moves to `needs-reconciliation`): late results can
	 * never complete newly changed criteria.
	 */
	completeWorkerRun(params: {
		actor: string;
		runId: string;
		status: "completed" | "failed";
		result?: unknown;
	}): WorkerRunView {
		return this.transaction(() => {
			const actor = this.requireWorkerString(params.actor, "actor");
			if (typeof params.runId !== "string" || !params.runId.trim()) {
				throw new ValidationError("runId is required and must be a non-empty string");
			}
			if (params.status !== "completed" && params.status !== "failed") {
				throw new ValidationError("status must be 'completed' or 'failed'");
			}
			const row = this.readWorkerRunRow(params.runId.trim());
			if (!row) {
				throw new ProjectNotFoundError(`Worker run '${params.runId.trim()}' not found`);
			}
			if (row.status !== "running" && row.status !== "reattached") {
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is '${row.status}': only live runs settle`,
				);
			}
			void actor;
			const projectId = String(row.project_id);
			const current = this.getProject(projectId);
			const acceptedRevision = current ? current.acceptedPlanRevision : Number(row.accepted_revision);
			if (current && acceptedRevision !== Number(row.accepted_revision)) {
				const now = new Date().toISOString();
				this.connection
					.prepare(
						"UPDATE project_worker_runs SET status = 'needs-reconciliation', updated_at = ? WHERE run_id = ?",
					)
					.run(now, params.runId.trim());
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is pinned to accepted revision ${row.accepted_revision} but the project is at ${acceptedRevision}: needs-reconciliation; late results cannot complete newly changed criteria`,
				);
			}
			let resultJson: string | null = null;
			if (params.result !== undefined) {
				const validated = validateWorkerResult(params.result);
				const taskId = (row.task_id as string | null) ?? null;
				if (taskId !== null && validated.subtaskId !== taskId) {
					throw new ValidationError(
						`Worker result subtask '${validated.subtaskId}' does not match run task '${taskId}'`,
					);
				}
				resultJson = JSON.stringify(validated);
			}
			const now = new Date().toISOString();
			this.connection
				.prepare("UPDATE project_worker_runs SET status = ?, result_json = ?, updated_at = ? WHERE run_id = ?")
				.run(params.status, resultJson, now, params.runId.trim());
			const updated = this.readWorkerRunRow(params.runId.trim());
			if (!updated) throw new Error(`Worker run '${params.runId.trim()}' disappeared during settle`);
			return this.toWorkerRunView(updated);
		});
	}

	/**
	 * Explicit cancellation. Only this path (or 09.3 run cancellation)
	 * records `cancelled`: process deaths never cancel a run.
	 */
	cancelWorkerRun(params: { actor: string; runId: string; reason?: string }): WorkerRunView {
		return this.transaction(() => {
			const actor = this.requireWorkerString(params.actor, "actor");
			if (typeof params.runId !== "string" || !params.runId.trim()) {
				throw new ValidationError("runId is required and must be a non-empty string");
			}
			const row = this.readWorkerRunRow(params.runId.trim());
			if (!row) {
				throw new ProjectNotFoundError(`Worker run '${params.runId.trim()}' not found`);
			}
			if (row.status !== "running" && row.status !== "reattached" && row.status !== "needs-reconciliation") {
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is '${row.status}': only live or unreconciled runs cancel`,
				);
			}
			void actor;
			const now = new Date().toISOString();
			this.connection
				.prepare("UPDATE project_worker_runs SET status = 'cancelled', updated_at = ? WHERE run_id = ?")
				.run(now, params.runId.trim());
			const updated = this.readWorkerRunRow(params.runId.trim());
			if (!updated) throw new Error(`Worker run '${params.runId.trim()}' disappeared during cancel`);
			return this.toWorkerRunView(updated);
		});
	}

	/**
	 * Reconcile an unreconciled run: its output and logs stay historical and
	 * the lane opens for replay. Only `needs-reconciliation` reconciles.
	 */
	reconcileWorkerRun(params: { actor: string; runId: string }): WorkerRunView {
		return this.transaction(() => {
			const actor = this.requireWorkerString(params.actor, "actor");
			if (typeof params.runId !== "string" || !params.runId.trim()) {
				throw new ValidationError("runId is required and must be a non-empty string");
			}
			const row = this.readWorkerRunRow(params.runId.trim());
			if (!row) {
				throw new ProjectNotFoundError(`Worker run '${params.runId.trim()}' not found`);
			}
			if (row.status !== "needs-reconciliation") {
				throw new ProjectStateError(
					`Worker run '${params.runId.trim()}' is '${row.status}': only needs-reconciliation runs reconcile`,
				);
			}
			void actor;
			const now = new Date().toISOString();
			this.connection
				.prepare("UPDATE project_worker_runs SET status = 'reconciled', updated_at = ? WHERE run_id = ?")
				.run(now, params.runId.trim());
			const updated = this.readWorkerRunRow(params.runId.trim());
			if (!updated) throw new Error(`Worker run '${params.runId.trim()}' disappeared during reconcile`);
			return this.toWorkerRunView(updated);
		});
	}

	/**
	 * Sweep expired heartbeat leases to `needs-reconciliation` without
	 * re-executing anything. Never touches live (unexpired) work.
	 */
	reconcileExpiredWorkerLeases(params: { actor: string; projectId: string; now?: string }): WorkerRunView[] {
		return this.transaction(() => {
			const actor = this.requireWorkerString(params.actor, "actor");
			const projectId = this.requireWorkerString(params.projectId, "projectId");
			void actor;
			const current = this.getProject(projectId);
			if (!current) {
				throw new ProjectNotFoundError(`Project '${projectId}' not found`);
			}
			const now = params.now?.trim() || new Date().toISOString();
			if (Number.isNaN(Date.parse(now))) {
				throw new ValidationError("now must be a valid timestamp if provided");
			}
			this.reconcileExpiredWorkerLeaseRows(projectId, null, now, true);
			return this.connection
				.prepare(
					"SELECT * FROM project_worker_runs WHERE project_id = ? AND status = 'needs-reconciliation' ORDER BY updated_at ASC",
				)
				.all(projectId)
				.filter(isRecord)
				.map((row) => this.toWorkerRunView(row));
		});
	}

	private reconcileExpiredWorkerLeaseRows(
		projectId: string,
		taskId: string | null,
		now: string,
		allTasks = false,
		target: "needs-reconciliation" | "reconciled" = "needs-reconciliation",
	): string[] {
		const rows = (
			allTasks
				? this.connection
						.prepare(
							`SELECT run_id FROM project_worker_runs
							 WHERE project_id = ? AND status IN ('running', 'reattached')
							 AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
						)
						.all(projectId, now)
				: this.connection
						.prepare(
							`SELECT run_id FROM project_worker_runs
							 WHERE project_id = ? AND task_id IS ? AND status IN ('running', 'reattached')
							 AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
						)
						.all(projectId, taskId, now)
		)
			.filter(isRecord)
			.map((row) => String(row.run_id));
		for (const runId of rows) {
			this.connection
				.prepare("UPDATE project_worker_runs SET status = ?, updated_at = ? WHERE run_id = ?")
				.run(target, now, runId);
		}
		return rows;
	}

	private throwWhenWorkerLaneBlocked(projectId: string, taskId: string | null, operation: string): void {
		const blockers = this.connection
			.prepare(
				`SELECT run_id, status FROM project_worker_runs
				 WHERE project_id = ? AND task_id IS ? AND status IN ('running', 'reattached', 'needs-reconciliation')`,
			)
			.all(projectId, taskId)
			.filter(isRecord);
		if (blockers.length === 0) return;
		const live = blockers.filter((row) => row.status === "running" || row.status === "reattached");
		if (live.length > 0) {
			throw new ProjectStateError(
				`Cannot ${operation} worker for project '${projectId}'${taskId ? ` task '${taskId}'` : ""}: live worker run '${String(live[0]?.run_id)}' holds the lane (fenced single worker); reconcile or cancel it first`,
			);
		}
		throw new ProjectStateError(
			`Cannot ${operation} worker for project '${projectId}'${taskId ? ` task '${taskId}'` : ""}: worker run '${String(blockers[0]?.run_id)}' needs-reconciliation; reconcile it before any replay`,
		);
	}

	private readWorkerRunRow(runId: string): Record<string, unknown> | undefined {
		const row = this.connection.prepare("SELECT * FROM project_worker_runs WHERE run_id = ?").get(runId);
		return isRecord(row) ? row : undefined;
	}

	private readWorkerRunByCommand(commandId: string): Record<string, unknown> | undefined {
		const row = this.connection.prepare("SELECT * FROM project_worker_runs WHERE command_id = ?").get(commandId);
		return isRecord(row) ? row : undefined;
	}

	private resolveReplayLogsPath(
		projectId: string,
		taskId: string | null,
		runId: string,
		logsPath: string | undefined,
		logsDir: string | undefined,
	): string {
		if (typeof logsPath === "string" && logsPath.trim()) return logsPath.trim();
		if (typeof logsDir === "string" && logsDir.trim()) return join(logsDir.trim(), `${runId}.log`);
		// Keep replay logs adjacent to the lane's previous run when the
		// caller passes neither path nor directory.
		const prior = this.connection
			.prepare(
				`SELECT logs_path FROM project_worker_runs
				 WHERE project_id = ? AND task_id IS ? ORDER BY created_at DESC LIMIT 1`,
			)
			.get(projectId, taskId);
		if (isRecord(prior) && typeof prior.logs_path === "string" && prior.logs_path.trim()) {
			return join(dirname(prior.logs_path.trim()), `${runId}.log`);
		}
		throw new ValidationError("logsPath or logsDir is required when the lane has no previous worker run");
	}

	private requireWorkerString(value: unknown, field: string): string {
		if (typeof value !== "string" || !value.trim()) {
			throw new ValidationError(`${field} is required and must be a non-empty string`);
		}
		return value.trim();
	}

	private toWorkerRunView(row: Record<string, unknown>): WorkerRunView {
		let result: unknown = null;
		if (typeof row.result_json === "string") {
			try {
				result = JSON.parse(row.result_json) as unknown;
			} catch {
				result = null;
			}
		}
		return {
			runId: String(row.run_id),
			commandId: String(row.command_id),
			projectId: String(row.project_id),
			milestoneId: typeof row.milestone_id === "string" ? row.milestone_id : null,
			taskId: typeof row.task_id === "string" ? row.task_id : null,
			attemptId: typeof row.attempt_id === "string" ? row.attempt_id : null,
			acceptedRevision: Number(row.accepted_revision),
			status: row.status as WorkerRunStatus,
			pid: typeof row.pid === "number" ? row.pid : null,
			owner: String(row.owner),
			logsPath: String(row.logs_path),
			leaseTtlMs: typeof row.lease_ttl_ms === "number" ? row.lease_ttl_ms : null,
			leaseExpiresAt: typeof row.lease_expires_at === "string" ? row.lease_expires_at : null,
			heartbeatAt: typeof row.heartbeat_at === "string" ? row.heartbeat_at : null,
			result,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	/**
	 * Authorize a run pending effect against the rehydrated durable approvals.
	 * The evaluation binds the operation, the effect digest, the run's
	 * accepted revision, and the calling actor; without a matching approval
	 * the effect stays pending and the call fails closed.
	 */
	approveRunOperation(params: {
		commandId: string;
		expectedRevision: number;
		actor: string;
		projectId: string;
		runId: string;
		operation: string;
	}): CommandExecutionResult<ProjectRunView> {
		return this.executeCommand({
			commandId: params.commandId,
			projectId: params.projectId,
			expectedRevision: params.expectedRevision,
			actor: params.actor,
			input: {
				projectId: params.projectId,
				expectedRevision: params.expectedRevision,
				runId: params.runId,
				operation: params.operation,
			},
			execute: (current) => {
				if (!current) {
					throw new ProjectNotFoundError(`Project '${params.projectId}' not found`);
				}
				const run = this.readRunRow(params.runId);
				if (!run || run.project_id !== params.projectId) {
					throw new ValidationError(`Run '${params.runId}' not found in project '${params.projectId}'`);
				}
				const effects = JSON.parse(String(run.pending_effects_json)) as RunPendingEffect[];
				const effect = effects.find((entry) => entry.operation === params.operation);
				if (!effect) {
					throw new ValidationError(
						`Run '${params.runId}' has no pending effect for operation '${params.operation}'`,
					);
				}
				if (effect.status === "approved") {
					return { events: [], getResult: (snapshot) => this.getRunView(snapshot.id, params.runId) };
				}
				const evaluation = evaluateProjectApproval(Object.values(current.approvals ?? {}), {
					operation: params.operation,
					operationDigest: effect.operationDigest,
					planRevision: Number(run.accepted_revision),
					actor: params.actor,
				});
				if (!evaluation.approved || !evaluation.approval) {
					throw new ProjectStateError(
						`Operation '${params.operation}' has no bound durable approval for run '${params.runId}': ${evaluation.reason}`,
					);
				}
				const now = new Date().toISOString();
				const updated = effects.map((entry) =>
					entry.operation === params.operation
						? { ...entry, status: "approved" as const, approvedBy: params.actor }
						: entry,
				);
				this.connection
					.prepare("UPDATE project_runs SET pending_effects_json = ?, updated_at = ? WHERE run_id = ?")
					.run(JSON.stringify(updated), now, params.runId);
				return {
					events: [
						{
							type: "RunEffectApproved",
							idempotencyKey: `run-effect-approved:${params.projectId}:${params.runId}:${params.operation}`,
							payload: {
								runId: params.runId,
								operation: params.operation,
								approvalId: evaluation.approval.id,
								actor: params.actor,
							},
						},
					],
					getResult: (snapshot) => this.getRunView(snapshot.id, params.runId),
				};
			},
		});
	}

	/**
	 * Read a durable run scoped to its owning project. Throws when the run is
	 * missing or belongs to another project; views are project-scoped and
	 * callers must pass the actor through the service layer.
	 */
	getRunView(projectId: string, runId: string): ProjectRunView {
		const run = this.readRunRow(runId);
		if (!run || run.project_id !== projectId) {
			throw new ProjectNotFoundError(`Run '${runId}' not found in project '${projectId}'`);
		}
		const attempts = this.listAttemptRows(runId).map((row) => this.toAttemptView(row));
		const pendingEffects = JSON.parse(String(run.pending_effects_json)) as RunPendingEffect[];
		const verificationRefs = JSON.parse(String(run.verification_refs_json)) as string[];
		const suspendedTasks = JSON.parse(String(run.suspended_json)) as RunSuspendedTask[];
		const startedEvents = this.connection
			.prepare(
				"SELECT payload_json FROM project_events WHERE project_id = ? AND type = 'RunStarted' ORDER BY sequence",
			)
			.all(projectId) as Array<Record<string, unknown>>;
		let storedReservationIds: string[] = [];
		for (const row of startedEvents) {
			if (typeof row.payload_json !== "string") continue;
			const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
			if (payload.runId === runId && Array.isArray(payload.reservationIds)) {
				storedReservationIds = payload.reservationIds as string[];
			}
		}
		return {
			id: String(run.run_id),
			projectId: String(run.project_id),
			milestoneId: String(run.milestone_id),
			state: run.state as ProjectRunState,
			acceptedRevision: Number(run.accepted_revision),
			candidateBase: typeof run.candidate_base === "string" ? run.candidate_base : null,
			leaseOwner: String(run.lease_owner),
			fencingToken: Number(run.fencing_token),
			attemptIds: attempts.map((attempt) => attempt.id),
			reservationIds: storedReservationIds,
			pendingEffects,
			verificationRefs,
			suspendedTasks,
			attempts,
			createdAt: String(run.created_at),
			updatedAt: String(run.updated_at),
		};
	}

	private readRunRow(runId: string): Record<string, unknown> | undefined {
		const row = this.connection.prepare("SELECT * FROM project_runs WHERE run_id = ?").get(runId);
		return isRecord(row) ? row : undefined;
	}

	private listAttemptRows(runId: string): Record<string, unknown>[] {
		return this.connection
			.prepare("SELECT * FROM project_run_attempts WHERE run_id = ? ORDER BY rowid ASC")
			.all(runId)
			.filter(isRecord);
	}

	private toAttemptView(row: Record<string, unknown>): RunAttemptView {
		return {
			id: String(row.attempt_id),
			taskId: String(row.task_id),
			attemptNumber: Number(row.attempt_number),
			retryCount: Number(row.retry_count),
			state: row.state as RunAttemptState,
			workspacePath: String(row.workspace_path),
			fencingToken: Number(row.fencing_token),
			grant: typeof row.grant_json === "string" ? (JSON.parse(row.grant_json) as unknown) : null,
			...(typeof row.reservation_id === "string" ? { reservationId: row.reservation_id } : {}),
			...(typeof row.outcome === "string" ? { outcome: row.outcome as RunAttemptView["outcome"] } : {}),
			...(typeof row.reason === "string" ? { reason: row.reason } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	private insertRunAttempt(input: {
		runId: string;
		taskId: string;
		attemptNumber: number;
		retryCount: number;
		state: RunAttemptState;
		workspacePath: string;
		fencingToken: number;
		now: string;
	}): string {
		const attemptId = randomUUID();
		const grant = this.taskStore.getGrant(input.taskId);
		this.connection
			.prepare(
				`INSERT INTO project_run_attempts
					(attempt_id, run_id, task_id, attempt_number, retry_count, state,
					 workspace_path, fencing_token, grant_json, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				attemptId,
				input.runId,
				input.taskId,
				input.attemptNumber,
				input.retryCount,
				input.state,
				input.workspacePath,
				input.fencingToken,
				grant
					? JSON.stringify({
							taskId: grant.taskId,
							capabilities: [...grant.capabilities],
							issuedBy: grant.issuedBy,
						})
					: null,
				input.now,
				input.now,
			);
		return attemptId;
	}

	private updateRunState(runId: string, state: ProjectRunState): void {
		this.connection
			.prepare("UPDATE project_runs SET state = ?, updated_at = ? WHERE run_id = ?")
			.run(state, new Date().toISOString(), runId);
	}

	/**
	 * Plan 09 (slice 09.5) revision-change handoff for one active run.
	 * Holds further dispatch (needs-reconciliation plus a fencing token
	 * rotation so pre-handoff lease holders cannot settle), cancels open
	 * attempts while completed output stays historical, and fences tied
	 * worker runs. Returns the cancelled attempt IDs for the audit event.
	 */
	private holdRunForRevisionHandoff(runId: string, now: string): string[] {
		const openAttemptIds = this.connection
			.prepare("SELECT attempt_id FROM project_run_attempts WHERE run_id = ? AND state IN ('queued', 'running')")
			.all(runId)
			.filter(isRecord)
			.map((row) => String(row.attempt_id));
		for (const attemptId of openAttemptIds) {
			this.connection
				.prepare("UPDATE project_run_attempts SET state = 'cancelled', updated_at = ? WHERE attempt_id = ?")
				.run(now, attemptId);
		}
		this.connection
			.prepare(
				"UPDATE project_runs SET state = 'needs-reconciliation', fencing_token = fencing_token + 1, updated_at = ? WHERE run_id = ?",
			)
			.run(now, runId);
		if (openAttemptIds.length > 0) {
			const placeholders = openAttemptIds.map(() => "?").join(", ");
			this.connection
				.prepare(
					`UPDATE project_worker_runs SET status = 'needs-reconciliation', updated_at = ?
					 WHERE attempt_id IN (${placeholders}) AND status IN ('running', 'reattached')`,
				)
				.run(now, ...openAttemptIds);
		}
		return openAttemptIds;
	}

	/**
	 * Advances run dispatch after an attempt settles: retries bounded
	 * failures, suspends only the transitive dependents of blockers (or
	 * exhausted failures) with a useful reason, dispatches newly-ready tasks,
	 * and closes the run when no dispatchable work remains. Milestone
	 * lifecycle is never touched: completion does not imply acceptance.
	 */
	private advanceRunAfterSettle(input: {
		current: ProjectSnapshot;
		runId: string;
		settledTaskId: string;
		outcome: "completed" | "failed" | "blocked";
		reason: string | null;
		now: string;
	}): void {
		const run = this.readRunRow(input.runId);
		if (!run) throw new ProjectNotFoundError(`Run '${input.runId}' not found`);
		const runId = String(run.run_id);
		const token = Number(run.fencing_token);
		const candidateBase = typeof run.candidate_base === "string" ? run.candidate_base : null;

		const nodes = Object.values(input.current.taskLinks)
			.filter((link) => link.milestoneId === String(run.milestone_id) && link.disposition === "active")
			.map((link) => ({ taskId: link.taskId, declaredDependencies: link.declaredDependencies ?? [] }));

		const attempts = this.listAttemptRows(runId);
		const attemptsForTask = attempts.filter((row) => String(row.task_id) === input.settledTaskId);
		const suspended = JSON.parse(String(run.suspended_json)) as RunSuspendedTask[];

		if (input.outcome === "failed" && attemptsForTask.length < MAX_RUN_ATTEMPTS_PER_TASK) {
			const nextNumber = Math.max(...attemptsForTask.map((row) => Number(row.attempt_number))) + 1;
			this.insertRunAttempt({
				runId,
				taskId: input.settledTaskId,
				attemptNumber: nextNumber,
				retryCount: nextNumber - 1,
				state: "running",
				workspacePath: attemptWorkspacePath(candidateBase, runId, input.settledTaskId, nextNumber),
				fencingToken: token,
				now: input.now,
			});
			this.touchRun(runId, input.now);
			return;
		}

		if (input.outcome === "failed" || input.outcome === "blocked") {
			const blockReason =
				input.outcome === "blocked"
					? `suspended: blocked by '${input.settledTaskId}'${input.reason ? `: ${input.reason}` : ""}`
					: `suspended: '${input.settledTaskId}' failed after ${attemptsForTask.length} attempts${input.reason ? `: ${input.reason}` : ""}`;
			const settled = new Set(
				attempts
					.filter((row) => ["completed", "failed", "blocked"].includes(String(row.state)))
					.map((row) => String(row.task_id)),
			);
			const knownSuspended = new Set(suspended.map((entry) => entry.taskId));
			for (const dependent of computeTransitiveDependents(nodes, input.settledTaskId)) {
				if (settled.has(dependent) || knownSuspended.has(dependent)) continue;
				suspended.push({ taskId: dependent, reason: blockReason });
				knownSuspended.add(dependent);
			}
			this.connection
				.prepare("UPDATE project_runs SET suspended_json = ?, updated_at = ? WHERE run_id = ?")
				.run(JSON.stringify(suspended), input.now, runId);
		}

		const refreshed = this.listAttemptRows(runId);
		const completed = new Set(
			refreshed.filter((row) => String(row.state) === "completed").map((row) => String(row.task_id)),
		);
		const settled = new Set(
			refreshed
				.filter((row) => ["completed", "failed", "blocked"].includes(String(row.state)))
				.map((row) => String(row.task_id)),
		);
		const suspendedIds = new Set(
			(JSON.parse(String(this.readRunRow(runId)?.suspended_json ?? "[]")) as RunSuspendedTask[]).map(
				(entry) => entry.taskId,
			),
		);
		const ready = computeReadyTasks(nodes, completed, settled, suspendedIds);
		// Serial dispatch: at most one successor per settle. The settled
		// attempt is terminal, so no in-flight work can be re-dispatched.
		const nextTask = ready[0];
		if (nextTask !== undefined) {
			const existing = refreshed.filter((row) => String(row.task_id) === nextTask);
			const nextNumber =
				existing.length === 0 ? 1 : Math.max(...existing.map((row) => Number(row.attempt_number))) + 1;
			this.insertRunAttempt({
				runId,
				taskId: nextTask,
				attemptNumber: nextNumber,
				retryCount: 0,
				state: "running",
				workspacePath: attemptWorkspacePath(candidateBase, runId, nextTask, nextNumber),
				fencingToken: token,
				now: input.now,
			});
		}

		if (nextTask === undefined) {
			const allTaskIds = nodes.map((node) => node.taskId);
			const fullyCompleted = allTaskIds.length > 0 && allTaskIds.every((taskId) => completed.has(taskId));
			if (fullyCompleted) {
				const refs = JSON.parse(String(this.readRunRow(runId)?.verification_refs_json ?? "[]")) as string[];
				this.updateRunState(runId, refs.length > 0 ? "verifying" : "completed");
			} else {
				this.updateRunState(runId, "failed");
			}
		} else {
			this.touchRun(runId, input.now);
		}
	}

	private touchRun(runId: string, now: string): void {
		this.connection.prepare("UPDATE project_runs SET updated_at = ? WHERE run_id = ?").run(now, runId);
	}

	getNextVerificationAttempt(projectId: string, milestoneId: string, criterionId: string): number {
		const row = this.connection
			.prepare(
				"SELECT MAX(attempt) as max_attempt FROM project_verification_runs WHERE project_id = ? AND milestone_id = ? AND criterion_id = ?",
			)
			.get(projectId, milestoneId, criterionId);
		if (isRecord(row) && typeof row.max_attempt === "number") {
			return row.max_attempt + 1;
		}
		return 1;
	}

	recordVerificationRun(run: VerificationRun): void {
		const supervisedVal = run.supervised === true ? 1 : run.supervised === false ? 0 : null;
		const requestId = run.request.requestId ?? null;
		const captureManifestHash = run.captureManifestHash ?? null;
		this.connection
			.prepare(`
				INSERT INTO project_verification_runs (
					run_id, request_id, project_id, milestone_id, task_id, criterion_id, criterion_version,
					accepted_plan_revision, attempt, status, exit_code, signal,
					stdout_artifact_hash, stderr_artifact_hash,
					candidate_digest_before, candidate_digest_after,
					started_at, completed_at, producer_identity, supervised, capture_manifest_hash, raw_request_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				run.runId,
				requestId,
				run.request.projectId,
				run.request.milestoneId,
				run.request.taskId ?? null,
				run.request.criterionId,
				run.request.criterionVersion,
				run.request.acceptedPlanRevision,
				run.request.attempt,
				run.status,
				run.exitCode ?? null,
				run.signal ?? null,
				run.stdoutArtifactHash ?? null,
				run.stderrArtifactHash ?? null,
				run.candidateDigestBefore,
				run.candidateDigestAfter,
				run.startedAt,
				run.completedAt,
				run.producerIdentity,
				supervisedVal,
				captureManifestHash,
				JSON.stringify(run.request),
			);
	}

	getVerificationRuns(projectId: string, milestoneId?: string): VerificationRun[] {
		let sql = "SELECT * FROM project_verification_runs WHERE project_id = ?";
		const params: unknown[] = [projectId];
		if (milestoneId !== undefined) {
			sql += " AND milestone_id = ?";
			params.push(milestoneId);
		}
		sql += " ORDER BY started_at ASC, attempt ASC";

		const rows = this.connection.prepare(sql).all(...params);
		return rows.map((row) => this.toVerificationRun(row));
	}

	private toVerificationRun(row: unknown): VerificationRun {
		if (!isRecord(row)) throw new Error("Invalid verification run row");
		const rawRequest = JSON.parse(String(row.raw_request_json)) as VerificationRequest;
		if (row.request_id && typeof row.request_id === "string" && !rawRequest.requestId) {
			rawRequest.requestId = row.request_id;
		}
		return {
			runId: String(row.run_id),
			request: rawRequest,
			status: row.status as VerificationRunStatus,
			exitCode: typeof row.exit_code === "number" ? row.exit_code : null,
			signal: typeof row.signal === "string" ? row.signal : null,
			stdoutArtifactHash: typeof row.stdout_artifact_hash === "string" ? row.stdout_artifact_hash : null,
			stderrArtifactHash: typeof row.stderr_artifact_hash === "string" ? row.stderr_artifact_hash : null,
			candidateDigestBefore: String(row.candidate_digest_before),
			candidateDigestAfter: String(row.candidate_digest_after),
			startedAt: String(row.started_at),
			completedAt: String(row.completed_at),
			producerIdentity: String(row.producer_identity),
			supervised: row.supervised === 1 ? true : row.supervised === 0 ? false : undefined,
			captureManifestHash: typeof row.capture_manifest_hash === "string" ? row.capture_manifest_hash : null,
		};
	}

	/**
	 * Plan 11 (slice 11.1) local delivery ledger.
	 *
	 * Preparation (exported bundle + manifest) and acceptance (owner review
	 * decision) are separate record fields keyed by the deterministic content
	 * receipt. The preparation JSON is immutable once written; acceptance
	 * lands in its own column.
	 */
	insertDeliveryPreparation(row: {
		receipt: string;
		commandId: string;
		projectId: string;
		milestoneId: string;
		actor: string;
		preparationJson: string;
		createdAt: string;
	}): void {
		this.connection
			.prepare(
				`INSERT INTO project_deliveries (
					receipt, command_id, project_id, milestone_id, actor,
					preparation_json, acceptance_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
			)
			.run(
				row.receipt,
				row.commandId,
				row.projectId,
				row.milestoneId,
				row.actor,
				row.preparationJson,
				row.createdAt,
				row.createdAt,
			);
	}

	getDeliveryRow(receipt: string):
		| {
				receipt: string;
				commandId: string;
				projectId: string;
				milestoneId: string;
				actor: string;
				preparationJson: string;
				acceptanceJson: string | null;
				createdAt: string;
				updatedAt: string;
		  }
		| undefined {
		const row = this.connection.prepare("SELECT * FROM project_deliveries WHERE receipt = ?").get(receipt);
		if (!isRecord(row)) return undefined;
		return {
			receipt: String(row.receipt),
			commandId: String(row.command_id),
			projectId: String(row.project_id),
			milestoneId: String(row.milestone_id),
			actor: String(row.actor),
			preparationJson: String(row.preparation_json),
			acceptanceJson: typeof row.acceptance_json === "string" ? row.acceptance_json : null,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	updateDeliveryAcceptance(receipt: string, acceptanceJson: string, updatedAt: string): void {
		const result = this.connection
			.prepare("UPDATE project_deliveries SET acceptance_json = ?, updated_at = ? WHERE receipt = ?")
			.run(acceptanceJson, updatedAt, receipt);
		if (result.changes === 0) {
			throw new ValidationError(`No delivery preparation found for receipt '${receipt}'`);
		}
	}

	/**
	 * Plan 11 (slice 11.2) durable remote-delivery outbox.
	 *
	 * Entries are persisted BEFORE any remote work starts. The entry JSON is
	 * the durable outbox record; the status column mirrors it for queries.
	 */
	insertOutboxEntry(row: {
		outboxId: string;
		commandId: string;
		projectId: string;
		receipt: string;
		actor: string;
		status: string;
		entryJson: string;
		createdAt: string;
	}): void {
		this.connection
			.prepare(
				`INSERT INTO project_delivery_outbox (
					outbox_id, command_id, project_id, receipt, actor,
					status, entry_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.outboxId,
				row.commandId,
				row.projectId,
				row.receipt,
				row.actor,
				row.status,
				row.entryJson,
				row.createdAt,
				row.createdAt,
			);
	}

	getOutboxEntry(outboxId: string):
		| {
				outboxId: string;
				commandId: string;
				projectId: string;
				receipt: string;
				actor: string;
				status: string;
				entryJson: string;
				createdAt: string;
				updatedAt: string;
		  }
		| undefined {
		const row = this.connection.prepare("SELECT * FROM project_delivery_outbox WHERE outbox_id = ?").get(outboxId);
		if (!isRecord(row)) return undefined;
		return {
			outboxId: String(row.outbox_id),
			commandId: String(row.command_id),
			projectId: String(row.project_id),
			receipt: String(row.receipt),
			actor: String(row.actor),
			status: String(row.status),
			entryJson: String(row.entry_json),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	listOutboxEntriesByReceipt(receipt: string): Array<{
		outboxId: string;
		status: string;
		entryJson: string;
		updatedAt: string;
	}> {
		return this.connection
			.prepare("SELECT * FROM project_delivery_outbox WHERE receipt = ? ORDER BY created_at ASC")
			.all(receipt)
			.filter(isRecord)
			.map((row) => ({
				outboxId: String(row.outbox_id),
				status: String(row.status),
				entryJson: String(row.entry_json),
				updatedAt: String(row.updated_at),
			}));
	}

	updateOutboxEntry(outboxId: string, entryJson: string, status: string, updatedAt: string): void {
		const result = this.connection
			.prepare("UPDATE project_delivery_outbox SET entry_json = ?, status = ?, updated_at = ? WHERE outbox_id = ?")
			.run(entryJson, status, updatedAt, outboxId);
		if (result.changes === 0) {
			throw new ValidationError(`No delivery outbox entry found for '${outboxId}'`);
		}
	}

	/**
	 * Plan 11 (slice 11.4) observation ledger.
	 *
	 * Observation rows are immutable once written: correction appends a new
	 * row and sets only the prior row's `superseded_by` ledger pointer
	 * (mirroring the delivery preparation/acceptance split). The JSON column
	 * is never rewritten.
	 */
	insertObservation(row: {
		observationId: string;
		commandId: string;
		projectId: string;
		actor: string;
		observationJson: string;
		createdAt: string;
	}): void {
		this.connection
			.prepare(
				`INSERT INTO project_observations (
					observation_id, command_id, project_id, actor,
					observation_json, superseded_by, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
			)
			.run(
				row.observationId,
				row.commandId,
				row.projectId,
				row.actor,
				row.observationJson,
				row.createdAt,
				row.createdAt,
			);
	}

	getObservationRow(observationId: string):
		| {
				observationId: string;
				commandId: string;
				projectId: string;
				actor: string;
				observationJson: string;
				supersededBy: string | null;
				createdAt: string;
				updatedAt: string;
		  }
		| undefined {
		const row = this.connection
			.prepare("SELECT * FROM project_observations WHERE observation_id = ?")
			.get(observationId);
		if (!isRecord(row)) return undefined;
		return {
			observationId: String(row.observation_id),
			commandId: String(row.command_id),
			projectId: String(row.project_id),
			actor: String(row.actor),
			observationJson: String(row.observation_json),
			supersededBy: typeof row.superseded_by === "string" ? row.superseded_by : null,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	listObservationRowsByProject(projectId: string): Array<{
		observationId: string;
		commandId: string;
		projectId: string;
		actor: string;
		observationJson: string;
		supersededBy: string | null;
		createdAt: string;
		updatedAt: string;
	}> {
		return this.connection
			.prepare("SELECT * FROM project_observations WHERE project_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(projectId)
			.filter(isRecord)
			.map((row) => ({
				observationId: String(row.observation_id),
				commandId: String(row.command_id),
				projectId: String(row.project_id),
				actor: String(row.actor),
				observationJson: String(row.observation_json),
				supersededBy: typeof row.superseded_by === "string" ? row.superseded_by : null,
				createdAt: String(row.created_at),
				updatedAt: String(row.updated_at),
			}));
	}

	/** Sets the superseded-by ledger pointer on a prior observation row. The JSON is never rewritten. */
	markObservationSuperseded(observationId: string, supersededBy: string, updatedAt: string): void {
		const result = this.connection
			.prepare("UPDATE project_observations SET superseded_by = ?, updated_at = ? WHERE observation_id = ?")
			.run(supersededBy, updatedAt, observationId);
		if (result.changes === 0) {
			throw new ValidationError(`No observation found for '${observationId}'`);
		}
	}

	private toEvent(row: unknown): ProjectEvent {
		if (!isRecord(row)) throw new Error("Invalid project event row");
		const sequence = row.sequence;
		const projectId = row.project_id;
		const type = row.type;
		const idempotencyKey = row.idempotency_key;
		const payload = row.payload_json;
		const occurredAt = row.occurred_at;

		if (
			typeof sequence !== "number" ||
			typeof projectId !== "string" ||
			typeof type !== "string" ||
			typeof idempotencyKey !== "string" ||
			typeof payload !== "string" ||
			typeof occurredAt !== "string"
		) {
			throw new Error("Invalid project event row fields");
		}

		return {
			sequence,
			projectId,
			type: type as ProjectEventType,
			idempotencyKey,
			payload: JSON.parse(payload) as Record<string, unknown>,
			occurredAt,
		};
	}
}
