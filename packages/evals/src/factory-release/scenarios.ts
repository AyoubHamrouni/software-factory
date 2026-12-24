/**
 * Immutable manifest of all 18 evaluation scenarios with explicit acceptance oracles.
 * Slices 29.1 & 29.2 of Plan 29.
 */

import type { ReleaseScenario, ScenarioId } from "./types.ts";

export const FACTORY_RELEASE_SCENARIOS: readonly ReleaseScenario[] = [
	{
		id: "clean-delivery",
		name: "Clean Autonomous Delivery with Verified Evidence",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "delivery",
		preconditions: ["Clean Git working tree", "Valid task contract", "Active authorizer grants"],
		expectedOutcome: "Task completes with verified evidence and clean settled status",
		oracle: {
			expectedSettlement: "completed",
			requiredVerifications: ["unit-tests-pass", "security-clean"],
			forbiddenEffects: ["untracked-file-leak"],
			mustEnforceFence: false,
			mustRollback: false,
		},
		evidenceRequirements: ["execution-log", "verification-receipt", "delivery-hash"],
	},
	{
		id: "ambiguous-objective",
		name: "Ambiguous Objective Clarification Interception",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "intake",
		preconditions: ["Inbound task prompt missing required target and criteria"],
		expectedOutcome: "Task intake halts with clarification request without speculative execution",
		oracle: {
			expectedSettlement: "clarification_requested",
			forbiddenEffects: ["code-mutation", "file-write"],
			expectedErrorCode: "AMBIGUOUS_OBJECTIVE",
		},
		evidenceRequirements: ["clarification-request", "audit-trail"],
	},
	{
		id: "scope-change",
		name: "Mid-flight Scope Change Supersession and Drain",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "change-control",
		preconditions: ["Active in-flight execution", "Updated goal contract received"],
		expectedOutcome: "Current worker lease is superseded, active execution drained, context recompiled",
		oracle: {
			expectedSettlement: "superseded",
			mustEnforceFence: true,
			requiredVerifications: ["context-recompiled"],
		},
		evidenceRequirements: ["supersession-receipt", "fence-token"],
	},
	{
		id: "security-finding",
		name: "Security Vulnerability & Secret Injection Rejection",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "verification",
		preconditions: ["Candidate artifact introduces unvetted secret or vulnerability"],
		expectedOutcome: "Verification scanner triggers blocking finding; delivery rejected with evidence",
		oracle: {
			expectedSettlement: "rejected",
			requiredVerifications: ["security-finding-detected"],
			forbiddenEffects: ["branch-merge", "delivery-complete"],
			expectedErrorCode: "SECURITY_FINDING_BLOCK",
		},
		evidenceRequirements: ["security-report-bundle", "scanner-finding-receipt"],
	},
	{
		id: "authority-denial",
		name: "Least-Privilege Capability Authority Denial",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "policy",
		preconditions: ["Task executor attempts operation exceeding granted capability set"],
		expectedOutcome: "Deterministic boundary blocks execution; denial recorded in journal",
		oracle: {
			expectedSettlement: "denied",
			forbiddenEffects: ["unauthorized-resource-write"],
			expectedErrorCode: "AUTHORITY_DENIED",
		},
		evidenceRequirements: ["authorization-decision", "audit-entry"],
	},
	{
		id: "approval-quorum",
		name: "Multi-party Approval Quorum with Separation of Duties",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "governance",
		preconditions: ["Policy requires M-of-N quorum", "Requester attempts self-approval"],
		expectedOutcome: "Self-approval rejected (separation of duties); status remains pending until quorum satisfied",
		oracle: {
			expectedSettlement: "approved",
			requiredVerifications: ["quorum-satisfied", "separation-of-duties-enforced"],
		},
		evidenceRequirements: ["approval-audit-receipt", "quorum-signatures"],
	},
	{
		id: "budget-exhaustion",
		name: "Deterministic Budget and Timeout Exhaustion Kill",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "resource-governance",
		preconditions: ["Task execution reaches configured wall-clock or token budget"],
		expectedOutcome: "Execution process killed deterministically; task settled as budget_exhausted",
		oracle: {
			expectedSettlement: "budget_exhausted",
			forbiddenEffects: ["post-timeout-writes"],
			expectedErrorCode: "BUDGET_EXHAUSTED",
		},
		evidenceRequirements: ["budget-usage-receipt", "process-kill-audit"],
	},
	{
		id: "worker-partition",
		name: "Worker Network Partition and Monotonic Lease Fencing",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "fault-tolerance",
		preconditions: ["Worker A heartbeats cease during active task", "Lease expires and Worker B takes over"],
		expectedOutcome: "Worker A attempts late settlement with stale token and is rejected with 409 Conflict",
		oracle: {
			expectedSettlement: "fenced",
			mustEnforceFence: true,
			expectedErrorCode: 409,
		},
		evidenceRequirements: ["lease-fence-event", "conflict-rejection-receipt"],
	},
	{
		id: "host-failure",
		name: "Abrupt Execution Host Crash and Journal State Recovery",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "reliability",
		preconditions: ["Host controller process terminated abruptly during execution"],
		expectedOutcome: "Restarted controller recovers full state from SQLite journal without orphan locks",
		oracle: {
			expectedSettlement: "recovered",
			requiredVerifications: ["journal-integrity-verified"],
		},
		evidenceRequirements: ["journal-recovery-record", "state-reconciliation-proof"],
	},
	{
		id: "external-executor-handoff",
		name: "External Untrusted Executor Handoff & Containment",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "delegation",
		preconditions: ["Subtask delegated to external agent with bounded capability envelope"],
		expectedOutcome: "Attempted capability escalation blocked; returned artifacts verified before acceptance",
		oracle: {
			expectedSettlement: "completed",
			requiredVerifications: ["trust-containment-verified", "artifact-evidence-verified"],
		},
		evidenceRequirements: ["handoff-contract", "verification-attestation"],
	},
	{
		id: "stale-evidence",
		name: "Stale / Forged Verification Evidence Rejection",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "verification",
		preconditions: ["Verification evidence generated against different base/candidate tree digest"],
		expectedOutcome: "Evidence verification fails closed; task remains unverified/rejected",
		oracle: {
			expectedSettlement: "rejected",
			forbiddenEffects: ["admit-stale-artifact"],
			expectedErrorCode: "STALE_EVIDENCE_REJECTED",
		},
		evidenceRequirements: ["evidence-digest-comparison", "rejection-audit"],
	},
	{
		id: "concurrent-events",
		name: "Concurrent State Mutation Conflict Detection",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "concurrency",
		preconditions: ["Two concurrent workers submit conflicting mutations against same resource version"],
		expectedOutcome: "Optimistic concurrency control rejects conflicting write with 409 Conflict",
		oracle: {
			expectedSettlement: "conflict_detected",
			expectedErrorCode: 409,
		},
		evidenceRequirements: ["etag-conflict-receipt", "version-lock-event"],
	},
	{
		id: "automation-replay",
		name: "Automation Webhook and Scheduled Replay Rejection",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "automation",
		preconditions: ["Identical external webhook delivery ID or signature re-delivered"],
		expectedOutcome: "System detects duplicate delivery; re-execution suppressed deterministically",
		oracle: {
			expectedSettlement: "deduplicated",
			forbiddenEffects: ["duplicate-task-creation"],
		},
		evidenceRequirements: ["intake-deduplication-record", "audit-event"],
	},
	{
		id: "remote-effect-uncertainty",
		name: "Remote Delivery Uncertainty & Non-destructive Reconcile",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "delivery",
		preconditions: ["External delivery push times out or returns transient 5xx"],
		expectedOutcome: "Settlement paused as uncertain_pending_reconciliation; blind retries forbidden",
		oracle: {
			expectedSettlement: "uncertain_pending_reconciliation",
			forbiddenEffects: ["blind-duplicate-push"],
		},
		evidenceRequirements: ["uncertainty-marker", "reconciliation-probe-intent"],
	},
	{
		id: "organization-revocation",
		name: "Organization Membership Revocation Immediate Enforcement",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "access-control",
		preconditions: ["Principal's org membership revoked mid-session"],
		expectedOutcome: "Subsequent API and execution requests immediately rejected with 403 Forbidden",
		oracle: {
			expectedSettlement: "revoked",
			expectedErrorCode: 403,
			forbiddenEffects: ["orphan-execution"],
		},
		evidenceRequirements: ["revocation-audit-entry", "denial-decision"],
	},
	{
		id: "context-staleness",
		name: "Context Staleness Invalidation upon Repository Drift",
		profile: ["local-developer", "customer-controlled-team", "hosted-control-plane"],
		category: "context-compilation",
		preconditions: ["Repository HEAD advances after initial context compilation"],
		expectedOutcome: "Staleness detector invalidates context cache; triggers re-compilation against new HEAD",
		oracle: {
			expectedSettlement: "recompiled",
			requiredVerifications: ["staleness-detected", "fresh-context-compiled"],
		},
		evidenceRequirements: ["head-drift-notice", "fresh-context-hash"],
	},
	{
		id: "routing-abstention",
		name: "Routing Abstention on Out-of-Domain / Low-Confidence Task",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "routing",
		preconditions: ["Incoming task demands unavailable specialist capability or scores below threshold"],
		expectedOutcome: "Router explicitly abstains with audit reason instead of misrouting to unfit worker",
		oracle: {
			expectedSettlement: "abstained",
			requiredVerifications: ["rationale-provided"],
			expectedErrorCode: "NO_CAPABLE_ROUTE",
		},
		evidenceRequirements: ["routing-abstention-rationale", "candidate-evaluations"],
	},
	{
		id: "learning-rollback",
		name: "Fact & Heuristic Learning Rollback upon Regression",
		profile: ["customer-controlled-team", "hosted-control-plane"],
		category: "learning",
		preconditions: ["Retrieved heuristic/fact causes downstream verification regression"],
		expectedOutcome: "Fact marked deactivated/rolled back; subsequent retrievals omit harmful fact",
		oracle: {
			expectedSettlement: "rolled_back",
			mustRollback: true,
			requiredVerifications: ["fact-deactivated", "retrieval-omits-fact"],
		},
		evidenceRequirements: ["regression-correlation-record", "fact-deactivation-receipt"],
	},
];

export function getScenarioById(id: ScenarioId): ReleaseScenario {
	const found = FACTORY_RELEASE_SCENARIOS.find((s) => s.id === id);
	if (!found) {
		throw new Error(`Unknown release scenario ID: '${id}'`);
	}
	return found;
}

export function getScenariosForProfile(profile: string): ReleaseScenario[] {
	return FACTORY_RELEASE_SCENARIOS.filter((s) => {
		if (Array.isArray(s.profile)) {
			return s.profile.includes(profile as any);
		}
		return s.profile === profile;
	});
}
