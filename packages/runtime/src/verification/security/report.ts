import { createHash, randomUUID } from "node:crypto";
import { redactSecretsText } from "../../project/delivery.ts";
import type {
	SecurityFindingSeverity,
	SecurityPolicyV1,
	SecurityReportCheck,
	SecurityReportEnvironment,
	SecurityReportFinding,
	SecurityReportSubject,
	SecurityReportTraceCoverage,
	SecurityReportV1,
	SecurityReportVerdict,
} from "./types.ts";

export interface BuildSecurityReportOptions {
	subject: SecurityReportSubject;
	policy: SecurityPolicyV1;
	policyDigest: string;
	environment: SecurityReportEnvironment;
	checks: SecurityReportCheck[];
	findings: SecurityReportFinding[];
	traceCoverage?: SecurityReportTraceCoverage | null;
	limitations?: string[];
	runtimeBuild?: string;
}

/**
 * Derives a deterministic finding ID from non-secret metadata.
 */
export function deriveFindingId(finding: {
	checkId: string;
	ruleId: string;
	path: string;
	lineStart?: number;
	lineEnd?: number;
}): string {
	const text = `${finding.checkId}:${finding.ruleId}:${finding.path}:${finding.lineStart ?? 0}:${finding.lineEnd ?? 0}`;
	return `fnd-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/**
 * Evaluates checks, findings, and policy to produce a compliant SecurityReportV1.
 */
export function buildSecurityReport(options: BuildSecurityReportOptions): SecurityReportV1 {
	const reportId = `rep-sec-${randomUUID()}`;
	const createdAt = new Date().toISOString();
	const blockingSeverities = new Set<SecurityFindingSeverity>(
		options.policy.blockingSeverities ?? ["critical", "high", "medium"],
	);

	// Sanitize and derive IDs for all findings
	const sanitizedFindings: SecurityReportFinding[] = options.findings.map((f) => {
		const id = f.id || deriveFindingId(f);
		return {
			...f,
			id,
			message: redactSecretsText(f.message),
			remediation: f.remediation ? redactSecretsText(f.remediation) : undefined,
		};
	});

	// Evaluate verdict according to contract:
	// 1. Any blocking finding -> fail (even if other checks are incomplete)
	// 2. Any incomplete/missing/error/unsupported check -> inconclusive
	// 3. All required checks pass without blocking findings -> pass
	const blockingFindings = sanitizedFindings.filter(
		(f) => blockingSeverities.has(f.severity) && f.disposition === "new",
	);

	const reasons: string[] = [];
	let verdict: SecurityReportVerdict = "pass";

	if (blockingFindings.length > 0) {
		verdict = "fail";
		reasons.push(
			`Found ${blockingFindings.length} new blocking security finding(s) with severities in [${Array.from(blockingSeverities).join(", ")}]`,
		);
	}

	// 1. Explicit check failures and contradictory outputs
	for (const check of options.checks) {
		const checkBlockingFindings = blockingFindings.filter((f) => f.checkId === check.id);

		if (check.outcome === "failed") {
			verdict = "fail";
			if (checkBlockingFindings.length === 0) {
				const checkReasons = check.reasons.length > 0 ? check.reasons.join("; ") : "unspecified check failure";
				reasons.push(`Check '${check.id}' explicitly reported failed outcome: ${checkReasons}`);
			}
		}

		if (check.outcome === "passed" && checkBlockingFindings.length > 0) {
			verdict = "fail";
			reasons.push(
				`Contradictory output: check '${check.id}' reported passed outcome but emitted ${checkBlockingFindings.length} new blocking finding(s).`,
			);
		}

		if (check.outcome === "failed" && checkBlockingFindings.length === 0 && check.reasons.length === 0) {
			reasons.push(
				`Contradictory output: check '${check.id}' reported failed outcome without findings or explanatory reasons.`,
			);
		}

		// Provenance enforcement: imported claims cannot satisfy observed execution
		if (
			options.policy.profile === "observed-execution" &&
			check.id === "trace-capability" &&
			check.producerProvenance === "imported-claim"
		) {
			if (verdict !== "fail") verdict = "inconclusive";
			reasons.push(
				`Check '${check.id}' has untrusted provenance '${check.producerProvenance}'; cannot satisfy observed execution without verified runtime receipt.`,
			);
		}
	}

	// 2. Check required coverage
	const requiredChecks = new Set(options.policy.requiredChecks);
	const coveredCheckIds = new Set(options.checks.map((c) => c.id));

	for (const reqId of requiredChecks) {
		if (!coveredCheckIds.has(reqId)) {
			if (verdict !== "fail") verdict = "inconclusive";
			reasons.push(`Required check '${reqId}' was not executed or missing from checks array.`);
		}
	}

	for (const check of options.checks) {
		if (check.coverage !== "complete" || check.outcome === "inconclusive") {
			if (verdict !== "fail") verdict = "inconclusive";
			reasons.push(`Check '${check.id}' coverage incomplete: status=${check.coverage}, outcome=${check.outcome}`);
		}
	}

	if (verdict === "pass" && reasons.length === 0) {
		reasons.push("All required security checks passed with complete coverage and zero blocking findings.");
	}

	const limitations = options.limitations ?? [
		"Preview profile: scanning covers committed content diff only.",
		"No guarantee of total absence of unknown secrets or runtime network exfiltration.",
	];

	return {
		schemaVersion: 1,
		reportId,
		createdAt,
		runtimeBuild: options.runtimeBuild ?? "0.85.1-preview",
		verdict,
		reasons,
		limitations,
		subject: options.subject,
		policy: {
			profile: options.policy.profile,
			schemaVersion: 1,
			policyDigest: options.policyDigest,
			requiredChecks: options.policy.requiredChecks,
			blockingSeverities: options.policy.blockingSeverities ?? ["critical", "high", "medium"],
			rulePackDigests: options.policy.rules?.rulesDigest ? { gitleaks: options.policy.rules.rulesDigest } : {},
		},
		environment: options.environment,
		checks: options.checks,
		findings: sanitizedFindings,
		traceCoverage: options.traceCoverage ?? null,
	};
}

/**
 * Formats a SecurityReportV1 into a readable markdown report.
 */
export function formatSecurityReportMarkdown(report: SecurityReportV1): string {
	const icon = report.verdict === "pass" ? "PASSED" : report.verdict === "fail" ? "FAILED" : "INCONCLUSIVE";
	const lines = [
		`# Security Verification Report — ${icon}`,
		"",
		`- **Report ID:** \`${report.reportId}\``,
		`- **Created At:** ${report.createdAt}`,
		`- **Profile:** \`${report.policy.profile}\``,
		`- **Verdict:** **${report.verdict.toUpperCase()}**`,
		`- **Base Commit:** \`${report.subject.baseCommit.slice(0, 8)}\``,
		`- **Head Commit:** \`${report.subject.headCommit.slice(0, 8)}\``,
		`- **Changed Files:** ${report.subject.changedFilesCount}`,
		"",
		"## Verdict Reasons",
		...report.reasons.map((r) => `- ${r}`),
		"",
		"## Checks Summary",
		"| Check ID | Class | Provenance | Coverage | Outcome | Duration |",
		"|---|---|---|---|---|---|",
		...report.checks.map(
			(c) =>
				`| \`${c.id}\` | ${c.class} | ${c.producerProvenance} | ${c.coverage} | ${c.outcome} | ${c.durationMs}ms |`,
		),
		"",
	];

	if (report.findings.length > 0) {
		lines.push(
			"## Findings",
			"| ID | Rule | Severity | File | Line | Message | Disposition |",
			"|---|---|---|---|---|---|---|",
			...report.findings.map(
				(f) =>
					`| \`${f.id}\` | \`${f.ruleId}\` | **${f.severity.toUpperCase()}** | \`${f.path}\` | ${f.lineStart ?? "—"} | ${f.message} | ${f.disposition} |`,
			),
			"",
		);
	} else {
		lines.push("## Findings", "", "_No security findings detected._", "");
	}

	lines.push("## Limitations and Scope", ...report.limitations.map((l) => `- ${l}`), "");

	return lines.join("\n");
}

