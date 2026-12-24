import { ApprovalGate } from "../control/approval-gate.ts";
import type { ApprovalDecision, PolicyRoutingOutcome } from "../control/types.ts";
import type { ProjectApproval, ProjectSnapshot } from "./types.ts";

/**
 * Plan 09 (slice 09.2) durable approval evaluation.
 *
 * Approvals are committed as project events before effects and rehydrated
 * from the event log; the in-memory ApprovalGate array alone is insufficient.
 * Evaluation binds the operation, the operation payload digest, the
 * candidate/plan revision, the actor, the expiry, and the policy. A
 * display-name string is not authenticated authority: the actor recorded here
 * is the owner identity supplied by local adapters, and workers cannot mint it.
 */

export interface ProjectApprovalEvaluationRequest {
	operation: string;
	operationDigest: string;
	planRevision?: number;
	candidateRevision?: number;
	/**
	 * Authenticated actor the evaluation is performed for. Must be the owner
	 * identity supplied by local adapters (workers cannot mint it). When
	 * present, use of another actor's approval is rejected; when absent, no
	 * actor check is applied, so enforcement callers should always pass it.
	 */
	actor?: string;
	now?: string | number | Date;
}

export interface ProjectApprovalEvaluation {
	approved: boolean;
	outcome: PolicyRoutingOutcome;
	reason: string;
	approval?: ProjectApproval;
}

function toApprovals(source: ProjectSnapshot | ProjectApproval[] | Record<string, ProjectApproval>): ProjectApproval[] {
	if (Array.isArray(source)) return source;
	if (typeof (source as ProjectSnapshot).approvals === "object") {
		return Object.values((source as ProjectSnapshot).approvals ?? {});
	}
	return Object.values(source as Record<string, ProjectApproval>);
}

function revisionBinds(approval: ProjectApproval, request: ProjectApprovalEvaluationRequest): boolean {
	if (approval.planRevision !== undefined) {
		if (request.planRevision === undefined || request.planRevision !== approval.planRevision) return false;
	}
	if (approval.candidateRevision !== undefined) {
		if (request.candidateRevision === undefined || request.candidateRevision !== approval.candidateRevision) {
			return false;
		}
	}
	return true;
}

/**
 * Evaluates an operation against rehydrated project approvals. Scope matching
 * is exact: an approval for one operation never authorizes another, so scope
 * acceptance does not authorize push, merge, deploy, or increased spending.
 *
 * The evaluation also binds the actor: when the request carries an actor,
 * only approvals recorded for that same authenticated actor count, and
 * cross-actor use is rejected. Authentication itself is the local adapters'
 * job (workers cannot mint the owner identity); this check only ensures the
 * recorded actor and the evaluating actor agree.
 */
export function evaluateProjectApproval(
	source: ProjectSnapshot | ProjectApproval[] | Record<string, ProjectApproval>,
	request: ProjectApprovalEvaluationRequest,
): ProjectApprovalEvaluation {
	const scopeMatches = toApprovals(source).filter(
		(approval) =>
			approval.operations.includes(request.operation) &&
			approval.operationDigest === request.operationDigest &&
			revisionBinds(approval, request),
	);

	if (scopeMatches.length === 0) {
		return {
			approved: false,
			outcome: "needs-approval",
			reason:
				`Operation '${request.operation}' has no durable approval bound to payload digest ` +
				`'${request.operationDigest}' for the requested revision`,
		};
	}

	let approvals = scopeMatches;
	if (request.actor !== undefined) {
		approvals = scopeMatches.filter((approval) => approval.actor === request.actor);
		if (approvals.length === 0) {
			return {
				approved: false,
				outcome: "denied",
				reason:
					`Operation '${request.operation}' is approved for a different actor; ` +
					`'${request.actor}' is not authorized by any bound approval`,
			};
		}
	}

	const nowMs =
		request.now === undefined
			? Date.now()
			: typeof request.now === "number"
				? request.now
				: new Date(request.now).getTime();
	const sorted = [...approvals].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
	const latest = sorted[sorted.length - 1];

	if (!latest.approved) {
		return {
			approved: false,
			outcome: "denied",
			reason: latest.reason ?? `Operation '${request.operation}' was denied by ${latest.actor}`,
			approval: latest,
		};
	}

	if (latest.expiresAt !== undefined && new Date(latest.expiresAt).getTime() <= nowMs) {
		return {
			approved: false,
			outcome: "needs-approval",
			reason: `Approval '${latest.id}' expired at ${latest.expiresAt} and requires re-approval`,
			approval: latest,
		};
	}

	return {
		approved: true,
		outcome: "allowed",
		reason: `Approved by ${latest.actor} for operation '${request.operation}' under policy '${latest.policyReference ?? "unscoped"}'`,
		approval: latest,
	};
}

