import { describe, expect, it } from "vitest";
import { evaluateTraceCapabilityPolicy } from "../src/verification/security/capability-check.ts";
import type { SecurityPolicyV1, SecurityReportSubject } from "../src/verification/security/types.ts";

describe("Security Trace Capability and Policy Check", () => {
	const mockSubject: SecurityReportSubject = {
		repositoryPath: "/mock/repo",
		baseCommit: "0123456789abcdef0123456789abcdef01234567",
		headCommit: "abcdef0123456789abcdef0123456789abcdef01",
		snapshotDigest: "a".repeat(64),
		manifestDigest: "b".repeat(64),
		changedFilesCount: 1,
		taskId: "task-100",
		runId: "run-200",
	};

	const mockPolicy: SecurityPolicyV1 = {
		schemaVersion: 1,
		profile: "observed-execution",
		requiredChecks: ["trace-capability"],
		blockingSeverities: ["critical", "high"],
	};

	const validTrace = {
		schemaVersion: 1,
		traceId: "trc-123",
		collectorIdentity: "engineering-runtime-gateway",
		collectorBuild: "0.85.1",
		candidateDigest: "a".repeat(64),
		taskId: "task-100",
		runId: "run-200",
		observedSurfaces: ["gateway"],
		unsupportedSurfaces: ["shell-internals"],
		events: [
			{
				seq: 1,
				timestamp: new Date().toISOString(),
				surface: "gateway",
				capability: "tool:read_file",
				resource: "src/main.ts",
				decision: "allow",
			},
			{
				seq: 2,
				timestamp: new Date().toISOString(),
				surface: "gateway",
				capability: "command:exec",
				resource: "npm run test",
				decision: "allow",
			},
		],
		startedAt: new Date().toISOString(),
		completedAt: new Date().toISOString(),
	};

	it("passes trace when legitimately host-observed and authorized by policy", () => {
		const result = evaluateTraceCapabilityPolicy({
			trace: validTrace,
			policy: mockPolicy,
			subject: mockSubject,
			producerProvenance: "host-observed",
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("passed");
		expect(result.check.producerProvenance).toBe("host-observed");
		expect(result.findings).toEqual([]);
		expect(result.traceCoverage.gaps).toEqual([]);
	});

	it("rejects caller-created JSON with approved collector name and zero events (Probe 1 regression)", () => {
		const emptyTrace = {
			...validTrace,
			events: [],
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: emptyTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.producerProvenance).toBe("imported-claim");
		expect(result.check.coverage).toBe("untrusted");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons.some((r) => r.includes("zero events"))).toBe(true);
	});

	it("marks caller-created JSON without runtime receipt as imported-claim and untrusted", () => {
		const result = evaluateTraceCapabilityPolicy({
			trace: validTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.producerProvenance).toBe("imported-claim");
		expect(result.check.coverage).toBe("untrusted");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.traceCoverage.gaps.some((g) => g.includes("imported claim"))).toBe(true);
	});

	it("fails when an unauthorized capability request was attempted", () => {
		const unauthorizedTrace = {
			...validTrace,
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "network:exfiltrate", // Not in allowed capabilities!
					resource: "https://evil.example.com",
					decision: "allow",
				},
			],
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: unauthorizedTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.outcome).toBe("failed");
		expect(result.findings.length).toBe(1);
		expect(result.findings[0].class).toBe("capability");
		expect(result.findings[0].ruleId).toBe("unauthorized-capability-request");
		expect(result.findings[0].message).toContain("network:exfiltrate");
	});

	it("fails even if runtime denied the request (attempted violation is blocking)", () => {
		const deniedTrace = {
			...validTrace,
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "tool:run_command",
					resource: "rm -rf /",
					decision: "deny", // Denied by runtime policy
					error: "Permission denied by host policy",
				},
			],
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: deniedTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		// Contract: Unauthorized attempted requests are blocking findings whether or not the runtime denied them
		expect(result.check.outcome).toBe("failed");
		expect(result.findings.length).toBe(1);
		expect(result.findings[0].message).toContain("Runtime denied capability request");
	});

	it("returns inconclusive when trace candidate digest does not match subject snapshot", () => {
		const mismatchedTrace = {
			...validTrace,
			candidateDigest: "f".repeat(64), // Mismatched candidate!
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: mismatchedTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.coverage).toBe("error");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("Trace candidate digest mismatch");
		expect(result.traceCoverage.gaps.length).toBeGreaterThan(0);
	});

	it("returns inconclusive when trace taskId does not match subject taskId", () => {
		const mismatchedTaskTrace = {
			...validTrace,
			taskId: "different-task",
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: mismatchedTaskTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.coverage).toBe("error");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("does not match expected subject taskId");
	});

	it("marks trace from unknown collector as 'untrusted' and 'imported-claim'", () => {
		const untrustedCollectorTrace = {
			...validTrace,
			collectorIdentity: "external-untrusted-agent",
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: untrustedCollectorTrace,
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.producerProvenance).toBe("imported-claim");
		expect(result.check.coverage).toBe("untrusted");
		expect(result.traceCoverage.gaps.some((g) => g.includes("not an approved"))).toBe(true);
	});

	it("returns inconclusive on malformed trace data", () => {
		const result = evaluateTraceCapabilityPolicy({
			trace: { schemaVersion: 99 },
			policy: mockPolicy,
			subject: mockSubject,
		});

		expect(result.check.coverage).toBe("error");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("Malformed security trace");
	});
});
