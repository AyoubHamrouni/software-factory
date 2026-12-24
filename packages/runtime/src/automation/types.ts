import type { Capability, FilesystemScope, NetworkScope, ProcessScope } from "../capability-policy.ts";

export type IntakeDeliveryState =
	| "received"
	| "authenticated"
	| "normalized"
	| "deduplicated"
	| "matched"
	| "ignored"
	| "rejected";

export type OccurrenceState = "planned" | "due" | "claimed" | "materialized" | "skipped" | "dead-lettered";

export type ExternalEffectState =
	| "prepared"
	| "authorized"
	| "sent"
	| "confirmed"
	| "needs-reconciliation"
	| "rejected";

export type AutomationTriggerType = "webhook" | "schedule";
export type AutomationStatus = "enabled" | "paused" | "disabled";

export interface NormalizedIntakeEvent {
	source: string;
	deliveryId: string;
	externalEventId: string;
	eventType: string;
	action?: string;
	repository: string;
	installationId?: string;
	receivedAt: string;
	payloadDigest: string; // SHA-256 hex
	actor?: string;
	ref?: string;
	commitSha?: string;
	issueNumber?: number;
	pullRequestNumber?: number;
	title?: string;
	body?: string; // untrusted task input, never execution policy
	labels?: string[];
	rawPayloadRef?: string;
	state: IntakeDeliveryState;
	rejectionReason?: string;
}

export interface WebhookTriggerFilter {
	type: "webhook";
	source: string;
	eventTypes?: string[];
	repository?: string;
	branchFilter?: string[];
	actionFilter?: string[];
}

export interface ScheduleTrigger {
	type: "schedule";
	cron?: string;
	intervalMs?: number;
	timezone?: string;
	catchUpPolicy?: "skip" | "run-latest" | "run-all";
	enabledWindow?: {
		start?: string;
		end?: string;
	};
}

export type AutomationTrigger = WebhookTriggerFilter | ScheduleTrigger;

export interface AutomationTaskTemplate {
	objectiveTemplate: string;
	defaultBranch?: string;
	workspaceCwd?: string;
	expectedEvidence?: string[];
	priority?: "low" | "medium" | "high" | "urgent";
}

export interface AutomationCapabilityCeiling {
	capabilities: Capability[];
	filesystemScope?: FilesystemScope;
	processScope?: ProcessScope;
	networkScope?: NetworkScope;
}

export interface AutomationSpec {
	id: string;
	revision: number;
	name: string;
	owner: string;
	status: AutomationStatus;
	trigger: AutomationTrigger;
	targetRepository: string;
	taskTemplate: AutomationTaskTemplate;
	capabilityCeiling?: AutomationCapabilityCeiling;
	concurrencyLimit?: number;
	supersessionPolicy?: "cancel-in-flight" | "queue" | "ignore";
	retryPolicy?: {
		maxAttempts: number;
		backoffMs?: number;
	};
	deliveryPolicy?: {
		actions: string[];
		requireEvidence?: boolean;
		autoReconcileTimeoutMs?: number;
	};
	createdAt: string;
	updatedAt: string;
}

export interface AutomationOccurrence {
	id: string;
	automationId: string;
	automationRevision: number;
	triggerType: AutomationTriggerType;
	sourceDeliveryId?: string;
	scheduledInstant?: string;
	state: OccurrenceState;
	claimedAt?: string;
	materializedTaskId?: string;
	attemptCount: number;
	maxAttempts: number;
	skipReason?: string;
	deadLetterReason?: string;
	context?: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
}

export interface ExternalEffectRecord {
	id: string;
	effectKey: string; // `${repoId}:${action}:${attemptDigest}`
	targetRepository: string;
	action: string;
	payload: Record<string, unknown>;
	state: ExternalEffectState;
	remoteId?: string;
	attemptDigest: string;
	error?: string;
	sentAt?: string;
	confirmedAt?: string;
	reconciledAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface AutomationExecutionResult {
	occurrenceId: string;
	automationId: string;
	status: "materialized" | "superseded" | "skipped" | "rejected" | "dead-lettered";
	taskId?: string;
	reason?: string;
	effects?: ExternalEffectRecord[];
}

export interface AutomationAuditEvent {
	id: string;
	timestamp: string;
	entityType: "intake" | "occurrence" | "supersession" | "effect" | "spec";
	entityId: string;
	action: string;
	details?: Record<string, unknown>;
}
