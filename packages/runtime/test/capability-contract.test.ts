import { describe, expect, it } from "vitest";
import {
	type Capability,
	type CapabilityAuditEvent,
	type CapabilityGrant,
	CapabilityPolicy,
	type FilesystemScope,
	type ProcessScope,
} from "../src/capability-policy.ts";
import { ExecutionGateway, type ExecutionRequest, type ToolExecutor } from "../src/execution.ts";

describe("CapabilityContract & ScopedCapabilityEvaluation", () => {
	it("denies filesystem.write outside workspace", () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-fs",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/workspace/project",
			},
		};

		const decision = policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "/etc/passwd",
		});

		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("outside authorized workspace and write roots");
	});

	it("denies filesystem.write with .. path traversal escaping workspace", () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-fs",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/workspace/project",
			},
		};

		const decision = policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "/workspace/project/../../etc/shadow",
		});

		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("outside authorized workspace and write roots");

		const relativeDecision = policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "../../secret.txt",
		});
		expect(relativeDecision.allowed).toBe(false);
	});

	it("allows filesystem.write inside workspace", () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-fs",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/workspace/project",
			},
		};

		const decision = policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "/workspace/project/src/index.ts",
		});

		expect(decision.allowed).toBe(true);
		expect(decision.reason).toBe("Granted by parent-task");

		// Also test relative path inside workspace
		const relativeDecision = policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "src/utils.ts",
		});
		expect(relativeDecision.allowed).toBe(true);
	});

	it("denies filesystem.read outside allowed roots", () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-read",
			capabilities: new Set(["filesystem.read"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/workspace/project",
				allowedReadRoots: ["/workspace/shared-lib"],
			},
		};

		// Outside both workspace and allowed read roots
		const outsideDecision = policy.evaluate(grant, {
			capability: "filesystem.read",
			path: "/home/user/.ssh/id_rsa",
		});
		expect(outsideDecision.allowed).toBe(false);
		expect(outsideDecision.reason).toContain("outside authorized workspace and read roots");

		// Inside allowedReadRoots
		const allowedExtraDecision = policy.evaluate(grant, {
			capability: "filesystem.read",
			path: "/workspace/shared-lib/package.json",
		});
		expect(allowedExtraDecision.allowed).toBe(true);
	});

	it("denies process.execute with denied command", () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-proc",
			capabilities: new Set(["process.execute"]),
			issuedBy: "parent-task",
			processScope: {
				deniedCommands: ["rm", "sudo", "shutdown"],
				allowedCommands: ["git", "npm", "node"],
			},
		};

		// Explicitly denied command
		const deniedDecision = policy.evaluate(grant, {
			capability: "process.execute",
			command: "rm -rf /",
		});
		expect(deniedDecision.allowed).toBe(false);
		expect(deniedDecision.reason).toContain("Command 'rm' is explicitly denied by process scope policy");

		// Command not in allowlist
		const notAllowedDecision = policy.evaluate(grant, {
			capability: "process.execute",
			command: "curl https://evil.com",
		});
		expect(notAllowedDecision.allowed).toBe(false);
		expect(notAllowedDecision.reason).toContain("Command 'curl' is not permitted by process scope allowlist");

		// Allowed command
		const allowedDecision = policy.evaluate(grant, {
			capability: "process.execute",
			command: "npm test",
		});
		expect(allowedDecision.allowed).toBe(true);
	});

	it("prevents child grant from widening parent scope or capabilities", () => {
		const policy = new CapabilityPolicy();
		const parentFs: FilesystemScope = {
			workspaceRoot: "/workspace/project",
			allowedReadRoots: ["/workspace/project", "/workspace/shared"],
			allowedWriteRoots: ["/workspace/project/output"],
		};
		const parentProc: ProcessScope = {
			maxExecutionTimeMs: 5000,
			allowedCommands: ["npm", "node"],
			deniedCommands: ["sudo"],
		};
		const parent: CapabilityGrant = {
			taskId: "parent",
			capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"]),
			issuedBy: "external-authority",
			filesystemScope: parentFs,
			processScope: parentProc,
			networkScope: {
				allowedHosts: ["github.com"],
			},
		};

		// Child attempts to request network.request (parent doesn't have it),
		// wider workspace, shorter denied list, wider allowed commands, extra host
		const requestedCapabilities = new Set<Capability>(["filesystem.read", "filesystem.write", "network.request"]);

		const child = policy.deriveChildGrant(parent, "child", requestedCapabilities, {
			filesystemScope: {
				workspaceRoot: "/workspace", // trying to widen to parent dir
				allowedReadRoots: ["/etc"], // unauthorized root
				allowedWriteRoots: ["/workspace/project/output", "/root"], // unauthorized write root
			},
			processScope: {
				maxExecutionTimeMs: 10000, // trying to extend timeout
				allowedCommands: ["npm", "node", "curl"], // trying to add curl
				deniedCommands: [], // trying to drop sudo denial
			},
			networkScope: {
				allowedHosts: ["github.com", "evil.com"], // trying to add evil.com
			},
		});

		// 1. Capabilities restricted to subset of parent
		expect(child.capabilities).toEqual(new Set(["filesystem.read", "filesystem.write"]));
		expect(child.capabilities.has("network.request")).toBe(false);

		// 2. Filesystem workspaceRoot cannot escape parent's workspaceRoot
		expect(child.filesystemScope?.workspaceRoot).toBe("/workspace/project");
		// 3. Child allowedReadRoots filtered to only those within parent's allowed read roots
		expect(child.filesystemScope?.allowedReadRoots).toEqual([]);
		// 4. Child allowedWriteRoots filtered
		expect(child.filesystemScope?.allowedWriteRoots).toEqual(["/workspace/project/output"]);

		// 5. Process max execution time bounded by parent
		expect(child.processScope?.maxExecutionTimeMs).toBe(5000);
		// 6. Child allowed commands restricted to subset of parent allowed
		expect(child.processScope?.allowedCommands).toEqual(["npm", "node"]);
		// 7. Child inherits parent denied commands
		expect(child.processScope?.deniedCommands).toContain("sudo");

		// 8. Network allowed hosts restricted
		expect(child.networkScope?.allowedHosts).toEqual(["github.com"]);
	});

	it("emits audit events on both admission and denial", () => {
		const auditEvents: CapabilityAuditEvent[] = [];
		const policy = new CapabilityPolicy({
			onAudit: (event) => auditEvents.push(event),
		});

		const grant: CapabilityGrant = {
			taskId: "audit-task",
			capabilities: new Set(["filesystem.read"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: "/workspace",
			},
		};

		// 1. Admitted request
		policy.evaluate(grant, {
			capability: "filesystem.read",
			path: "/workspace/file.txt",
		});

		// 2. Denied capability request
		policy.evaluate(grant, {
			capability: "filesystem.write",
			path: "/workspace/file.txt",
		});

		// 3. Denied scope request
		policy.evaluate(grant, {
			capability: "filesystem.read",
			path: "/etc/passwd",
		});

		expect(auditEvents).toHaveLength(3);

		expect(auditEvents[0].allowed).toBe(true);
		expect(auditEvents[0].capability).toBe("filesystem.read");
		expect(auditEvents[0].details?.path).toBe("/workspace/file.txt");
		expect(auditEvents[0].taskId).toBe("audit-task");
		expect(auditEvents[0].timestamp).toBeDefined();

		expect(auditEvents[1].allowed).toBe(false);
		expect(auditEvents[1].capability).toBe("filesystem.write");
		expect(auditEvents[1].reason).toContain("Capability was not granted to this task");

		expect(auditEvents[2].allowed).toBe(false);
		expect(auditEvents[2].capability).toBe("filesystem.read");
		expect(auditEvents[2].reason).toContain("outside authorized workspace and read roots");
	});

	it("ExecutionGateway integrates with scoped policy and handles scoped denial with full reason", async () => {
		const auditLog: CapabilityAuditEvent[] = [];
		const policy = new CapabilityPolicy({
			onAudit: (e) => auditLog.push(e),
		});

		const grant: CapabilityGrant = {
			taskId: "gateway-task",
			capabilities: new Set(["filesystem.write", "process.execute"]),
			issuedBy: "external-authority",
			filesystemScope: {
				workspaceRoot: "/safe/workspace",
			},
			processScope: {
				deniedCommands: ["dangerous-tool"],
			},
		};

		const gateway = new ExecutionGateway(policy, grant);
		let executed = false;
		const executor: ToolExecutor = {
			execute: async () => {
				executed = true;
				return { done: true };
			},
		};

		// Test 1: Denied write outside workspace
		const writeRequest: ExecutionRequest<{ path: string; content: string }> = {
			taskId: "gateway-task",
			runId: "run-1",
			toolCallId: "call-1",
			toolName: "write",
			capability: "filesystem.write",
			input: { path: "/etc/vulnerable.conf", content: "evil" },
		};

		await expect(gateway.execute(writeRequest, executor)).rejects.toThrow(
			"Execution denied for write: Path '/etc/vulnerable.conf' is outside authorized workspace and write roots",
		);
		expect(executed).toBe(false);

		// Test 2: Denied process command
		const procRequest: ExecutionRequest<{ command: string }> = {
			taskId: "gateway-task",
			runId: "run-2",
			toolCallId: "call-2",
			toolName: "bash",
			capability: "process.execute",
			input: { command: "dangerous-tool --opt" },
		};

		await expect(gateway.execute(procRequest, executor)).rejects.toThrow(
			"Execution denied for bash: Command 'dangerous-tool' is explicitly denied by process scope policy",
		);
		expect(executed).toBe(false);

		// Test 3: Admitted write inside workspace
		const safeWriteRequest: ExecutionRequest<{ path: string; content: string }> = {
			taskId: "gateway-task",
			runId: "run-3",
			toolCallId: "call-3",
			toolName: "write",
			capability: "filesystem.write",
			input: { path: "/safe/workspace/file.txt", content: "safe" },
		};

		const result = await gateway.execute(safeWriteRequest, executor);
		expect(executed).toBe(true);
		expect(result.decision.allowed).toBe(true);
		expect(result.output).toEqual({ done: true });
	});
});
