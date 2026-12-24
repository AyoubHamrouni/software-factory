import { randomUUID } from "node:crypto";
import type { CapabilityGrant } from "../capability-policy.ts";
import type { EngineeringTaskSnapshot, TaskStore } from "../task-store.ts";
import type {
	AutomationOccurrence,
	AutomationSpec,
	AutomationTriggerType,
	NormalizedIntakeEvent,
	OccurrenceState,
	ScheduleTrigger,
	WebhookTriggerFilter,
} from "./types.ts";

export interface AutomationSchedulerOptions {
	taskStore?: TaskStore;
}

export class AutomationScheduler {
	private readonly specs = new Map<string, AutomationSpec>();
	private readonly occurrences = new Map<string, AutomationOccurrence>();
	private readonly lastScheduledTime = new Map<string, number>();
	private readonly taskStore?: TaskStore;

	constructor(options: AutomationSchedulerOptions = {}) {
		this.taskStore = options.taskStore;
	}

	/**
	 * Registers an owner-accepted automation specification.
	 */
	registerSpec(spec: AutomationSpec): void {
		if (!spec.id || typeof spec.id !== "string") {
			throw new Error("Automation specification requires a non-empty id");
		}
		if (!spec.targetRepository || typeof spec.targetRepository !== "string") {
			throw new Error("Automation specification requires a non-empty targetRepository");
		}
		if (!spec.taskTemplate || !spec.taskTemplate.objectiveTemplate) {
			throw new Error("Automation specification requires a taskTemplate with an objectiveTemplate");
		}
		if (!["enabled", "paused", "disabled"].includes(spec.status)) {
			throw new Error(`Invalid automation status: ${spec.status}`);
		}
		if (typeof spec.revision !== "number" || spec.revision < 1) {
			throw new Error("Automation revision must be a positive integer");
		}

		this.specs.set(spec.id, { ...spec });
	}

	updateSpec(id: string, updates: Partial<AutomationSpec>): AutomationSpec {
		const existing = this.specs.get(id);
		if (!existing) {
			throw new Error(`Automation specification '${id}' not found`);
		}
		const updated: AutomationSpec = {
			...existing,
			...updates,
			id: existing.id,
			revision: updates.revision !== undefined ? updates.revision : existing.revision + 1,
			updatedAt: new Date().toISOString(),
		};
		this.specs.set(id, updated);
		return updated;
	}

	getSpec(id: string): AutomationSpec | undefined {
		return this.specs.get(id);
	}

	listSpecs(): AutomationSpec[] {
		return Array.from(this.specs.values());
	}

