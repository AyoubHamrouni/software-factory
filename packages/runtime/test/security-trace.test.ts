import { describe, expect, it } from "vitest";
import {
	computeTraceDigest,
	createTraceCollector,
	SecurityTraceError,
	validateSecurityTrace,
} from "../src/verification/security/trace.ts";

describe("Security Trace Validation and Collection", () => {
	const validTrace = {
		schemaVersion: 1,
		traceId: "trc-001",
		collectorIdentity: "engineering-runtime-gateway",
		collectorBuild: "0.85.1",
		candidateDigest: "a".repeat(64),
		taskId: "task-101",
		runId: "run-202",
		observedSurfaces: ["gateway", "fs"],
		unsupportedSurfaces: ["shell-internals"],
		events: [
			{
				seq: 1,
				timestamp: new Date().toISOString(),
				surface: "gateway",
				capability: "fs:read",
				resource: "package.json",
				decision: "allow",
			},
			{
				seq: 2,
				timestamp: new Date().toISOString(),
				surface: "gateway",
				capability: "command:exec",
				resource: "npm test",
				decision: "allow",
			},
		],
		startedAt: new Date().toISOString(),
		completedAt: new Date().toISOString(),
	};

	it("validates a compliant security trace record", () => {
		const result = validateSecurityTrace(validTrace);
		expect(result.schemaVersion).toBe(1);
		expect(result.traceId).toBe("trc-001");
		expect(result.events.length).toBe(2);
		expect(result.events[0].seq).toBe(1);
		expect(result.events[1].seq).toBe(2);
	});

	it("rejects non-object or null input", () => {
		expect(() => validateSecurityTrace(null)).toThrow(SecurityTraceError);
		expect(() => validateSecurityTrace("not an object")).toThrow(SecurityTraceError);
	});

	it("rejects unsupported schemaVersion", () => {
		expect(() => validateSecurityTrace({ ...validTrace, schemaVersion: 2 })).toThrow(
			/Unsupported trace schemaVersion/,
		);
	});

	it("rejects non-monotonic sequence numbers (gaps or decreasing)", () => {
		const nonMonotonic = {
			...validTrace,
			events: [
				{
					seq: 2,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "fs:read",
					resource: "a.ts",
					decision: "allow",
				},
				{
					seq: 1, // Decreasing!
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "fs:write",
					resource: "b.ts",
					decision: "allow",
				},
			],
		};
		expect(() => validateSecurityTrace(nonMonotonic)).toThrow(/Non-monotonic sequence number/);
	});

	it("rejects duplicate sequence numbers", () => {
		const duplicateSeq = {
			...validTrace,
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "fs:read",
					resource: "a.ts",
					decision: "allow",
				},
				{
					seq: 1, // Duplicate!
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "fs:write",
					resource: "b.ts",
					decision: "allow",
				},
			],
		};
		expect(() => validateSecurityTrace(duplicateSeq)).toThrow(/Non-monotonic sequence number/);
	});

	it("redacts raw secrets in resource descriptors and error messages", () => {
		const secret = "AKIAIOSFODNN7EXAMPLE";
		const traceWithSecret = {
			...validTrace,
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "command:exec",
					resource: `deploy --key=${secret}`,
					decision: "allow",
					error: `Failed with token ${secret}`,
				},
			],
		};
		const normalized = validateSecurityTrace(traceWithSecret);
		expect(normalized.events[0].resource).not.toContain(secret);
		expect(normalized.events[0].resource).toContain("[REDACTED");
		expect(normalized.events[0].error).not.toContain(secret);
		expect(normalized.events[0].error).toContain("[REDACTED");
	});

	it("records events using createTraceCollector and seals monotonic record", () => {
		const collector = createTraceCollector({
			taskId: "task-abc",
			runId: "run-xyz",
			candidateDigest: "d".repeat(64),
		});

		collector.record({
			capability: "tool:read_file",
			resource: "src/index.ts",
			decision: "allow",
		});
		collector.record({
			capability: "tool:run_command",
			resource: "git status",
			decision: "allow",
		});

		const sealed = collector.seal();
		expect(sealed.events.length).toBe(2);
		expect(sealed.events[0].seq).toBe(1);
		expect(sealed.events[1].seq).toBe(2);
		expect(sealed.events[0].capability).toBe("tool:read_file");
		expect(sealed.events[1].capability).toBe("tool:run_command");
	});

	it("computes deterministic trace digest", () => {
		const trace1 = validateSecurityTrace(validTrace);
		const trace2 = validateSecurityTrace({ ...validTrace });
		expect(computeTraceDigest(trace1)).toBe(computeTraceDigest(trace2));
		expect(computeTraceDigest(trace1)).toMatch(/^[0-9a-f]{64}$/);
	});
});
