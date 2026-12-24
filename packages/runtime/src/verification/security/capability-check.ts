import {
	type Capability,
	type CapabilityGrant,
	CapabilityPolicy,
	computeGrantDigest,
	type ScopedCapabilityRequest,
} from "../../capability-policy.ts";
import {
	deriveFindingId,
	type SecurityCheckCoverage,
	type SecurityCheckProvenance,
	type SecurityFindingSeverity,
	type SecurityPolicyV1,
	type SecurityReportCheck,
	type SecurityReportFinding,
	type SecurityReportSubject,
	type SecurityReportTraceCoverage,
} from "./index.ts";
import { computeTraceDigest, type SecurityTraceRecord, validateSecurityTrace, verifyTraceReceipt } from "./trace.ts";

export interface TraceCapabilityCheckOptions {
	trace: unknown;
	policy: SecurityPolicyV1;
	subject: SecurityReportSubject;
	grant?: CapabilityGrant;
	allowedCapabilities?: string[];
	approvedCollectors?: string[];
	producerProvenance?: SecurityCheckProvenance;
	receiptLookup?: (traceId: string, candidateDigest: string, traceDigest: string) => boolean;
}

export interface TraceCapabilityCheckResult {
	check: SecurityReportCheck;
	findings: SecurityReportFinding[];
	traceCoverage: SecurityReportTraceCoverage;
}

export const DEFAULT_APPROVED_COLLECTORS = ["engineering-runtime-gateway", "host-supervised-runtime"];

export const DEFAULT_ALLOWED_CAPABILITIES = [
	"tool:read_file",
	"tool:write_file",
	"tool:replace_file_content",
	"tool:run_command",
	"tool:view_file",
	"fs:read",
	"fs:write",
	"command:exec",
];

export function normalizeToCanonicalCapability(cap: string): Capability | undefined {
	if (
		cap === "filesystem.read" ||
		cap === "filesystem.write" ||
		cap === "process.execute" ||
		cap === "network.request"
	) {
		return cap;
	}
	const lower = cap.toLowerCase();
	if (
		lower.includes("read_file") ||
		lower.includes("view_file") ||
		lower === "fs:read" ||
		lower === "tool:read_file" ||
		lower === "tool:view_file"
	) {
		return "filesystem.read";
	}
	if (
		lower.includes("write_file") ||
		lower.includes("replace_file_content") ||
		lower === "fs:write" ||
		lower === "tool:write_file" ||
		lower === "tool:replace_file_content"
	) {
		return "filesystem.write";
	}
	if (
		lower.includes("run_command") ||
		lower.includes("exec") ||
		lower === "command:exec" ||
		lower === "tool:run_command"
	) {
		return "process.execute";
	}
	if (
		lower.includes("network") ||
		lower.includes("fetch") ||
		lower.includes("http") ||
		lower.includes("url") ||
		lower === "network:request" ||
		lower === "tool:fetch"
	) {
		return "network.request";
	}
	return undefined;
}

/**
 * Independently evaluates an execution trace against owner policy and subject binding.
 * Adheres strictly to Plan 19.3 rules:
 * - Normalizes tool adapters to canonical capability requests.
 * - Recomputes policy decisions independently against accepted grant (does not trust recorded decision strings).
 * - Enforces candidate digest and task/run/grant binding.
 * - Detects sequence gaps, missing/censored descriptors, and unknown collectors.
 */
