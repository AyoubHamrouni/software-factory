import type { ChangeReview, CheckOutcome, FactoryVerdict } from "./rules.ts";

export interface FactoryReport {
	schemaVersion: 1;
	runId: string;
	taskId: string;
	goal: string;
	verdict: FactoryVerdict;
	reasons: string[];
	repo: string;
	baseCommit: string;
	/** Absent when the agent left nothing that could be recorded. */
	commit?: string;
	branch?: string;
	store: string;
	checks: { before: CheckOutcome[]; after: CheckOutcome[]; control: CheckOutcome[] };
	changes: ChangeReview;
	agent: { kind: string; model?: string; claim?: string; toolCalls?: number; tokens?: number };
	startedAt: string;
	seconds: { total: number; agent: number };
}

/** One line without control characters: file names and check output can carry terminal commands. */
export function plainLine(text: string): string {
	return text.replace(/\p{Cc}+/gu, " ");
}

/** Text from the agent or a check, shown as text whatever it contains. */
function quote(text: string): string {
	return text
		.trim()
		.slice(0, 4000)
		.split("\n")
		.map((line) => `> ${plainLine(line).replace(/[<>`[\]|\\]/g, "\\$&")}`)
		.join("\n");
}

const code = (text: string) => `\`${plainLine(text).replaceAll("`", "?")}\``;

export function formatFactoryReport(report: FactoryReport): string {
	const { changes, agent, checks } = report;
	const lines = [
		`# ${report.verdict.toUpperCase()}: ${report.taskId}`,
		"",
		...report.reasons.map((reason) => `- ${reason}`),
		"",
		"## Goal",
		"",
		quote(report.goal),
		"",
		"## Checks",
		"",
		"| Check | Before the change | After the change | Base, run again |",
		"|---|---|---|---|",
		...checks.before.map((before) => {
			const result = (list: CheckOutcome[]) => list.find((check) => check.id === before.id)?.result ?? "not run";
			return `| ${before.id} | ${before.result} | ${result(checks.after)} | ${result(checks.control)} |`;
		}),
		"",
		"## Changed files",
		"",
		...(changes.changed.length === 0 ? ["None."] : []),
		...changes.changed.map(({ path, status }) => {
			const notes = [
				...(changes.outOfScope.includes(path) ? ["outside the allowed paths"] : []),
				...(changes.protectedTouched.includes(path) ? ["test or build configuration: review it"] : []),
				...(changes.newTests.includes(path) ? ["new test"] : []),
			];
			return `- ${status} ${code(path)}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
		}),
		"",
		"## What the agent says",
		"",
		"This is a claim. It had no part in the verdict.",
		"",
		agent.claim?.trim() ? quote(agent.claim) : "Nothing.",
		"",
		"## Run",
		"",
		`- Base: ${code(report.baseCommit)} in ${code(report.repo)}`,
		`- Agent: ${agent.kind}${agent.model ? `, ${agent.model}` : ""}, ${agent.toolCalls ?? "unknown"} tool calls, ${agent.tokens ?? "unknown"} tokens`,
		`- Time: ${report.seconds.total} s, of which the agent ${report.seconds.agent} s`,
		"- The proof covers the declared checks only. Read the diff before you use the change.",
	];
	if (report.commit && report.branch) {
		lines.push(
			"",
			"## Get the change",
			"",
			"```bash",
			`git -C ${shellQuote(report.repo)} fetch ${shellQuote(report.store)} ${report.branch}:${report.branch}`,
			"```",
		);
	}
	return `${lines.join("\n")}\n`;
}

function shellQuote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}