/**
 * Encodes the full authorization binding (operation, payload digest,
 * revisions, policy) into a single gate scope string. The encoding is
 * deliberately not a bare operation name: the underlying ApprovalGate uses
 * prefix/wildcard scope matching while durable evaluation is exact, so a
 * bare-operation scope would silently drop the digest/revision binding and
 * over-authorize. Encoded scopes fail closed — a bare-operation lookup never
 * matches — and enforcement must go through {@link createBoundApprovalGate}
 * (or {@link evaluateProjectApproval}), never the raw gate.
 */
export function encodeBoundScope(approval: ProjectApproval, operation: string): string {
	const parts = [`approval:${operation}`, `digest=${approval.operationDigest}`];
	if (approval.planRevision !== undefined) parts.push(`plan=${approval.planRevision}`);
	if (approval.candidateRevision !== undefined) parts.push(`candidate=${approval.candidateRevision}`);
	if (approval.policyReference !== undefined) parts.push(`policy=${approval.policyReference}`);
	return parts.join(";");
}

/**
 * Rehydrates the existing ApprovalGate evaluator from persisted project
 * approvals. Each authorized operation maps to one decision carrying the
 * encoded authorization binding (see {@link encodeBoundScope}).
 *
 * This gate is a display/audit projection only — NOT an enforcement path.
 * Its scope matcher is prefix-based and its `evaluate(taskId, operation)`
 * signature cannot take a digest or revision, so bare-operation lookups fail
 * closed by construction. Enforce via {@link evaluateProjectApproval} or the
 * bound wrapper from {@link createBoundApprovalGate}.
 */
export function rehydrateApprovalGate(
	source: ProjectSnapshot | ProjectApproval[] | Record<string, ProjectApproval>,
	projectId: string,
): ApprovalGate {
	const decisions: ApprovalDecision[] = [];
	for (const approval of toApprovals(source)) {
		for (const operation of approval.operations) {
			const bindingNote =
				`Bound to payload digest '${approval.operationDigest}'` +
				(approval.planRevision !== undefined ? ` plan revision ${approval.planRevision}` : "") +
				(approval.candidateRevision !== undefined ? ` candidate revision ${approval.candidateRevision}` : "") +
				` under policy '${approval.policyReference ?? "unscoped"}'. ` +
				`Projection only: enforce via evaluateProjectApproval, not this gate.`;
			decisions.push({
				id: `${approval.id}:${operation}`,
				taskId: projectId,
				approver: approval.actor,
				scope: encodeBoundScope(approval, operation),
				approved: approval.approved,
				reason: approval.reason !== undefined ? `${approval.reason} (${bindingNote})` : bindingNote,
				...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {}),
				recordedAt: approval.recordedAt,
			});
		}
	}
	return new ApprovalGate(decisions);
}

export interface BoundApprovalGate {
	readonly projectId: string;
	/** Display/audit projection. Not an enforcement path — use `evaluate`. */
	readonly gate: ApprovalGate;
	evaluate(request: ProjectApprovalEvaluationRequest): ProjectApprovalEvaluation;
}

/**
 * Creates the enforcement wrapper around a rehydrated gate. Every evaluation
 * re-checks the exact durable binding (operation, payload digest, revision,
 * actor, expiry) via {@link evaluateProjectApproval} and additionally
 * requires the rehydrated gate to carry the matching encoded decision, so a
 * gate/source skew fails closed instead of over-authorizing.
 */
export function createBoundApprovalGate(
	source: ProjectSnapshot | ProjectApproval[] | Record<string, ProjectApproval>,
	projectId: string,
): BoundApprovalGate {
	const approvals = toApprovals(source);
	const gate = rehydrateApprovalGate(approvals, projectId);
	return {
		projectId,
		gate,
		evaluate(request: ProjectApprovalEvaluationRequest): ProjectApprovalEvaluation {
			const durable = evaluateProjectApproval(approvals, request);
			if (!durable.approved || durable.approval === undefined) return durable;
			const expectedScope = encodeBoundScope(durable.approval, request.operation);
			const mirrored = gate
				.getDecisions(projectId)
				.some(
					(decision) =>
						decision.id === `${durable.approval!.id}:${request.operation}` &&
						decision.scope === expectedScope &&
						decision.approved,
				);
			if (!mirrored) {
				return {
					approved: false,
					outcome: "denied",
					reason:
						`Durable approval '${durable.approval.id}' has no matching rehydrated gate decision; ` +
						`gate and event log are out of sync, so the operation is denied`,
					approval: durable.approval,
				};
			}
			return durable;
		},
	};
}
