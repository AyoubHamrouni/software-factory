import type { DeliveryOutcome, NormalizedTaskIntake } from "./types.ts";

export interface NormalizeGitHubOptions {
	throwOnError?: boolean;
}

/**
 * Normalizes an external GitHub webhook payload (issue opened, PR opened/synchronize)
 * into a NormalizedTaskIntake.
 *
 * GitHub intake adapters are stateless edge translators: they hold no task state or database.
 */
export function normalizeGitHubEvent(payload: unknown, options: NormalizeGitHubOptions = {}): NormalizedTaskIntake {
	const shouldThrow = options.throwOnError !== false;

	if (!payload || typeof payload !== "object") {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed GitHub event: expected an object payload");
	}

	const record = payload as Record<string, unknown>;

	// 1. Repository
	let repository: string | undefined;
	let defaultBranch = "main";
	if (record.repository && typeof record.repository === "object") {
		const repoObj = record.repository as Record<string, unknown>;
		if (typeof repoObj.full_name === "string" && repoObj.full_name.trim()) {
			repository = repoObj.full_name.trim();
		} else if (typeof repoObj.name === "string" && repoObj.name.trim()) {
			repository = repoObj.name.trim();
		}
		if (typeof repoObj.default_branch === "string" && repoObj.default_branch.trim()) {
			defaultBranch = repoObj.default_branch.trim();
		}
	} else if (typeof record.repository === "string" && record.repository.trim()) {
		repository = record.repository.trim();
	}

	if (!repository) {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed GitHub event: missing repository information");
	}

	// 2. Issue or Pull Request
	let eventId: string | undefined;
	let eventType = "github_event";
	let title = "";
	let body = "";
	let branch: string | undefined = defaultBranch;
	let revision: string | undefined;
	const labels: string[] = [];

	if (record.issue && typeof record.issue === "object") {
		const issue = record.issue as Record<string, unknown>;
		eventId = String(issue.id ?? issue.number ?? "");
		eventType = typeof record.action === "string" ? `issues.${record.action}` : "issues";
		title = typeof issue.title === "string" ? issue.title.trim() : "";
		body = typeof issue.body === "string" ? issue.body.trim() : "";

		if (Array.isArray(issue.labels)) {
			for (const label of issue.labels) {
				if (typeof label === "string") {
					labels.push(label);
				} else if (
					label &&
					typeof label === "object" &&
					typeof (label as Record<string, unknown>).name === "string"
				) {
					labels.push((label as Record<string, unknown>).name as string);
				}
			}
		}
	} else if (record.pull_request && typeof record.pull_request === "object") {
		const pr = record.pull_request as Record<string, unknown>;
		eventId = String(pr.id ?? pr.number ?? "");
		eventType = typeof record.action === "string" ? `pull_request.${record.action}` : "pull_request";
		title = typeof pr.title === "string" ? pr.title.trim() : "";
		body = typeof pr.body === "string" ? pr.body.trim() : "";

		if (pr.head && typeof pr.head === "object") {
			const head = pr.head as Record<string, unknown>;
			if (typeof head.ref === "string") branch = head.ref;
			if (typeof head.sha === "string") revision = head.sha;
		}

		if (Array.isArray(pr.labels)) {
			for (const label of pr.labels) {
				if (typeof label === "string") {
					labels.push(label);
				} else if (
					label &&
					typeof label === "object" &&
					typeof (label as Record<string, unknown>).name === "string"
				) {
					labels.push((label as Record<string, unknown>).name as string);
				}
			}
		}
	} else if (record.id !== undefined || record.eventId !== undefined) {
		eventId = String(record.id ?? record.eventId);
		if (typeof record.eventType === "string") eventType = record.eventType;
		if (typeof record.title === "string") title = record.title;
		if (typeof record.body === "string") body = record.body;
		if (typeof record.branch === "string") branch = record.branch;
		if (typeof record.revision === "string") revision = record.revision;
	}

	if (!eventId || eventId === "") {
		if (!shouldThrow) return undefined as unknown as NormalizedTaskIntake;
		throw new Error("Malformed GitHub event: missing issue or pull request identifier");
	}

	const objective = title ? (body ? `${title}\n\n${body}` : title) : `GitHub task ${eventId} in ${repository}`;

	let priority: NormalizedTaskIntake["priority"] = "medium";
	const lowerLabels = labels.map((l) => l.toLowerCase());
	if (
		lowerLabels.some(
			(l) => l.includes("urgent") || l.includes("p0") || l.includes("critical") || l.includes("blocker"),
		)
	) {
		priority = "urgent";
	} else if (lowerLabels.some((l) => l.includes("high") || l.includes("p1"))) {
		priority = "high";
	} else if (lowerLabels.some((l) => l.includes("low") || l.includes("p3"))) {
		priority = "low";
	}

	return {
		objective,
		constraints: {
			repository,
			...(branch ? { branch } : {}),
			...(revision ? { revision } : {}),
		},
		source: {
			system: "github",
			eventId,
			eventType,
		},
		expectedEvidence: ["verification-test", "pr-diff"],
		priority,
	};
}

/**
 * Formats a verified task DeliveryOutcome back outward as a GitHub comment body and label.
 *
 * Evidenced delivery: links every evidence artifact, never bare chat text.
 */
export function formatGitHubDelivery(outcome: DeliveryOutcome): {
	commentBody: string;
	label?: string;
} {
	const label =
		outcome.status === "completed"
			? "engineering-runtime:completed"
			: outcome.status === "needs-approval"
				? "engineering-runtime:needs-approval"
				: "engineering-runtime:failed";

	const evidenceSection =
		outcome.evidenceLinks.length > 0
			? outcome.evidenceLinks.map((link) => `- [${link.label}](${link.ref})`).join("\n")
			: "- _No external evidence links provided_";

	const metricsSection = outcome.metrics
		? `\n\n#### Metrics\n- Wall time: ${outcome.metrics.wallTimeMs ?? 0}ms\n- Tool calls: ${outcome.metrics.toolCalls ?? 0}`
		: "";

	const commentBody = [
		`## 🤖 Engineering Runtime Delivery`,
		``,
		`**Task ID**: \`${outcome.taskId}\``,
		`**Status**: **\`${outcome.status}\`**`,
		``,
		`### Summary`,
		`${outcome.summary}`,
		``,
		`### Evidenced Delivery`,
		`${evidenceSection}`,
		metricsSection,
	]
		.join("\n")
		.trim();

	return {
		commentBody,
		label,
	};
}
