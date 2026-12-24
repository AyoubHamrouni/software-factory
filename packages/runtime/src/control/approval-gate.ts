import type { ApprovalDecision, ApprovalGateEvaluation } from "./types.ts";

function matchesScope(operation: string, scope: string): boolean {
	if (scope === "*" || scope === operation) {
		return true;
	}
	if (scope.endsWith("*") && operation.startsWith(scope.slice(0, -1))) {
		return true;
	}
	if (operation.startsWith(`${scope}:`) || operation.startsWith(`${scope}/`)) {
		return true;
	}
	return false;
}

/**
 * ApprovalGate manages task operation approvals, validating approvers,
 * scopes, and expirations, following the evaluate/record/settle shape.
 */
export class ApprovalGate {
	private readonly decisions: ApprovalDecision[] = [];

	constructor(initialDecisions: readonly ApprovalDecision[] = []) {
		for (const decision of initialDecisions) {
			this.recordApproval(decision);
		}
	}

	/**
	 * Records an auditable approval decision after validating approver, scope, and expiry.
	 */
	recordApproval(decision: ApprovalDecision): ApprovalDecision {
		if (!decision.approver || typeof decision.approver !== "string" || decision.approver.trim() === "") {
			throw new Error("Approval decision requires a valid approver");
		}
		if (!decision.scope || typeof decision.scope !== "string" || decision.scope.trim() === "") {
			throw new Error("Approval decision requires a valid scope");
		}
		if (!decision.taskId || typeof decision.taskId !== "string" || decision.taskId.trim() === "") {
			throw new Error("Approval decision requires a valid taskId");
		}
		if (decision.expiresAt !== undefined) {
			const expiresMs = Date.parse(decision.expiresAt);
			if (Number.isNaN(expiresMs)) {
				throw new Error("Invalid expiresAt timestamp format");
			}
		}
		if (decision.recordedAt !== undefined) {
			const recordedMs = Date.parse(decision.recordedAt);
			if (Number.isNaN(recordedMs)) {
				throw new Error("Invalid recordedAt timestamp format");
			}
		}

		const recorded: ApprovalDecision = { ...decision };
		this.decisions.push(recorded);
		return recorded;
	}

	/**
	 * Returns recorded decisions, optionally filtered by task ID.
	 */
	getDecisions(taskId?: string): ApprovalDecision[] {
		if (taskId) {
			return this.decisions.filter((d) => d.taskId === taskId).map((d) => ({ ...d }));
		}
		return this.decisions.map((d) => ({ ...d }));
	}

	/**
	 * Evaluates whether an operation is approved for the given task.
	 */
	evaluate(taskId: string, operation: string, now: Date | string | number = Date.now()): ApprovalGateEvaluation {
		const currentTime = typeof now === "number" ? now : new Date(now).getTime();
		const matching = this.decisions
			.filter((d) => d.taskId === taskId && matchesScope(operation, d.scope))
			.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));

		if (matching.length === 0) {
			return {
				approved: false,
				outcome: "needs-approval",
				reason: `Operation '${operation}' for task '${taskId}' requires approval`,
			};
		}

		const latest = matching[matching.length - 1];

		if (!latest.approved) {
			return {
				approved: false,
				outcome: "denied",
				reason: latest.reason || `Approval rejected by ${latest.approver}`,
				decision: latest,
			};
		}

		if (latest.expiresAt !== undefined) {
			const expiresMs = new Date(latest.expiresAt).getTime();
			if (expiresMs <= currentTime) {
				return {
					approved: false,
					outcome: "needs-approval",
					reason: `Approval decision '${latest.id}' expired at ${latest.expiresAt} and requires re-approval`,
					decision: latest,
				};
			}
		}

		return {
			approved: true,
			outcome: "allowed",
			reason: `Approved by ${latest.approver} for scope '${latest.scope}'`,
			decision: latest,
		};
	}

	/**
	 * Checks active, non-expired approvals for the given task and scope.
	 */
	isApproved(taskId: string, operation: string, now: Date | string | number = Date.now()): boolean {
		return this.evaluate(taskId, operation, now).approved;
	}

	/**
	 * Settles the gate evaluation or records a decision to settle an approval requirement.
	 */
	settle(decision: ApprovalDecision): ApprovalDecision;
	settle(taskId: string, operation: string, now?: Date | string | number): ApprovalGateEvaluation;
	settle(
		targetOrDecision: string | ApprovalDecision,
		operation?: string,
		now?: Date | string | number,
	): ApprovalDecision | ApprovalGateEvaluation {
		if (typeof targetOrDecision === "object" && targetOrDecision !== null) {
			return this.recordApproval(targetOrDecision);
		}
		return this.evaluate(targetOrDecision, operation!, now);
	}
}
