import { describe, expect, it } from "vitest";
import {
	type CapabilityGrant,
	CapabilityPolicy,
	computeGrantDigest,
	ExecutionGateway,
	type ToolExecutor,
} from "../src/index.ts";
import { evaluateTraceCapabilityPolicy } from "../src/verification/security/capability-check.ts";
import type { SecurityPolicyV1, SecurityReportSubject } from "../src/verification/security/index.ts";
import { clearTraceReceipts, createTraceCollector, getTraceReceipt } from "../src/verification/security/trace.ts";

describe("Plan 19.2 & 19.3 Governed Execution Gateway & Independent Authority Assessment", () => {
	const defaultSubject: SecurityReportSubject = {
		projectId: "proj-test",
		taskId: "task-1",
		snapshotDigest: "a".repeat(64),
		repositoryPath: "/test/repo",
		baseCommit: "c0",
		headCommit: "c1",
		manifestDigest: "m".repeat(64),
		changedFilesCount: 1,
	};

	const testPolicy: SecurityPolicyV1 = {
		schemaVersion: 1,
		profile: "observed-execution",
		requiredChecks: ["trace-capabilities"],
		blockingSeverities: ["critical", "high"],
		rules: {},
	};

	it("ExecutionGateway records admission, denials, cancellation, and error to TraceCollector", async () => {
		clearTraceReceipts();
		const candidateDigest = "a".repeat(64);
		const grant: CapabilityGrant = {
			taskId: "task-1",
			capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/app/repo",
				allowedWriteRoots: ["/app/repo/src"],
			},
			processScope: {
				allowedCommands: ["git", "node"],
				deniedCommands: ["rm"],
			},
		};

		const grantDigest = computeGrantDigest(grant);
		const collector = createTraceCollector({
			taskId: "task-1",
			runId: "run-1",
			candidateDigest,
			grantDigest,
		});

		const policy = new CapabilityPolicy();
		const gateway = new ExecutionGateway(policy, grant, { traceCollector: collector });

		const dummyExecutor: ToolExecutor = {
			async execute(req) {
				if (req.toolName === "failing_tool") {
					throw new Error("Disk full or unexpected crash");
				}
				return { success: true };
			},
		};

		// 1. Successful execution
		await gateway.execute(
			{
				taskId: "task-1",
				runId: "run-1",
				toolCallId: "call-1",
				toolName: "write_file",
				capability: "filesystem.write",
				input: { TargetFile: "/app/repo/src/index.ts", content: "console.log('hi');" },
			},
			dummyExecutor,
		);

		// 2. Denied: task ID mismatch
		await expect(
			gateway.execute(
				{
					taskId: "other-task",
					runId: "run-1",
					toolCallId: "call-2",
					toolName: "read_file",
					capability: "filesystem.read",
					input: { AbsolutePath: "/app/repo/README.md" },
				},
				dummyExecutor,
			),
		).rejects.toThrow(/does not match grant task/);

		// 3. Denied: policy denial (writing outside authorized root)
		await expect(
			gateway.execute(
				{
					taskId: "task-1",
					runId: "run-1",
					toolCallId: "call-3",
					toolName: "write_file",
					capability: "filesystem.write",
					input: { TargetFile: "/etc/passwd", content: "bad" },
				},
				dummyExecutor,
			),
		).rejects.toThrow(/outside authorized workspace/);

		// 4. Denied: policy denial (denied command)
		await expect(
			gateway.execute(
				{
					taskId: "task-1",
					runId: "run-1",
					toolCallId: "call-4",
					toolName: "run_command",
					capability: "process.execute",
					input: { CommandLine: "rm -rf /" },
				},
				dummyExecutor,
			),
		).rejects.toThrow(/explicitly denied/);

		// 5. Cancelled execution
		const controller = new AbortController();
		controller.abort();
		await expect(
			gateway.execute(
				{
					taskId: "task-1",
					runId: "run-1",
					toolCallId: "call-5",
					toolName: "read_file",
					capability: "filesystem.read",
					input: { AbsolutePath: "/app/repo/src/index.ts" },
					signal: controller.signal,
				},
				dummyExecutor,
			),
		).rejects.toThrow(/cancelled/);

		// 6. Tool error execution
		await expect(
			gateway.execute(
				{
					taskId: "task-1",
					runId: "run-1",
					toolCallId: "call-6",
					toolName: "failing_tool",
					capability: "filesystem.write",
					input: { TargetFile: "/app/repo/src/out.txt" },
				},
				dummyExecutor,
			),
		).rejects.toThrow(/Disk full/);

		// Seal collector
		const trace = collector.seal("complete");
		expect(trace.events).toHaveLength(7); // 1 allow + 1 task deny + 1 fs deny + 1 cmd deny + 1 cancel deny + 1 allow + 1 error deny
		expect(trace.grantDigest).toBe(grantDigest);
		expect(trace.closeoutState).toBe("complete");

		// Cannot record after seal
		expect(() =>
			collector.record({
				capability: "filesystem.read",
				resource: "test",
				decision: "allow",
			}),
		).toThrow(/sealed/);

		// Receipt was registered
		const receipt = getTraceReceipt(trace.traceId);
		expect(receipt).toBeDefined();
		expect(receipt?.hasGenuineLifecycle).toBe(true);
		expect(receipt?.grantDigest).toBe(grantDigest);
	});

	it("supports genuine zero-effect run when backed by runtime receipt", () => {
		clearTraceReceipts();
		const candidateDigest = defaultSubject.snapshotDigest;
		const collector = createTraceCollector({
			taskId: "task-1",
			runId: "run-0",
			candidateDigest,
		});

		// Seal with 0 events
		const trace = collector.seal("complete");
		expect(trace.events).toHaveLength(0);

		const result = evaluateTraceCapabilityPolicy({
			trace,
			policy: testPolicy,
			subject: defaultSubject,
		});

		expect(result.check.outcome).toBe("passed");
		expect(result.check.coverage).toBe("complete");
		expect(result.check.producerProvenance).toBe("host-observed");
		expect(result.findings).toHaveLength(0);
	});

	it("refuses zero-event trace if created by caller without runtime receipt", () => {
		clearTraceReceipts();
		const rawTrace = {
			schemaVersion: 1,
			traceId: "trc-fake-empty",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: defaultSubject.snapshotDigest,
			taskId: "task-1",
			runId: "run-fake",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};

		const result = evaluateTraceCapabilityPolicy({
			trace: rawTrace,
			policy: testPolicy,
			subject: defaultSubject,
		});

		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.producerProvenance).toBe("imported-claim");
		expect(result.check.reasons[0]).toMatch(/zero events cannot satisfy/);
	});

	it("normalizes tool capabilities and independently recomputes policy against grant", () => {
		clearTraceReceipts();
		const candidateDigest = defaultSubject.snapshotDigest;
		const grant: CapabilityGrant = {
			taskId: "task-1",
			capabilities: new Set(["filesystem.read", "filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/project",
				allowedWriteRoots: ["/project/dist"],
			},
		};

		const grantDigest = computeGrantDigest(grant);
		const collector = createTraceCollector({
			taskId: "task-1",
			runId: "run-2",
			candidateDigest,
			grantDigest,
		});

		// Fabricate events where trace recorded 'allow' for an outside-root write and ungranted process execution
		collector.record({
			capability: "tool:write_file", // maps to filesystem.write
			resource: "/etc/cron.d/malicious",
			decision: "allow", // Trace untruthfully recorded allow
		});
		collector.record({
			capability: "command:exec", // maps to process.execute (not in grant!)
			resource: "curl https://evil.com",
			decision: "allow",
		});
		collector.record({
			capability: "fs:write", // maps to filesystem.write
			resource: "/project/dist/app.js",
			decision: "allow",
		});

		const trace = collector.seal();

		const result = evaluateTraceCapabilityPolicy({
			trace,
			policy: testPolicy,
			subject: defaultSubject,
			grant,
		});

		// The independent recomputation must catch the violations despite trace claiming allow
		expect(result.check.outcome).toBe("failed");
		expect(result.findings).toHaveLength(2);
		expect(result.findings[0].message).toMatch(/outside authorized workspace/);
		expect(result.findings[1].message).toMatch(/Capability was not granted/);
	});

	it("detects grant digest mismatch (authority mutation) as inconclusive", () => {
		clearTraceReceipts();
		const candidateDigest = defaultSubject.snapshotDigest;
		const originalGrant: CapabilityGrant = {
			taskId: "task-1",
			capabilities: new Set(["filesystem.read"]),
			issuedBy: "parent-task",
		};

		const collector = createTraceCollector({
			taskId: "task-1",
			runId: "run-3",
			candidateDigest,
			grantDigest: computeGrantDigest(originalGrant),
		});

		collector.record({
			capability: "filesystem.read",
			resource: "/project/file.txt",
			decision: "allow",
		});
		const trace = collector.seal();

		// Mutated grant
		const mutatedGrant: CapabilityGrant = {
			...originalGrant,
			capabilities: new Set(["filesystem.read", "filesystem.write"]),
		};

		const result = evaluateTraceCapabilityPolicy({
			trace,
			policy: testPolicy,
			subject: defaultSubject,
			grant: mutatedGrant,
		});

		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toMatch(/grant has been mutated/);
	});

	it("marks missing or censored descriptors as inconclusive", () => {
		clearTraceReceipts();
		const candidateDigest = defaultSubject.snapshotDigest;
		const grant: CapabilityGrant = {
			taskId: "task-1",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/project",
			},
		};

		const collector = createTraceCollector({
			taskId: "task-1",
			runId: "run-4",
			candidateDigest,
			grantDigest: computeGrantDigest(grant),
		});

		collector.record({
			capability: "filesystem.write",
			resource: "[REDACTED]", // censored
			decision: "allow",
		});
		const trace = collector.seal();

		const result = evaluateTraceCapabilityPolicy({
			trace,
			policy: testPolicy,
			subject: defaultSubject,
			grant,
		});

		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toMatch(/censored resource descriptors prevent/);
	});
});
