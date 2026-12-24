import type { DeliveryOutcome, NormalizedTaskIntake } from "./types.ts";

export interface NormalizeCIOptions {
	throwOnError?: boolean;
}

/**
 * Normalizes an external CI event (e.g. GitHub Actions failure, Jenkins/CircleCI webhook)
 * into a NormalizedTaskIntake.
 *
 * CI intake adapters are stateless edge translators: they hold no task state or database.
 */
export function normalizeCIEvent(payload: unknown, options: NormalizeCIOptions = {}): NormalizedTaskIntake {
	const shouldThrow = options.throwOnError !== false;

	if (!payload || typeof payload !== "object") {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed CI event: expected an object payload");
	}

	const record = payload as Record<string, unknown>;

	// 1. Repository
	let repository: string | undefined;
	if (record.repository && typeof record.repository === "object") {
		const repoObj = record.repository as Record<string, unknown>;
		if (typeof repoObj.full_name === "string" && repoObj.full_name.trim()) {
			repository = repoObj.full_name.trim();
		} else if (typeof repoObj.name === "string" && repoObj.name.trim()) {
			repository = repoObj.name.trim();
		}
	} else if (typeof record.repository === "string" && record.repository.trim()) {
		repository = record.repository.trim();
	}

	if (!repository) {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed CI event: missing repository information");
	}

	// 2. Event ID & Event Type
	let eventId: string | undefined;
	let eventType = "ci_failure";
	let workflowName = "CI";
	let branch: string | undefined;
	let revision: string | undefined;
	let failureSummary: string | undefined;
	const evidenceLinks: string[] = [];

	if (record.workflow_run && typeof record.workflow_run === "object") {
		const run = record.workflow_run as Record<string, unknown>;
		eventId = String(run.id ?? "");
		eventType = "workflow_run";
		if (typeof run.name === "string") workflowName = run.name;
		if (typeof run.head_branch === "string") branch = run.head_branch;
		if (typeof run.head_sha === "string") revision = run.head_sha;
		if (typeof run.html_url === "string") evidenceLinks.push(run.html_url);
	} else if (record.check_run && typeof record.check_run === "object") {
		const check = record.check_run as Record<string, unknown>;
		eventId = String(check.id ?? "");
		eventType = "check_run";
		if (typeof check.name === "string") workflowName = check.name;
		if (typeof check.head_sha === "string") revision = check.head_sha;
		if (check.check_suite && typeof check.check_suite === "object") {
			const suite = check.check_suite as Record<string, unknown>;
			if (typeof suite.head_branch === "string") branch = suite.head_branch;
		}
		if (check.output && typeof check.output === "object") {
			const output = check.output as Record<string, unknown>;
			if (typeof output.summary === "string") failureSummary = output.summary;
		}
		if (typeof check.html_url === "string") evidenceLinks.push(check.html_url);
	} else if (record.id !== undefined || record.eventId !== undefined) {
		eventId = String(record.id ?? record.eventId);
		if (typeof record.eventType === "string") eventType = record.eventType;
		if (typeof record.workflow === "string") workflowName = record.workflow;
		if (typeof record.branch === "string") branch = record.branch;
		if (typeof record.commit === "string") revision = record.commit;
		if (typeof record.revision === "string") revision = record.revision;
		if (typeof record.sha === "string") revision = record.sha;
	}

	if (record.failure_details && typeof record.failure_details === "object") {
		const fd = record.failure_details as Record<string, unknown>;
		if (typeof fd.error_message === "string") failureSummary = fd.error_message;
		if (typeof fd.logs_url === "string") evidenceLinks.push(fd.logs_url);
	} else if (typeof record.reason === "string") {
		failureSummary = record.reason;
	} else if (typeof record.error_message === "string") {
		failureSummary = record.error_message;
	}

	if (!eventId || eventId === "") {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed CI event: missing event or run identifier");
	}

	const branchStr = branch ? ` on branch '${branch}'` : "";
	const revStr = revision ? ` (${revision.slice(0, 7)})` : "";
	const detailStr = failureSummary ? `: ${failureSummary}` : "";
	const objective = `Fix failing CI workflow '${workflowName}'${branchStr} in ${repository}${revStr}${detailStr}`;

	const expectedEvidence = evidenceLinks.length > 0 ? evidenceLinks : ["ci-failure-logs", "verification-test-run"];

	const priority: NormalizedTaskIntake["priority"] = branch === "main" || branch === "master" ? "urgent" : "high";

	return {
		objective,
		constraints: {
			repository,
			...(revision ? { revision } : {}),
			...(branch ? { branch } : {}),
		},
		source: {
			system: "ci",
			eventId,
			eventType,
		},
		expectedEvidence,
		priority,
	};
}

/**
 * Formats a verified task DeliveryOutcome back outward into a CI status check and comment body.
 *
 * Emits outcomes plus evidence outward; never emits bare chat text.
 */
export function formatCIDelivery(outcome: DeliveryOutcome): {
	statusContext: string;
	state: "success" | "failure" | "pending";
	description: string;
	commentBody: string;
} {
	const state: "success" | "failure" | "pending" =
		outcome.status === "completed" ? "success" : outcome.status === "needs-approval" ? "pending" : "failure";

	const statusContext = "engineering-runtime/ci";

	const description = outcome.summary.length > 140 ? `${outcome.summary.slice(0, 137)}...` : outcome.summary;

	const evidenceSection =
		outcome.evidenceLinks.length > 0
			? outcome.evidenceLinks.map((link) => `- [${link.label}](${link.ref})`).join("\n")
			: "- _No external evidence links provided_";

	const metricsSection = outcome.metrics
		? `\n\n#### Execution Metrics\n- Wall time: ${outcome.metrics.wallTimeMs ?? 0}ms\n- Tool calls: ${outcome.metrics.toolCalls ?? 0}`
		: "";

	const commentBody = [
		`### 🤖 Engineering Runtime CI Delivery`,
		``,
		`- **Task ID**: \`${outcome.taskId}\``,
		`- **Status**: **\`${outcome.status.toUpperCase()}\`**`,
		``,
		`#### Summary`,
		`${outcome.summary}`,
		``,
		`#### Evidenced Delivery`,
		`${evidenceSection}`,
		metricsSection,
	]
		.join("\n")
		.trim();

	return {
		statusContext,
		state,
		description,
		commentBody,
	};
}