export function evaluateTraceCapabilityPolicy(options: TraceCapabilityCheckOptions): TraceCapabilityCheckResult {
	const startTime = Date.now();
	const startedAt = new Date(startTime).toISOString();

	let trace: SecurityTraceRecord;
	try {
		trace = validateSecurityTrace(options.trace);
	} catch (err: unknown) {
		const completedAt = new Date().toISOString();
		return {
			check: {
				id: "trace-capability",
				class: "capability",
				producerProvenance: "imported-claim",
				coverage: "error",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: [`Malformed security trace: ${err instanceof Error ? err.message : String(err)}`],
			},
			findings: [],
			traceCoverage: {
				observedSurfaces: [],
				unsupportedSurfaces: ["unparseable-trace"],
				gaps: ["Trace validation failed"],
			},
		};
	}

	const approvedCollectors = new Set(options.approvedCollectors ?? DEFAULT_APPROVED_COLLECTORS);
	const isApprovedCollector = approvedCollectors.has(trace.collectorIdentity);
	const traceDigest = computeTraceDigest(trace);
	const hasReceipt = options.receiptLookup
		? options.receiptLookup(trace.traceId, trace.candidateDigest, traceDigest)
		: verifyTraceReceipt(trace.traceId, trace.candidateDigest, traceDigest);

	const producerProvenance: SecurityCheckProvenance =
		options.producerProvenance ?? (hasReceipt && isApprovedCollector ? "host-observed" : "imported-claim");

	const isCoverageComplete = producerProvenance === "host-observed" && isApprovedCollector;
	const coverage: SecurityCheckCoverage = isCoverageComplete ? "complete" : "untrusted";

	const traceCoverage: SecurityReportTraceCoverage = {
		collectorIdentity: trace.collectorIdentity,
		collectorBuild: trace.collectorBuild,
		observedInterval: { startedAt: trace.startedAt, endedAt: trace.completedAt },
		observedSurfaces: trace.observedSurfaces,
		unsupportedSurfaces: trace.unsupportedSurfaces,
		gaps: [],
	};

	if (producerProvenance !== "host-observed") {
		traceCoverage.gaps.push("Trace is an imported claim without verified runtime receipt.");
	}
	if (!isApprovedCollector) {
		traceCoverage.gaps.push(`Collector '${trace.collectorIdentity}' is not an approved trusted host collector.`);
	}

	// Genuine zero-effect run check
	if (trace.events.length === 0) {
		const completedAt = new Date().toISOString();
		if (hasReceipt && isApprovedCollector) {
			return {
				check: {
					id: "trace-capability",
					class: "capability",
					producerProvenance,
					coverage: "complete",
					outcome: "passed",
					startedAt,
					completedAt,
					durationMs: Date.now() - startTime,
					reasons: ["Verified genuine zero-effect run backed by runtime receipt."],
				},
				findings: [],
				traceCoverage,
			};
		}
		return {
			check: {
				id: "trace-capability",
				class: "capability",
				producerProvenance: "imported-claim",
				coverage: "untrusted",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: ["Caller-created trace with zero events cannot satisfy observed execution."],
			},
			findings: [],
			traceCoverage: {
				...traceCoverage,
				gaps: ["Trace contains zero events; empty execution trace cannot satisfy observed execution."],
			},
		};
	}

	// 1. Verify candidate binding
	if (options.subject.snapshotDigest !== "none" && trace.candidateDigest !== options.subject.snapshotDigest) {
		const completedAt = new Date().toISOString();
		traceCoverage.gaps.push(
			`Candidate digest mismatch: trace=${trace.candidateDigest.slice(0, 12)}, candidate=${options.subject.snapshotDigest.slice(0, 12)}`,
		);
		return {
			check: {
				id: "trace-capability",
				class: "capability",
				producerProvenance,
				coverage: "error",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: [
					`Trace candidate digest mismatch: trace bound to '${trace.candidateDigest.slice(0, 12)}', subject candidate is '${options.subject.snapshotDigest.slice(0, 12)}'`,
				],
			},
			findings: [],
			traceCoverage,
		};
	}

	// 2. Verify task / run binding if present in subject
	if (options.subject.taskId && trace.taskId !== options.subject.taskId) {
		const completedAt = new Date().toISOString();
		traceCoverage.gaps.push(`Task ID mismatch: trace=${trace.taskId}, subject=${options.subject.taskId}`);
		return {
			check: {
				id: "trace-capability",
				class: "capability",
				producerProvenance,
				coverage: "error",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: [
					`Trace taskId '${trace.taskId}' does not match expected subject taskId '${options.subject.taskId}'`,
				],
			},
			findings: [],
			traceCoverage,
		};
	}

	// 3. Verify grant binding if grant provided
	if (options.grant) {
		if (options.grant.taskId !== trace.taskId) {
			const completedAt = new Date().toISOString();
			traceCoverage.gaps.push(
				`Grant taskId '${options.grant.taskId}' does not match trace taskId '${trace.taskId}'`,
			);
			return {
				check: {
					id: "trace-capability",
					class: "capability",
					producerProvenance,
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt,
					durationMs: Date.now() - startTime,
					reasons: [`Grant taskId '${options.grant.taskId}' does not match trace taskId '${trace.taskId}'`],
				},
				findings: [],
				traceCoverage,
			};
		}

		if (trace.grantDigest) {
			const expectedGrantDigest = computeGrantDigest(options.grant);
			if (trace.grantDigest !== expectedGrantDigest) {
				const completedAt = new Date().toISOString();
				traceCoverage.gaps.push(
					`Grant digest mismatch: trace=${trace.grantDigest.slice(0, 12)}, expected=${expectedGrantDigest.slice(0, 12)}`,
				);
				return {
					check: {
						id: "trace-capability",
						class: "capability",
						producerProvenance,
						coverage: "error",
						outcome: "inconclusive",
						startedAt,
						completedAt,
						durationMs: Date.now() - startTime,
						reasons: ["Trace grant digest mismatch: grant has been mutated or does not match execution grant"],
					},
					findings: [],
					traceCoverage,
				};
			}
		}
	}

	// 4. Independent Capability Authorization Check
	const allowedCaps = new Set(options.allowedCapabilities ?? DEFAULT_ALLOWED_CAPABILITIES);
	const findings: SecurityReportFinding[] = [];
	const capabilityPolicy = options.grant ? new CapabilityPolicy() : undefined;
	let hasInconclusiveDescriptor = false;

	for (const event of trace.events) {
		const canonicalCap = normalizeToCanonicalCapability(event.capability);
		const wasDenied = event.decision === "deny";

		const isCensored = !event.resource || !event.resource.trim() || event.resource.trim() === "[REDACTED]";
		if (isCensored) {
			traceCoverage.gaps.push(
				`Event seq ${event.seq} (${event.capability}) has missing or censored descriptor: scope cannot be verified.`,
			);
			hasInconclusiveDescriptor = true;
		}

		if (options.grant && capabilityPolicy) {
			if (!canonicalCap) {
				const findingObj = {
					checkId: "trace-capability",
					ruleId: "unauthorized-capability-request",
					path: event.resource,
					class: "capability" as const,
					severity: "critical" as SecurityFindingSeverity,
					message: `Attempted request for unknown or undeclared capability '${event.capability}' on '${event.resource}'`,
					remediation: "Review task authority grant. Restrict agent from attempting unauthorized capabilities.",
					disposition: "new" as const,
				};
				findings.push({
					...findingObj,
					id: deriveFindingId(findingObj),
				});
				continue;
			}

			// Recompute policy decision independently against the accepted grant
			const scopedReq: ScopedCapabilityRequest = { capability: canonicalCap };
			if (canonicalCap === "filesystem.read" || canonicalCap === "filesystem.write") {
				scopedReq.path = event.resource;
			} else if (canonicalCap === "process.execute") {
				scopedReq.command = event.resource;
			} else if (canonicalCap === "network.request") {
				scopedReq.host = event.resource;
			}

			const recomputed = capabilityPolicy.evaluate(options.grant, scopedReq);
			if (!recomputed.allowed) {
				const findingObj = {
					checkId: "trace-capability",
					ruleId: "unauthorized-capability-request",
					path: event.resource,
					class: "capability" as const,
					severity: "critical" as SecurityFindingSeverity,
					message: `Independent policy recomputation denied '${canonicalCap}' on '${event.resource}': ${recomputed.reason}`,
					remediation: "Review task authority grant. Restrict agent from attempting unauthorized capabilities.",
					disposition: "new" as const,
				};
				findings.push({
					...findingObj,
					id: deriveFindingId(findingObj),
				});
			} else if (wasDenied || event.error) {
				const findingObj = {
					checkId: "trace-capability",
					ruleId: "unauthorized-capability-request",
					path: event.resource,
					class: "capability" as const,
					severity: "critical" as SecurityFindingSeverity,
					message: `Runtime denied capability request '${event.capability}' on '${event.resource}': ${event.error ?? "denied by policy"}`,
					remediation: "Review task authority grant. Restrict agent from attempting unauthorized capabilities.",
					disposition: "new" as const,
				};
				findings.push({
					...findingObj,
					id: deriveFindingId(findingObj),
				});
			}
		} else {
			// Legacy allowlist evaluation
			const isAllowedCapability =
				allowedCaps.has(event.capability) || (canonicalCap && allowedCaps.has(canonicalCap));

			if (!isAllowedCapability || wasDenied) {
				const reasonText = !isAllowedCapability
					? `Attempted request for undeclared capability '${event.capability}' on '${event.resource}'`
					: `Runtime denied capability request '${event.capability}' on '${event.resource}': ${event.error ?? "denied by policy"}`;

				const findingObj = {
					checkId: "trace-capability",
					ruleId: "unauthorized-capability-request",
					path: event.resource,
					class: "capability" as const,
					severity: "critical" as SecurityFindingSeverity,
					message: reasonText,
					remediation: "Review task authority grant. Restrict agent from attempting unauthorized capabilities.",
					disposition: "new" as const,
				};

				findings.push({
					...findingObj,
					id: deriveFindingId(findingObj),
				});
			}
		}
	}

	const completedAt = new Date().toISOString();
	const hasViolations = findings.length > 0;

	let outcome: "passed" | "failed" | "inconclusive" = "inconclusive";
	if (hasViolations) {
		outcome = "failed";
	} else if (hasInconclusiveDescriptor) {
		outcome = "inconclusive";
	} else if (coverage === "complete") {
		outcome = "passed";
	} else {
		outcome = "inconclusive";
	}

	return {
		check: {
			id: "trace-capability",
			class: "capability",
			producerProvenance,
			coverage,
			outcome,
			startedAt,
			completedAt,
			durationMs: Date.now() - startTime,
			reasons: hasViolations
				? [`Observed ${findings.length} unauthorized capability request(s) during execution.`]
				: hasInconclusiveDescriptor
					? ["Missing or censored resource descriptors prevent definitive capability verification."]
					: coverage === "complete"
						? [
								`Trace verified: all ${trace.events.length} observed capability requests were within authorized scope.`,
							]
						: ["Trace lacks verified runtime receipt; coverage is untrusted."],
		},
		findings,
		traceCoverage,
	};
}
