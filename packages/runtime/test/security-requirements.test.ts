import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectService } from "../src/project/service.ts";
import { ValidationError } from "../src/project/store.ts";
import type { Milestone, ProjectSecurityRequirement } from "../src/project/types.ts";

describe("Plan 19.1 Accepted security requirements", () => {
	let tempDir: string;
	let dbPath: string;
	let service: ProjectService;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "sec-req-test-"));
		dbPath = join(tempDir, "project.sqlite");
		service = await ProjectService.open(dbPath);
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	const validSecurityRequirement: ProjectSecurityRequirement = {
		schemaVersion: 1,
		profile: "observed-execution",
		policyDigest: "a".repeat(64),
		requiredChecks: ["trace-capability", "secret-gitleaks"],
		blockingSeverities: ["critical", "high"],
	};

	it("accepts proposing and accepting milestones with security-verification criteria", async () => {
		await service.createProject({
			commandId: "cmd-create",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-sec-1",
				objective: "Project with security requirements",
			},
		});

		const milestoneWithSec: Milestone = {
			id: "m1",
			title: "Core Milestone",
			acceptedScopeRevision: 0,
			lifecycle: "ready",
			dependencies: [],
			criteria: [
				{
					id: "crit-func",
					version: 1,
					statement: "Functional checks pass",
					evidenceClass: "functional-check",
					requiredAt: "completion",
				},
				{
					id: "crit-sec",
					version: 1,
					statement: "Security verification passes",
					evidenceClass: "security-verification",
					requiredAt: "completion",
					securityRequirement: validSecurityRequirement,
				},
			],
		};

		const proposalRes = await service.proposeRevision({
			commandId: "cmd-prop-1",
			expectedRevision: 1,
			actor: "planner",
			projectId: "proj-sec-1",
			input: {
				basedOnRevision: 0,
				rationale: "Initial plan with security criterion",
				proposedDelta: {
					milestones: [milestoneWithSec],
				},
			},
		});

		expect(proposalRes.result.status).toBe("proposed");

		const acceptRes = await service.acceptRevision({
			commandId: "cmd-accept-1",
			actor: "owner",
			projectId: "proj-sec-1",
			proposalId: proposalRes.result.id,
			expectedRevision: proposalRes.revision,
		});

		expect(acceptRes.revision).toBeGreaterThan(1);
		const project = await service.getProject("proj-sec-1");
		expect(project?.milestones.m1.criteria).toHaveLength(2);
		expect(project?.milestones.m1.criteria[1].evidenceClass).toBe("security-verification");
		expect(project?.milestones.m1.criteria[1].securityRequirement?.profile).toBe("observed-execution");
	});

	it("refuses proposal if security-verification criterion lacks securityRequirement", async () => {
		await service.createProject({
			commandId: "cmd-create",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-sec-2",
				objective: "Invalid security project",
			},
		});

		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-2",
				expectedRevision: 1,
				actor: "planner",
				projectId: "proj-sec-2",
				input: {
					rationale: "Bad security criterion",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "Core",
								acceptedScopeRevision: 0,
								lifecycle: "ready",
								dependencies: [],
								criteria: [
									{
										id: "crit-sec",
										version: 1,
										statement: "Security checks",
										evidenceClass: "security-verification",
										requiredAt: "completion",
									},
								],
							},
						],
					},
				},
			}),
		).rejects.toThrow(ValidationError);
	});

	it("refuses proposal if securityRequirement has invalid profile or missing fields", async () => {
		await service.createProject({
			commandId: "cmd-create",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-sec-3",
				objective: "Invalid profile project",
			},
		});

		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-3a",
				expectedRevision: 1,
				actor: "planner",
				projectId: "proj-sec-3",
				input: {
					rationale: "Invalid profile",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "Core",
								acceptedScopeRevision: 0,
								lifecycle: "ready",
								dependencies: [],
								criteria: [
									{
										id: "crit-sec",
										version: 1,
										statement: "Security checks",
										evidenceClass: "security-verification",
										requiredAt: "completion",
										securityRequirement: {
											...validSecurityRequirement,
											profile: "unknown-profile" as any,
										},
									},
								],
							},
						],
					},
				},
			}),
		).rejects.toThrow(ValidationError);

		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-3b",
				expectedRevision: 1,
				actor: "planner",
				projectId: "proj-sec-3",
				input: {
					rationale: "Missing required checks",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "Core",
								acceptedScopeRevision: 0,
								lifecycle: "ready",
								dependencies: [],
								criteria: [
									{
										id: "crit-sec",
										version: 1,
										statement: "Security checks",
										evidenceClass: "security-verification",
										requiredAt: "completion",
										securityRequirement: {
											...validSecurityRequirement,
											requiredChecks: [],
										},
									},
								],
							},
						],
					},
				},
			}),
		).rejects.toThrow(ValidationError);
	});

	it("forbids downgrading an accepted security requirement", async () => {
		await service.createProject({
			commandId: "cmd-create",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-sec-4",
				objective: "Anti-downgrade project",
			},
		});

		// 1. Accept initial security requirement
		const prop1 = await service.proposeRevision({
			commandId: "cmd-prop-4a",
			expectedRevision: 1,
			actor: "planner",
			projectId: "proj-sec-4",
			input: {
				basedOnRevision: 0,
				rationale: "Accept initial observed-execution security",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "ready",
							dependencies: [],
							criteria: [
								{
									id: "crit-sec",
									version: 1,
									statement: "Security checks",
									evidenceClass: "security-verification",
									requiredAt: "completion",
									securityRequirement: validSecurityRequirement,
								},
							],
						},
					],
				},
			},
		});

		const accept4a = await service.acceptRevision({
			commandId: "cmd-accept-4a",
			actor: "owner",
			projectId: "proj-sec-4",
			proposalId: prop1.result.id,
			expectedRevision: 2,
		});

		const revAfterAccept = accept4a.revision;

		// 2. Attempt to downgrade profile to diff-only
		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-4b",
				expectedRevision: revAfterAccept,
				actor: "executor-agent",
				projectId: "proj-sec-4",
				input: {
					basedOnRevision: 1,
					rationale: "Try to downgrade profile",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "Milestone 1",
								acceptedScopeRevision: 1,
								lifecycle: "ready",
								dependencies: [],
								criteria: [
									{
										id: "crit-sec",
										version: 2,
										statement: "Security checks",
										evidenceClass: "security-verification",
										requiredAt: "completion",
										securityRequirement: {
											...validSecurityRequirement,
											profile: "diff-only",
										},
									},
								],
							},
						],
					},
				},
			}),
		).rejects.toThrow(/Cannot downgrade security profile/);

		// 3. Attempt to remove required check
		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-4c",
				expectedRevision: revAfterAccept,
				actor: "executor-agent",
				projectId: "proj-sec-4",
				input: {
					basedOnRevision: 1,
					rationale: "Try to drop required checks",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "Milestone 1",
								acceptedScopeRevision: 1,
								lifecycle: "ready",
								dependencies: [],
								criteria: [
									{
										id: "crit-sec",
										version: 2,
										statement: "Security checks",
										evidenceClass: "security-verification",
										requiredAt: "completion",
										securityRequirement: {
											...validSecurityRequirement,
											requiredChecks: ["secret-gitleaks"], // dropped trace-capability
										},
									},
								],
							},
						],
					},
				},
			}),
		).rejects.toThrow(/Cannot remove required security check 'trace-capability'/);

		// 4. Attempt to remove criterion entirely
		await expect(
			service.proposeRevision({
				commandId: "cmd-prop-4d",
				expectedRevision: revAfterAccept,
				actor: "executor-agent",
				projectId: "proj-sec-4",
				input: {
					basedOnRevision: 1,
					rationale: "Try to drop criterion",
					proposedDelta: {
						removedCriterionIds: ["crit-sec"],
					},
				},
			}),
		).rejects.toThrow(/Cannot remove accepted security criteria/);
	});

	it("preserves legacy behavior for projects without security requirements", async () => {
		await service.createProject({
			commandId: "cmd-create-legacy",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-legacy",
				objective: "Legacy functional project",
			},
		});

		const prop = await service.proposeRevision({
			commandId: "cmd-prop-legacy",
			expectedRevision: 1,
			actor: "planner",
			projectId: "proj-legacy",
			input: {
				basedOnRevision: 0,
				rationale: "Legacy criteria only",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "ready",
							dependencies: [],
							criteria: [
								{
									id: "crit-func",
									version: 1,
									statement: "Unit tests pass",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});

		const accept = await service.acceptRevision({
			commandId: "cmd-accept-legacy",
			actor: "owner",
			projectId: "proj-legacy",
			proposalId: prop.result.id,
			expectedRevision: prop.revision,
		});

		expect(accept.revision).toBeGreaterThan(1);
		const project = await service.getProject("proj-legacy");
		expect(project?.milestones.m1.criteria[0].evidenceClass).toBe("functional-check");
		expect(project?.milestones.m1.criteria[0].securityRequirement).toBeUndefined();
	});
});