export class SecurityReportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityReportError";
	}
}

const VALID_VERDICTS = new Set(["pass", "fail", "inconclusive"]);
const VALID_PROFILES = new Set(["preview-secrets", "diff-only", "observed-execution"]);

/**
 * Validates and normalizes an untrusted or imported security report object.
 */
export function validateSecurityReport(raw: unknown): SecurityReportV1 {
	if (!raw || typeof raw !== "object") {
		throw new SecurityReportError("Report must be a non-null object");
	}
	const r = raw as Record<string, unknown>;
	if (r.schemaVersion !== 1) {
		throw new SecurityReportError(`Unsupported schemaVersion: expected 1, got ${r.schemaVersion}`);
	}
	if (typeof r.reportId !== "string" || !r.reportId.trim()) {
		throw new SecurityReportError("Report must declare a non-empty reportId");
	}
	if (typeof r.createdAt !== "string" || !r.createdAt.trim()) {
		throw new SecurityReportError("Report must declare a non-empty createdAt timestamp");
	}
	if (typeof r.verdict !== "string" || !VALID_VERDICTS.has(r.verdict)) {
		throw new SecurityReportError(`Invalid report verdict: ${r.verdict}`);
	}
	if (!r.subject || typeof r.subject !== "object") {
		throw new SecurityReportError("Report subject must be a valid object");
	}
	const s = r.subject as Record<string, unknown>;
	if (typeof s.repositoryPath !== "string" || typeof s.baseCommit !== "string" || typeof s.headCommit !== "string") {
		throw new SecurityReportError("Report subject missing required repository or commit metadata");
	}
	if (!r.policy || typeof r.policy !== "object") {
		throw new SecurityReportError("Report policy must be a valid object");
	}
	const p = r.policy as Record<string, unknown>;
	if (typeof p.profile !== "string" || !VALID_PROFILES.has(p.profile)) {
		throw new SecurityReportError(`Invalid report policy profile: ${p.profile}`);
	}
	if (!Array.isArray(r.checks)) {
		throw new SecurityReportError("Report checks must be an array");
	}
	for (const check of r.checks) {
		if (!check || typeof check !== "object") {
			throw new SecurityReportError("Each entry in checks must be an object");
		}
		const c = check as Record<string, unknown>;
		if (typeof c.id !== "string" || typeof c.class !== "string" || typeof c.outcome !== "string") {
			throw new SecurityReportError("Check entry missing required id, class, or outcome");
		}
	}
	if (!Array.isArray(r.findings)) {
		throw new SecurityReportError("Report findings must be an array");
	}
	for (const finding of r.findings) {
		if (!finding || typeof finding !== "object") {
			throw new SecurityReportError("Each entry in findings must be an object");
		}
		const f = finding as Record<string, unknown>;
		if (
			typeof f.id !== "string" ||
			typeof f.checkId !== "string" ||
			typeof f.ruleId !== "string" ||
			typeof f.severity !== "string"
		) {
			throw new SecurityReportError("Finding entry missing required id, checkId, ruleId, or severity");
		}
	}
	if (!Array.isArray(r.limitations)) {
		throw new SecurityReportError("Report limitations must be an array");
	}
	if (!Array.isArray(r.reasons)) {
		throw new SecurityReportError("Report reasons must be an array");
	}

	return raw as SecurityReportV1;
}
