import { describe, expect, it } from "vitest";
import {
	type Capability,
	type CapabilityGrant,
	CapabilityPolicy,
	freezeCapabilityGrant,
} from "../src/capability-policy.ts";
import { ExecutionGateway, type ToolExecutor } from "../src/execution.ts";

describe("Plan 13.1: Capability Attenuation, Request Identity & Integrity", () => {
	it("treats absent allowlist as unrestricted and present empty allowlist as deny-all for commands", () => {
		const policy = new CapabilityPolicy();

		// 1. Absent allowlist: unrestricted execution
		const unrestrictedGrant: CapabilityGrant = {
			taskId: "task-proc-unrestricted",
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
			processScope: {}, // allowedCommands is undefined
		};
		const decisionUnrestricted = policy.evaluate(unrestrictedGrant, {
			capability: "process.execute",
			command: "arbitrary-tool --flag",
		});
		expect(decisionUnrestricted.allowed).toBe(true);

		// 2. Empty allowlist: deny-all
		const emptyAllowlistGrant: CapabilityGrant = {
			taskId: "task-proc-empty",
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
			processScope: {
				allowedCommands: [], // explicitly empty list
			},
		};
		const decisionEmpty = policy.evaluate(emptyAllowlistGrant, {
			capability: "process.execute",
			command: "node -v",
		});
		expect(decisionEmpty.allowed).toBe(false);
		expect(decisionEmpty.reason).toBe("Process scope allowlist is empty (deny-all)");
	});

	it("treats absent allowlist as unrestricted and present empty allowlist as deny-all for hosts", () => {
		const policy = new CapabilityPolicy();

		// 1. Absent allowlist: unrestricted hosts
		const unrestrictedGrant: CapabilityGrant = {
			taskId: "task-net-unrestricted",
			capabilities: new Set(["network.request"]),
			issuedBy: "external-authority",
			networkScope: {}, // allowedHosts is undefined
		};
		const decisionUnrestricted = policy.evaluate(unrestrictedGrant, {
			capability: "network.request",
			host: "external-api.com",
		});
		expect(decisionUnrestricted.allowed).toBe(true);

		// 2. Empty allowlist: deny-all
		const emptyAllowlistGrant: CapabilityGrant = {
			taskId: "task-net-empty",
			capabilities: new Set(["network.request"]),
			issuedBy: "external-authority",
			networkScope: {
				allowedHosts: [], // explicitly empty list
			},
		};
		const decisionEmpty = policy.evaluate(emptyAllowlistGrant, {
			capability: "network.request",
			host: "api.github.com",
		});
		expect(decisionEmpty.allowed).toBe(false);
		expect(decisionEmpty.reason).toBe("Network scope allowlist is empty (deny-all)");
	});

	it("attenuates parent {node} and child {python} to an empty allowlist and denies child command execution", async () => {
		const policy = new CapabilityPolicy();
		const parent: CapabilityGrant = {
			taskId: "parent-task",
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
			processScope: {
				allowedCommands: ["node"],
			},
		};

		// Child requests "python" which is disjoint from parent's "node"
		const child = policy.deriveChildGrant(parent, "child-task", new Set(["process.execute"]), {
			processScope: {
				allowedCommands: ["python"],
			},
		});

		// Child's allowedCommands is strictly the intersection: []
		expect(child.processScope?.allowedCommands).toEqual([]);

		const gateway = new ExecutionGateway(policy, child);
		let executed = false;
		const executor: ToolExecutor = {
			execute: async () => {
				executed = true;
				return { ok: true };
			},
		};

		// 1. Child executing node is denied (not in child's allowed list)
		await expect(
			gateway.execute(
				{
					taskId: "child-task",
					runId: "run-1",
					toolCallId: "call-1",
					toolName: "bash",
					capability: "process.execute",
					input: { command: "node script.js" },
				},
				executor,
			),
		).rejects.toThrow("Execution denied for bash: Process scope allowlist is empty (deny-all)");

		// 2. Child executing python is denied (parent never allowed python)
		await expect(
			gateway.execute(
				{
					taskId: "child-task",
					runId: "run-2",
					toolCallId: "call-2",
					toolName: "bash",
					capability: "process.execute",
					input: { command: "python script.py" },
				},
				executor,
			),
		).rejects.toThrow("Execution denied for bash: Process scope allowlist is empty (deny-all)");

		expect(executed).toBe(false);
	});

	it("attenuates disjoint network hosts to an empty allowlist and denies child network requests", async () => {
		const policy = new CapabilityPolicy();
		const parent: CapabilityGrant = {
			taskId: "parent-task",
			capabilities: new Set(["network.request"]),
			issuedBy: "external-authority",
			networkScope: {
				allowedHosts: ["github.com"],
			},
		};

		// Child requests "gitlab.com" which is disjoint from parent
		const child = policy.deriveChildGrant(parent, "child-task", new Set(["network.request"]), {
			networkScope: {
				allowedHosts: ["gitlab.com"],
			},
		});

		expect(child.networkScope?.allowedHosts).toEqual([]);

		const gateway = new ExecutionGateway(policy, child);
		let executed = false;
		const executor: ToolExecutor = {
			execute: async () => {
				executed = true;
				return { ok: true };
			},
		};

		await expect(
			gateway.execute(
				{
					taskId: "child-task",
					runId: "run-1",
					toolCallId: "call-1",
					toolName: "fetch",
					capability: "network.request",
					input: { host: "github.com" },
				},
				executor,
			),
		).rejects.toThrow("Execution denied for fetch: Network scope allowlist is empty (deny-all)");

		await expect(
			gateway.execute(
				{
					taskId: "child-task",
					runId: "run-2",
					toolCallId: "call-2",
					toolName: "fetch",
					capability: "network.request",
					input: { host: "gitlab.com" },
				},
				executor,
			),
		).rejects.toThrow("Execution denied for fetch: Network scope allowlist is empty (deny-all)");

		expect(executed).toBe(false);
	});

	it("denies execution when required descriptors are omitted under active scopes", async () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "task-scoped",
			capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute", "network.request"]),
			issuedBy: "external-authority",
			filesystemScope: {
				workspaceRoot: "/safe/workspace",
			},
			processScope: {
				allowedCommands: ["npm"],
			},
			networkScope: {
				allowedHosts: ["api.safe.com"],
			},
		};
		const gateway = new ExecutionGateway(policy, grant);
		const dummyExecutor: ToolExecutor = { execute: async () => ({ ok: true }) };

		// 1. filesystem.read with omitted path
		await expect(
			gateway.execute(
				{
					taskId: "task-scoped",
					runId: "run-1",
					toolCallId: "c-1",
					toolName: "read",
					capability: "filesystem.read",
					input: {},
				},
				dummyExecutor,
			),
		).rejects.toThrow("Execution denied for read: Filesystem read scope requires a target path descriptor");

		// 2. filesystem.write with empty path
		await expect(
			gateway.execute(
				{
					taskId: "task-scoped",
					runId: "run-2",
					toolCallId: "c-2",
					toolName: "write",
					capability: "filesystem.write",
					input: { path: "   " },
				},
				dummyExecutor,
			),
		).rejects.toThrow("Execution denied for write: Filesystem write scope requires a target path descriptor");

		// 3. process.execute with omitted command
		await expect(
			gateway.execute(
				{
					taskId: "task-scoped",
					runId: "run-3",
					toolCallId: "c-3",
					toolName: "bash",
					capability: "process.execute",
					input: {},
				},
				dummyExecutor,
			),
		).rejects.toThrow("Execution denied for bash: Process scope requires a command descriptor");

		// 4. network.request with omitted host
		await expect(
			gateway.execute(
				{
					taskId: "task-scoped",
					runId: "run-4",
					toolCallId: "c-4",
					toolName: "curl",
					capability: "network.request",
					input: {},
				},
				dummyExecutor,
			),
		).rejects.toThrow("Execution denied for curl: Network scope requires a host descriptor");
	});

	it("denies execution through gateway when request task ID does not match grant task ID", async () => {
		const policy = new CapabilityPolicy();
		const grant: CapabilityGrant = {
			taskId: "authorized-task",
			capabilities: new Set(["process.execute"]),
			issuedBy: "external-authority",
		};
		const gateway = new ExecutionGateway(policy, grant);

		let executed = false;
		const executor: ToolExecutor = {
			execute: async () => {
				executed = true;
				return { success: true };
			},
		};

		await expect(
			gateway.execute(
				{
					taskId: "impostor-task",
					runId: "run-1",
					toolCallId: "call-1",
					toolName: "bash",
					capability: "process.execute",
					input: { command: "echo test" },
				},
				executor,
			),
		).rejects.toThrow(
			"Execution denied for bash: Request task 'impostor-task' does not match grant task 'authorized-task'",
		);

		expect(executed).toBe(false);
	});

	it("freezes grant data to prevent mutation after issuance", () => {
		const policy = new CapabilityPolicy();
		const mutableGrant: CapabilityGrant = {
			taskId: "task-to-freeze",
			capabilities: new Set<Capability>(["filesystem.read"]),
			issuedBy: "external-authority",
			processScope: {
				allowedCommands: ["node"],
			},
			filesystemScope: {
				workspaceRoot: "/workspace",
				allowedWriteRoots: ["/workspace/out"],
			},
			networkScope: {
				allowedHosts: ["github.com"],
			},
		};

		const child = policy.deriveChildGrant(mutableGrant, "child-task", new Set(["filesystem.read"]));

		// 1. Attempting to add/delete capability on child throws
		expect(() => {
			(child.capabilities as Set<Capability>).add("process.execute");
		}).toThrow(/Cannot modify a frozen Set/);

		expect(() => {
			(child.capabilities as Set<Capability>).delete("filesystem.read");
		}).toThrow(/Cannot modify a frozen Set/);

		// 2. Attempting to mutate allowedCommands array on child throws
		if (child.processScope?.allowedCommands) {
			expect(() => {
				(child.processScope!.allowedCommands as string[]).push("malicious");
			}).toThrow(/Cannot add property|not extensible|read only/i);
		}

		// 3. Attempting to mutate allowedHosts array on child throws
		if (child.networkScope?.allowedHosts) {
			expect(() => {
				(child.networkScope!.allowedHosts as string[]).push("evil.com");
			}).toThrow(/Cannot add property|not extensible|read only/i);
		}

		// 4. Directly frozen grant via freezeCapabilityGrant
		const standaloneGrant = freezeCapabilityGrant({
			taskId: "standalone",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "external-authority",
		});
		expect(() => {
			(standaloneGrant.capabilities as Set<Capability>).add("process.execute");
		}).toThrow(/Cannot modify a frozen Set/);

		// 5. Gateway protects itself against post-instantiation mutations of caller's grant
		const gateway = new ExecutionGateway(policy, mutableGrant);

		// Mutating caller's original grant object after passing to gateway does NOT affect gateway
		(mutableGrant.capabilities as Set<Capability>).add("process.execute");
		expect(gateway.capabilityGrant.capabilities.has("process.execute")).toBe(false);
	});
});
