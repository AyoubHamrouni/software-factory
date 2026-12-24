import { randomUUID } from "node:crypto";
import type { TaskStore } from "../task-store.ts";
import { DeliveryReconciler } from "./delivery.ts";
import { IntakeManager } from "./intake.ts";
import { AutomationScheduler } from "./scheduler.ts";
import { SupersessionManager } from "./supersession.ts";
import type { AutomationAuditEvent, AutomationExecutionResult, AutomationOccurrence, AutomationSpec } from "./types.ts";

export interface AutomationServiceOptions {
	intakeManager?: IntakeManager;
	scheduler?: AutomationScheduler;
	supersessionManager?: SupersessionManager;
	deliveryReconciler?: DeliveryReconciler;
	taskStore?: TaskStore;
	defaultSecret?: string;
	requireSignature?: boolean;
}

export class AutomationService {
	readonly intake: IntakeManager;
	readonly scheduler: AutomationScheduler;
	readonly supersession: SupersessionManager;
	readonly delivery: DeliveryReconciler;
	readonly taskStore?: TaskStore;
	private readonly auditTrail: AutomationAuditEvent[] = [];

	constructor(options: AutomationServiceOptions = {}) {
		this.taskStore = options.taskStore;
		this.intake =
			options.intakeManager ??
			new IntakeManager({
				defaultSecret: options.defaultSecret,
				requireSignature: options.requireSignature ?? true,
			});
		this.scheduler = options.scheduler ?? new AutomationScheduler({ taskStore: options.taskStore });
		this.supersession = options.supersessionManager ?? new SupersessionManager();
		this.delivery = options.deliveryReconciler ?? new DeliveryReconciler();
	}

	/**
	 * Records an event into the immutable audit trail.
	 */
	recordAudit(event: Omit<AutomationAuditEvent, "id" | "timestamp">): AutomationAuditEvent {
		const auditRecord: AutomationAuditEvent = {
			id: `audit-${randomUUID()}`,
			timestamp: new Date().toISOString(),
			...event,
		};
		this.auditTrail.push(auditRecord);
		return auditRecord;
	}

	/**
	 * Main entry point for inbound webhook deliveries.
	 * Authenticates, normalizes, deduplicates, checks supersession, matches accepted specs, and materializes tasks.
	 */
	async handleWebhook(options: {
		rawPayload: string | Buffer;
		headers: Record<string, string | string[] | undefined>;
		secret?: string;
		source?: string;
	}): Promise<AutomationExecutionResult[]> {
		// 1. Ingest and authenticate webhook
		const event = this.intake.processWebhook(options.rawPayload, options.headers, {
			secret: options.secret,
			source: options.source,
		});

		this.recordAudit({
			entityType: "intake",
			entityId: event.deliveryId,
			action: `webhook_${event.state}`,
			details: {
				source: event.source,
				eventType: event.eventType,
				repository: event.repository,
				payloadDigest: event.payloadDigest,
				state: event.state,
				rejectionReason: event.rejectionReason,
			},
		});

		if (event.state === "rejected") {
			return [
				{
					occurrenceId: "",
					automationId: "",
					status: "rejected",
					reason: event.rejectionReason,
				},
			];
		}

		if (event.state === "deduplicated") {
			return [
				{
					occurrenceId: "",
					automationId: "",
					status: "skipped",
					reason: `Duplicate delivery ID '${event.deliveryId}' ignored`,
				},
			];
		}

		// 2. Check supersession on branch/PR if commit SHA is present
		if (event.commitSha) {
			const superseded = this.supersession.checkAndSupersede({
				repository: event.repository,
				branch: event.ref,
				prNumber: event.pullRequestNumber,
				newCommitSha: event.commitSha,
				taskStore: this.taskStore,
			});

			for (const item of superseded) {
				this.recordAudit({
					entityType: "supersession",
					entityId: item.supersededTaskId,
					action: "task_superseded",
					details: {
						oldCommit: item.oldCommit,
						newCommit: item.newCommit,
						reason: item.reason,
					},
				});
			}
		}

		// 3. Match against accepted active automation specifications
		const matchedSpecs = this.scheduler.matchEvent(event);
		if (matchedSpecs.length === 0) {
			event.state = "ignored";
			return [
				{
					occurrenceId: "",
					automationId: "",
					status: "skipped",
					reason: "No matching enabled automation specification",
				},
			];
		}

		event.state = "matched";
		const results: AutomationExecutionResult[] = [];

		// 4. Materialize tasks for each matched specification
		for (const spec of matchedSpecs) {
			const occurrence = this.scheduler.createOccurrence(spec, {
				triggerType: "webhook",
				sourceDeliveryId: event.deliveryId,
				context: {
					externalEventId: event.externalEventId,
					ref: event.ref,
					commitSha: event.commitSha,
				},
			});

			this.scheduler.claimOccurrence(occurrence.id);

			const {
				occurrence: finalizedOcc,
				task,
				skipped,
				reason,
			} = await this.scheduler.materializeOccurrence(occurrence.id, event);

			if (task) {
				this.supersession.registerInFlight({
					taskId: task.id,
					repository: event.repository,
					branch: event.ref,
					prNumber: event.pullRequestNumber,
					commitSha: event.commitSha,
					fenced: false,
				});
			}

			this.recordAudit({
				entityType: "occurrence",
				entityId: finalizedOcc.id,
				action: `occurrence_${finalizedOcc.state}`,
				details: {
					automationId: spec.id,
					state: finalizedOcc.state,
					taskId: task?.id,
					skipped,
					reason,
				},
			});

			results.push({
				occurrenceId: finalizedOcc.id,
				automationId: spec.id,
				status: skipped ? "skipped" : finalizedOcc.state === "materialized" ? "materialized" : "dead-lettered",
				...(task ? { taskId: task.id } : {}),
				...(reason ? { reason } : {}),
			});
		}

		return results;
	}