	/**
	 * Matches an incoming normalized event against trigger filters of accepted enabled automations.
	 */
	matchEvent(event: NormalizedIntakeEvent): AutomationSpec[] {
		const matched: AutomationSpec[] = [];

		for (const spec of this.specs.values()) {
			if (spec.status !== "enabled") {
				continue;
			}
			if (spec.trigger.type !== "webhook") {
				continue;
			}

			const filter = spec.trigger as WebhookTriggerFilter;

			// 1. Source match
			if (filter.source && filter.source !== event.source && filter.source !== "*") {
				continue;
			}

			// 2. Repository match
			if (spec.targetRepository && spec.targetRepository !== event.repository && spec.targetRepository !== "*") {
				continue;
			}

			// 3. Event type / action match
			if (filter.eventTypes && filter.eventTypes.length > 0) {
				const fullEventType = event.action ? `${event.eventType}.${event.action}` : event.eventType;
				const matchedType = filter.eventTypes.some(
					(pattern) => pattern === event.eventType || pattern === fullEventType || pattern === "*",
				);
				if (!matchedType) {
					continue;
				}
			}

			// 4. Action filter
			if (filter.actionFilter && filter.actionFilter.length > 0) {
				if (!event.action || !filter.actionFilter.includes(event.action)) {
					continue;
				}
			}

			// 5. Branch filter
			if (filter.branchFilter && filter.branchFilter.length > 0 && event.ref) {
				const branch = event.ref.replace(/^refs\/heads\//, "");
				const matchedBranch = filter.branchFilter.some((pat) => {
					if (pat === "*" || pat === branch) return true;
					if (pat.includes("*")) {
						const regexPattern = `^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`;
						return new RegExp(regexPattern).test(branch);
					}
					return false;
				});
				if (!matchedBranch) {
					continue;
				}
			}

			matched.push(spec);
		}

		return matched;
	}

	/**
	 * Evaluates scheduled automations and creates due occurrences.
	 */
	evaluateSchedules(now: Date = new Date()): AutomationOccurrence[] {
		const dueOccurrences: AutomationOccurrence[] = [];
		const currentTimestamp = now.getTime();

		for (const spec of this.specs.values()) {
			if (spec.status !== "enabled" || spec.trigger.type !== "schedule") {
				continue;
			}

			const trigger = spec.trigger as ScheduleTrigger;

			// Check enabledWindow
			if (trigger.enabledWindow) {
				if (trigger.enabledWindow.start && new Date(trigger.enabledWindow.start).getTime() > currentTimestamp) {
					continue;
				}
				if (trigger.enabledWindow.end && new Date(trigger.enabledWindow.end).getTime() < currentTimestamp) {
					continue;
				}
			}

			let isDue = false;
			const lastScheduled = this.lastScheduledTime.get(spec.id);

			if (trigger.intervalMs && trigger.intervalMs > 0) {
				if (lastScheduled === undefined || currentTimestamp - lastScheduled >= trigger.intervalMs) {
					isDue = true;
				}
			} else if (trigger.cron) {
				isDue = this.matchesCron(trigger.cron, now);
			}

			if (isDue) {
				this.lastScheduledTime.set(spec.id, currentTimestamp);
				const occurrence = this.createOccurrence(spec, {
					triggerType: "schedule",
					scheduledInstant: now.toISOString(),
				});
				dueOccurrences.push(occurrence);
			}
		}

		return dueOccurrences;
	}

	/**
	 * Basic 5-field cron matching helper (minute, hour, dom, month, dow).
	 */
	private matchesCron(cronExpression: string, date: Date): boolean {
		const parts = cronExpression.trim().split(/\s+/);
		if (parts.length !== 5) {
			return false;
		}

		const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts;
		const min = date.getMinutes();
		const hour = date.getHours();
		const dom = date.getDate();
		const month = date.getMonth() + 1; // 1-12
		const dow = date.getDay(); // 0-6

		const matchField = (expr: string, value: number): boolean => {
			if (expr === "*") return true;
			if (expr.startsWith("*/")) {
				const step = Number.parseInt(expr.slice(2), 10);
				return !Number.isNaN(step) && step > 0 && value % step === 0;
			}
			const values = expr.split(",").map((v) => Number.parseInt(v.trim(), 10));
			return values.includes(value);
		};

		return (
			matchField(minExpr, min) &&
			matchField(hourExpr, hour) &&
			matchField(domExpr, dom) &&
			matchField(monthExpr, month) &&
			matchField(dowExpr, dow)
		);
	}

	/**
	 * Creates an occurrence for an automation specification.
	 */
	createOccurrence(
		spec: AutomationSpec,
		options: {
			triggerType: AutomationTriggerType;
			sourceDeliveryId?: string;
			scheduledInstant?: string;
			context?: Record<string, unknown>;
		},
	): AutomationOccurrence {
		const key = options.sourceDeliveryId ?? options.scheduledInstant ?? randomUUID();
		const occurrenceId = `occ-${spec.id}-r${spec.revision}-${key}`;

		const existing = this.occurrences.get(occurrenceId);
		if (existing) {
			return existing;
		}

		const now = new Date().toISOString();
		const occurrence: AutomationOccurrence = {
			id: occurrenceId,
			automationId: spec.id,
			automationRevision: spec.revision,
			triggerType: options.triggerType,
			...(options.sourceDeliveryId ? { sourceDeliveryId: options.sourceDeliveryId } : {}),
			...(options.scheduledInstant ? { scheduledInstant: options.scheduledInstant } : {}),
			state: "due",
			attemptCount: 0,
			maxAttempts: spec.retryPolicy?.maxAttempts ?? 3,
			...(options.context ? { context: options.context } : {}),
			createdAt: now,
			updatedAt: now,
		};

		this.occurrences.set(occurrenceId, occurrence);
		return occurrence;
	}

	/**
	 * Claims a due occurrence for execution.
	 */
	claimOccurrence(occurrenceId: string): AutomationOccurrence {
		const occurrence = this.occurrences.get(occurrenceId);
		if (!occurrence) {
			throw new Error(`Occurrence '${occurrenceId}' not found`);
		}
		if (occurrence.state !== "due" && occurrence.state !== "planned") {
			throw new Error(`Cannot claim occurrence '${occurrenceId}' in state '${occurrence.state}'`);
		}

		const now = new Date().toISOString();
		occurrence.state = "claimed";
		occurrence.claimedAt = now;
		occurrence.updatedAt = now;
		return occurrence;
	}

	/**
	 * Materializes an engineering task for an occurrence idempotently under concurrency limits and capability ceilings.
	 */
	async materializeOccurrence(
		occurrenceId: string,
		event?: NormalizedIntakeEvent,
	): Promise<{
		occurrence: AutomationOccurrence;
		task?: EngineeringTaskSnapshot;
		skipped?: boolean;
		reason?: string;
	}> {
		const occurrence = this.occurrences.get(occurrenceId);
		if (!occurrence) {
			throw new Error(`Occurrence '${occurrenceId}' not found`);
		}

		// Idempotency: if already materialized, return existing task if available
		if (occurrence.state === "materialized" && occurrence.materializedTaskId) {
			const task = this.taskStore ? this.taskStore.getTask(occurrence.materializedTaskId) : undefined;
			return { occurrence, task };
		}

		const spec = this.specs.get(occurrence.automationId);
		if (!spec) {
			occurrence.state = "dead-lettered";
			occurrence.deadLetterReason = `Automation specification '${occurrence.automationId}' no longer exists`;
			occurrence.updatedAt = new Date().toISOString();
			return { occurrence, skipped: true, reason: occurrence.deadLetterReason };
		}

		if (spec.status !== "enabled") {
			occurrence.state = "skipped";
			occurrence.skipReason = `Automation '${spec.id}' is ${spec.status}`;
			occurrence.updatedAt = new Date().toISOString();
			return { occurrence, skipped: true, reason: occurrence.skipReason };
		}

		// Concurrency limit check
		if (spec.concurrencyLimit && spec.concurrencyLimit > 0) {
			const activeCount = Array.from(this.occurrences.values()).filter(
				(occ) =>
					occ.automationId === spec.id &&
					occ.id !== occurrence.id &&
					(occ.state === "claimed" || occ.state === "materialized"),
			).length;

			if (activeCount >= spec.concurrencyLimit) {
				return {
					occurrence,
					skipped: true,
					reason: `Concurrency limit of ${spec.concurrencyLimit} reached for automation '${spec.id}'`,
				};
			}
		}

		occurrence.attemptCount += 1;
		const now = new Date().toISOString();

		try {
			// Interpolate objective template safely
			const objective = this.interpolateTemplate(spec.taskTemplate.objectiveTemplate, event, spec);
			const workspaceCwd = spec.taskTemplate.workspaceCwd ?? `/workspace/${spec.targetRepository}`;

			let task: EngineeringTaskSnapshot | undefined;
			if (this.taskStore) {
				task = this.taskStore.createTask({
					objective,
					workspaceCwd,
				});

				// Apply capability ceiling if defined
				if (spec.capabilityCeiling) {
					const grant: CapabilityGrant = {
						taskId: task.id,
						capabilities: new Set(spec.capabilityCeiling.capabilities),
						issuedBy: "external-authority",
						...(spec.capabilityCeiling.filesystemScope
							? { filesystemScope: spec.capabilityCeiling.filesystemScope }
							: {}),
						...(spec.capabilityCeiling.processScope ? { processScope: spec.capabilityCeiling.processScope } : {}),
						...(spec.capabilityCeiling.networkScope ? { networkScope: spec.capabilityCeiling.networkScope } : {}),
					};
					task = this.taskStore.recordGrant(task.id, grant);
				}
			}

			occurrence.state = "materialized";
			occurrence.materializedTaskId = task?.id ?? `task-${randomUUID()}`;
			occurrence.updatedAt = now;

			return { occurrence, task };
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			if (occurrence.attemptCount >= occurrence.maxAttempts) {
				occurrence.state = "dead-lettered";
				occurrence.deadLetterReason = `Max attempts (${occurrence.maxAttempts}) exceeded: ${message}`;
			}
			occurrence.updatedAt = now;
			return { occurrence, skipped: true, reason: message };
		}
	}

	/**
	 * Safe template interpolation for task objectives.
	 * Replaces allowlisted variables; untrusted input data is never evaluated as code.
	 */
	private interpolateTemplate(template: string, event?: NormalizedIntakeEvent, spec?: AutomationSpec): string {
		let result = template;
		const replacements: Record<string, string> = {
			repository: event?.repository ?? spec?.targetRepository ?? "",
			branch: event?.ref ?? spec?.taskTemplate.defaultBranch ?? "main",
			commitSha: event?.commitSha ?? "HEAD",
			pullRequestNumber: event?.pullRequestNumber !== undefined ? String(event.pullRequestNumber) : "",
			issueNumber: event?.issueNumber !== undefined ? String(event.issueNumber) : "",
			title: event?.title ?? "",
			actor: event?.actor ?? "system",
			deliveryId: event?.deliveryId ?? "",
		};

		for (const [key, val] of Object.entries(replacements)) {
			result = result.replaceAll(`{{${key}}}`, val);
		}

		return result;
	}

	getOccurrence(id: string): AutomationOccurrence | undefined {
		return this.occurrences.get(id);
	}

	listOccurrences(filter?: { state?: OccurrenceState; specId?: string }): AutomationOccurrence[] {
		let items = Array.from(this.occurrences.values());
		if (filter?.state) {
			items = items.filter((o) => o.state === filter.state);
		}
		if (filter?.specId) {
			items = items.filter((o) => o.automationId === filter.specId);
		}
		return items;
	}

	listQueue(): AutomationOccurrence[] {
		return Array.from(this.occurrences.values()).filter((o) => o.state === "due" || o.state === "claimed");
	}

	listDeadLettered(): AutomationOccurrence[] {
		return Array.from(this.occurrences.values()).filter((o) => o.state === "dead-lettered");
	}
}
