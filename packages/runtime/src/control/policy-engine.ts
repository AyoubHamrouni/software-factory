import type { OrganizationPolicy, PolicyEvaluationRequest, PolicyEvaluationResult } from "./types.ts";

function matchesPattern(operation: string, pattern: string | RegExp): boolean {
	if (pattern instanceof RegExp) {
		const regex = new RegExp(pattern.source, pattern.flags);
		return regex.test(operation);
	}
	if (operation === pattern || operation.includes(pattern)) {
		return true;
	}
	try {
		return new RegExp(pattern).test(operation);
	} catch {
		return false;
	}
}

/**
 * Evaluates organization and repository policy against a task/operation request.
 *
 * Rules:
 * - Denies if capability is in `policy.deniedCapabilities`.
 * - Denies if capability exceeds `policy.capabilityCeilings`.
 * - Denies if `budgetTokens` exceeds `policy.maxBudgetTokens`.
 * - Routes to `"needs-approval"` if operation matches any trigger in `policy.approvalTriggers`.
 * - Otherwise returns `"allowed"`.
 */
export function evaluateOrganizationPolicy(
	policy: OrganizationPolicy,
	request: PolicyEvaluationRequest,
): PolicyEvaluationResult {
	if (request.capability && policy.deniedCapabilities?.includes(request.capability)) {
		return {
			outcome: "denied",
			reason: `Capability '${request.capability}' is denied by organization policy`,
		};
	}

	if (request.capability && policy.capabilityCeilings && !policy.capabilityCeilings.includes(request.capability)) {
		return {
			outcome: "denied",
			reason: `Capability '${request.capability}' exceeds configured capability ceiling`,
		};
	}

	if (
		request.budgetTokens !== undefined &&
		policy.maxBudgetTokens !== undefined &&
		request.budgetTokens > policy.maxBudgetTokens
	) {
		return {
			outcome: "denied",
			reason: `Requested budget of ${request.budgetTokens} tokens exceeds policy limit of ${policy.maxBudgetTokens}`,
		};
	}

	if (request.operation && policy.approvalTriggers && policy.approvalTriggers.length > 0) {
		const matchedTrigger = policy.approvalTriggers.find((trigger) =>
			matchesPattern(request.operation!, trigger.pattern),
		);
		if (matchedTrigger) {
			return {
				outcome: "needs-approval",
				reason: `Operation '${request.operation}' matches approval trigger '${matchedTrigger.name}'`,
			};
		}
	}

	return {
		outcome: "allowed",
		reason: "Request satisfies organization and repository policy",
	};
}