	/**
	 * Evaluates and triggers due schedule occurrences.
	 */
	async triggerScheduleEvaluation(now?: Date): Promise<AutomationExecutionResult[]> {
		const dueOccurrences = this.scheduler.evaluateSchedules(now);
		const results: AutomationExecutionResult[] = [];

		for (const occurrence of dueOccurrences) {
			this.scheduler.claimOccurrence(occurrence.id);
			const {
				occurrence: finalizedOcc,
				task,
				skipped,
				reason,
			} = await this.scheduler.materializeOccurrence(occurrence.id);

			this.recordAudit({
				entityType: "occurrence",
				entityId: finalizedOcc.id,
				action: `schedule_occurrence_${finalizedOcc.state}`,
				details: {
					automationId: occurrence.automationId,
					taskId: task?.id,
					skipped,
					reason,
				},
			});

			results.push({
				occurrenceId: finalizedOcc.id,
				automationId: occurrence.automationId,
				status: skipped ? "skipped" : finalizedOcc.state === "materialized" ? "materialized" : "dead-lettered",
				...(task ? { taskId: task.id } : {}),
				...(reason ? { reason } : {}),
			});
		}

		return results;
	}

	// Administrative operations
	registerSpec(spec: AutomationSpec): void {
		this.scheduler.registerSpec(spec);
		this.recordAudit({
			entityType: "spec",
			entityId: spec.id,
			action: "spec_registered",
			details: { revision: spec.revision, status: spec.status },
		});
	}

	getSpec(id: string): AutomationSpec | undefined {
		return this.scheduler.getSpec(id);
	}

	listSpecs(): AutomationSpec[] {
		return this.scheduler.listSpecs();
	}

	pauseAutomation(id: string): AutomationSpec {
		const updated = this.scheduler.updateSpec(id, { status: "paused" });
		this.recordAudit({
			entityType: "spec",
			entityId: id,
			action: "spec_paused",
		});
		return updated;
	}

	resumeAutomation(id: string): AutomationSpec {
		const updated = this.scheduler.updateSpec(id, { status: "enabled" });
		this.recordAudit({
			entityType: "spec",
			entityId: id,
			action: "spec_resumed",
		});
		return updated;
	}

	disableAutomation(id: string): AutomationSpec {
		const updated = this.scheduler.updateSpec(id, { status: "disabled" });
		this.recordAudit({
			entityType: "spec",
			entityId: id,
			action: "spec_disabled",
		});
		return updated;
	}

	listQueue(): AutomationOccurrence[] {
		return this.scheduler.listQueue();
	}

	listDeadLettered(): AutomationOccurrence[] {
		return this.scheduler.listDeadLettered();
	}

	getAuditTrail(): AutomationAuditEvent[] {
		return [...this.auditTrail];
	}
}
