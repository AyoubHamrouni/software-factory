import { describe, expect, it } from "vitest";
import {
	type ApprovalDecision,
	ApprovalGate,
	evaluateOrganizationPolicy,
	type OrganizationPolicy,
} from "../src/index.ts";

describe("Organization Policy and Approval Gates", () => {
	describe("evaluateOrganizationPolicy", () => {
		it('blocks network-egress tools in repositories whose policy denies them (outcome: "denied")', () => {
			const policy: OrganizationPolicy = {
				orgId: "org-1",
				repoId: "repo-1",
				deniedCapabilities: ["network.request"],
			};

			const result = evaluateOrganizationPolicy(policy, {
				capability: "network.request",
				operation: "fetch-remote-dep",
			});

			expect(result.outcome).toBe("denied");
			expect(result.reason).toContain("network.request");
			expect(result.reason).toContain("denied");
		});

		it('blocks requests that exceed capability ceilings (outcome: "denied")', () => {
			const policy: OrganizationPolicy = {
				orgId: "org-1",
				capabilityCeilings: ["filesystem.read", "filesystem.write"],
			};

			const result = evaluateOrganizationPolicy(policy, {
				capability: "process.execute",
				operation: "run-script",
			});

			expect(result.outcome).toBe("denied");
			expect(result.reason).toContain("capability ceiling");
		});

		it('blocks requests that exceed max budget tokens (outcome: "denied")', () => {
			const policy: OrganizationPolicy = {
				orgId: "org-1",
				maxBudgetTokens: 100_000,
			};

			const result = evaluateOrganizationPolicy(policy, {
				budgetTokens: 150_000,
			});

			expect(result.outcome).toBe("denied");
			expect(result.reason).toContain("budget");
		});

		it('routes sensitive actions (e.g. production deploy / secret access) to "needs-approval" instead of auto-settling', () => {
			const policy: OrganizationPolicy = {
				orgId: "org-1",
				approvalTriggers: [
					{
						name: "production-deploy",
						pattern: /production deploy|deploy:prod/,
						requiresHumanApproval: true,
						requiredRole: "release-engineer",
					},
					{
						name: "secret-access",
						pattern: "secret",
						requiresHumanApproval: true,
					},
				],
			};

			const deployResult = evaluateOrganizationPolicy(policy, {
				operation: "production deploy to us-east-1",
			});
			expect(deployResult.outcome).toBe("needs-approval");
			expect(deployResult.reason).toContain("production-deploy");

			const secretResult = evaluateOrganizationPolicy(policy, {
				operation: "read secret/api-key",
			});
			expect(secretResult.outcome).toBe("needs-approval");
			expect(secretResult.reason).toContain("secret-access");
		});

		it('allows actions within policy limits and without triggers (outcome: "allowed")', () => {
			const policy: OrganizationPolicy = {
				orgId: "org-1",
				capabilityCeilings: ["filesystem.read", "filesystem.write"],
				maxBudgetTokens: 50_000,
				approvalTriggers: [
					{
						name: "production-deploy",
						pattern: "deploy:prod",
						requiresHumanApproval: true,
					},
				],
			};

			const result = evaluateOrganizationPolicy(policy, {
				capability: "filesystem.read",
				operation: "read source file",
				budgetTokens: 10_000,
			});

			expect(result.outcome).toBe("allowed");
			expect(result.reason).toContain("satisfies");
		});
	});

	describe("ApprovalGate", () => {
		it("records every approval decision with approver, scope, and expiry as an auditable decision", () => {
			const gate = new ApprovalGate();
			const recordedAt = new Date().toISOString();
			const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

			const decision: ApprovalDecision = {
				id: "decision-1",
				taskId: "task-100",
				approver: "alice@company.com",
				scope: "deploy:production",
				approved: true,
				reason: "Verified staging metrics and security approval",
				expiresAt,
				recordedAt,
			};

			const recorded = gate.recordApproval(decision);
			expect(recorded).toEqual(decision);

			const taskDecisions = gate.getDecisions("task-100");
			expect(taskDecisions).toHaveLength(1);
			expect(taskDecisions[0]).toEqual(decision);
		});

		it("validates approver, scope, and expiry when recording approval decisions", () => {
			const gate = new ApprovalGate();

			expect(() => {
				gate.recordApproval({
					id: "d-bad-approver",
					taskId: "task-101",
					approver: "",
					scope: "deploy",
					approved: true,
					recordedAt: new Date().toISOString(),
				});
			}).toThrow(/approver/i);

			expect(() => {
				gate.recordApproval({
					id: "d-bad-scope",
					taskId: "task-101",
					approver: "alice@company.com",
					scope: "   ",
					approved: true,
					recordedAt: new Date().toISOString(),
				});
			}).toThrow(/scope/i);

			expect(() => {
				gate.recordApproval({
					id: "d-bad-expiry",
					taskId: "task-101",
					approver: "alice@company.com",
					scope: "deploy",
					approved: true,
					expiresAt: "invalid-timestamp",
					recordedAt: new Date().toISOString(),
				});
			}).toThrow(/expiresAt/i);
		});

		it("expired approval decisions are rejected and require re-approval", () => {
			const gate = new ApprovalGate();
			const now = Date.now();
			const pastTime = new Date(now - 10_000).toISOString();
			const recordedEarlier = new Date(now - 20_000).toISOString();

			gate.recordApproval({
				id: "decision-expired",
				taskId: "task-200",
				approver: "security-lead@company.com",
				scope: "secret:read",
				approved: true,
				expiresAt: pastTime,
				recordedAt: recordedEarlier,
			});

			// Gate rejects expired approval
			expect(gate.isApproved("task-200", "secret:read")).toBe(false);

			const evaluation = gate.evaluate("task-200", "secret:read");
			expect(evaluation.approved).toBe(false);
			expect(evaluation.outcome).toBe("needs-approval");
			expect(evaluation.reason).toMatch(/expired|re-approval/i);

			// Re-approval with valid future expiry allows execution
			const futureExpiry = new Date(Date.now() + 300_000).toISOString();
			gate.recordApproval({
				id: "decision-reapproved",
				taskId: "task-200",
				approver: "security-lead@company.com",
				scope: "secret:read",
				approved: true,
				expiresAt: futureExpiry,
				recordedAt: new Date().toISOString(),
			});

			expect(gate.isApproved("task-200", "secret:read")).toBe(true);
			const reval = gate.evaluate("task-200", "secret:read");
			expect(reval.approved).toBe(true);
			expect(reval.outcome).toBe("allowed");
		});

		it("once approved by authorized approver within expiry, gate allows execution", () => {
			const gate = new ApprovalGate();
			const futureTime = new Date(Date.now() + 3600 * 1000).toISOString();

			// Unapproved action is rejected / needs approval
			expect(gate.isApproved("task-300", "deploy:production")).toBe(false);
			const beforeApproval = gate.settle("task-300", "deploy:production");
			expect(beforeApproval.outcome).toBe("needs-approval");

			// Record approval
			gate.recordApproval({
				id: "decision-valid",
				taskId: "task-300",
				approver: "ops-manager@company.com",
				scope: "deploy:production",
				approved: true,
				expiresAt: futureTime,
				recordedAt: new Date().toISOString(),
			});

			// Now execution is allowed
			expect(gate.isApproved("task-300", "deploy:production")).toBe(true);
			const afterApproval = gate.settle("task-300", "deploy:production");
			expect(afterApproval.outcome).toBe("allowed");
			expect(afterApproval.approved).toBe(true);
			expect(afterApproval.decision?.approver).toBe("ops-manager@company.com");
		});

		it('handles rejection decisions explicitly (outcome: "denied")', () => {
			const gate = new ApprovalGate();

			gate.recordApproval({
				id: "decision-rejected",
				taskId: "task-400",
				approver: "compliance-officer@company.com",
				scope: "exfiltrate:data",
				approved: false,
				reason: "Action violates data residency compliance",
				recordedAt: new Date().toISOString(),
			});

			expect(gate.isApproved("task-400", "exfiltrate:data")).toBe(false);
			const evalResult = gate.evaluate("task-400", "exfiltrate:data");
			expect(evalResult.approved).toBe(false);
			expect(evalResult.outcome).toBe("denied");
			expect(evalResult.reason).toContain("Action violates data residency compliance");
		});
	});
});
