import { describe, expect, it } from "vitest";
import { type Capability, type CapabilityGrant, CapabilityPolicy } from "../src/capability-policy.ts";
import { ExecutionGateway, type ExecutionRequest, type ToolExecutor } from "../src/execution.ts";

describe("CapabilityPolicy", () => {
	it("does not allow a child task to gain a capability its parent lacks", () => {
		const policy = new CapabilityPolicy();
		const parent: CapabilityGrant = {
			taskId: "parent",
			capabilities: new Set(["filesystem.read", "process.execute"]),
			issuedBy: "external-authority",
		};

		const child = policy.deriveChildGrant(parent, "child", new Set(["filesystem.read", "network.request"]));
		expect(child.capabilities).toEqual(new Set(["filesystem.read"]));
		expect(policy.evaluate(child, "network.request")).toEqual({
			allowed: false,
			capability: "network.request",
			reason: "Capability was not granted to this task",
		});
	});

	it("documents that local grants admit all built-in capabilities", () => {
		const policy = new CapabilityPolicy();
		const builtInCapabilities: Capability[] = [
			"filesystem.read",
			"filesystem.write",
			"process.execute",
			"network.request",
		];
		const localGrant: CapabilityGrant = {
			taskId: "local-task",
			capabilities: new Set(builtInCapabilities),
			issuedBy: "external-authority",
		};

		for (const capability of builtInCapabilities) {
			const decision = policy.evaluate(localGrant, capability);
			expect(decision.allowed).toBe(true);
			expect(decision.capability).toBe(capability);
		}
	});

	it("documents that gateway denial throws before executor runs when a capability is not granted", async () => {
		const policy = new CapabilityPolicy();
		const restrictedGrant: CapabilityGrant = {
			taskId: "restricted-task",
			capabilities: new Set(["filesystem.read"]),
			issuedBy: "external-authority",
		};
		const gateway = new ExecutionGateway(policy, restrictedGrant);

		let executorRan = false;
		const executor: ToolExecutor = {
			execute: async () => {
				executorRan = true;
				return { success: true };
			},
		};

		const request: ExecutionRequest = {
			taskId: "restricted-task",
			runId: "run-1",
			toolCallId: "call-1",
			toolName: "bash",
			capability: "process.execute",
			input: { command: "echo fail" },
		};

		await expect(gateway.execute(request, executor)).rejects.toThrow(
			"Execution denied for bash: Capability was not granted to this task",
		);
		expect(executorRan).toBe(false);
	});
});
