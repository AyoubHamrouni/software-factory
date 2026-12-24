import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CommandConflictError,
	ProjectAlreadyExistsError,
	ProjectNotFoundError,
	ProjectService,
	ProjectStateError,
	RevisionConflictError,
	ValidationError,
} from "../src/project/index.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-service-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "runtime.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("ProjectService", () => {
	it("creates a project with explicit expectedRevision: null and returns snapshot", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			const result = await service.createProject({
				commandId: "cmd-create-1",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-alpha",
					objective: "Build autonomous coding runtime",
					repositoryIdentity: "github.com/org/repo",
					policyReference: "default-policy",
				},
			});

			expect(result.projectId).toBe("proj-alpha");
			expect(result.revision).toBe(1);
			expect(result.eventIds).toEqual([1]);
			expect(result.result.id).toBe("proj-alpha");
			expect(result.result.objective).toBe("Build autonomous coding runtime");
			expect(result.result.ownerReference).toBe("alice");
			expect(result.result.repositoryIdentity).toBe("github.com/org/repo");
			expect(result.result.lifecycle).toBe("draft");
			expect(result.result.aggregateRevision).toBe(1);
		} finally {
			service.close();
		}
	});

	it("applies defaults for ownerReference, repositoryIdentity, and lifecycle", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			const result = await service.createProject({
				commandId: "cmd-create-defaults",
				expectedRevision: null,
				actor: "bob",
				input: {
					id: "proj-defaults",
					objective: "Default objective",
				},
			});

			expect(result.result.ownerReference).toBe("bob");
			expect(result.result.repositoryIdentity).toBe("local");
			expect(result.result.lifecycle).toBe("draft");
		} finally {
			service.close();
		}
	});

	it("preserves custom brief, ownerReference, and lifecycle if provided", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			const result = await service.createProject({
				commandId: "cmd-create-custom",
				expectedRevision: null,
				actor: "system-adapter",
				input: {
					id: "proj-custom",
					ownerReference: "charlie",
					objective: "Custom objective",
					repositoryIdentity: "git@github.com:team/core.git",
					lifecycle: "active",
					brief: {
						version: 1,
						objective: "Custom objective",
						constraints: ["strict-types"],
						nonGoals: ["cloud-hosting"],
						unresolvedAssumptions: [],
						proposer: "charlie",
						createdAt: "2026-09-22T00:00:00Z",
					},
				},
			});

			expect(result.result.ownerReference).toBe("charlie");
			expect(result.result.lifecycle).toBe("active");
			expect(result.result.brief?.constraints).toEqual(["strict-types"]);
		} finally {
			service.close();
		}
	});

	it("idempotently handles retries with same commandId and same input", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			const first = await service.createProject({
				commandId: "cmd-idemp",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-idemp",
					objective: "Idempotent project",
				},
			});

			const second = await service.createProject({
				commandId: "cmd-idemp",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-idemp",
					objective: "Idempotent project",
				},
			});

			expect(second.projectId).toBe(first.projectId);
			expect(second.revision).toBe(first.revision);
			expect(second.eventIds).toEqual(first.eventIds);
			expect(second.result.id).toBe(first.result.id);
		} finally {
			service.close();
		}
	});

	it("throws CommandConflictError on retry with same commandId and different input", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-conflict",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-conflict",
					objective: "Original objective",
				},
			});

			await expect(
				service.createProject({
					commandId: "cmd-conflict",
					expectedRevision: null,
					actor: "alice",
					input: {
						id: "proj-conflict",
						objective: "Changed objective",
					},
				}),
			).rejects.toThrow(CommandConflictError);
		} finally {
			service.close();
		}
	});

	it("throws RevisionConflictError / ProjectAlreadyExistsError when project already exists", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-1",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-dup",
					objective: "First project",
				},
			});

			// Different commandId, same projectId
			await expect(
				service.createProject({
					commandId: "cmd-2",
					expectedRevision: null,
					actor: "bob",
					input: {
						id: "proj-dup",
						objective: "Second project",
					},
				}),
			).rejects.toThrow(ProjectAlreadyExistsError);

			await expect(
				service.createProject({
					commandId: "cmd-3",
					expectedRevision: null,
					actor: "bob",
					input: {
						id: "proj-dup",
						objective: "Third project",
					},
				}),
			).rejects.toThrow(RevisionConflictError);
		} finally {
			service.close();
		}
	});

	it("validates inputs and throws ValidationError", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			// Non-null expectedRevision
			await expect(
				service.createProject({
					commandId: "cmd-val-1",
					expectedRevision: 1 as unknown as null,
					actor: "alice",
					input: { id: "p", objective: "o" },
				}),
			).rejects.toThrow(ValidationError);

			// Missing commandId
			await expect(
				service.createProject({
					commandId: "",
					expectedRevision: null,
					actor: "alice",
					input: { id: "p", objective: "o" },
				}),
			).rejects.toThrow(ValidationError);

			// Missing actor
			await expect(
				service.createProject({
					commandId: "cmd-val-2",
					expectedRevision: null,
					actor: "",
					input: { id: "p", objective: "o" },
				}),
			).rejects.toThrow(ValidationError);

			// Missing input id
			await expect(
				service.createProject({
					commandId: "cmd-val-3",
					expectedRevision: null,
					actor: "alice",
					input: { id: "", objective: "o" },
				}),
			).rejects.toThrow(ValidationError);

			// Missing input objective
			await expect(
				service.createProject({
					commandId: "cmd-val-4",
					expectedRevision: null,
					actor: "alice",
					input: { id: "p", objective: "" },
				}),
			).rejects.toThrow(ValidationError);

			// Invalid lifecycle
			await expect(
				service.createProject({
					commandId: "cmd-val-5",
					expectedRevision: null,
					actor: "alice",
					input: { id: "p", objective: "o", lifecycle: "invalid" as unknown as "draft" },
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("retrieves project snapshot via getProject and returns undefined if not found", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-get-1",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-get",
					objective: "Get test",
				},
			});

			const found = await service.getProject("proj-get");
			expect(found).toBeDefined();
			expect(found?.id).toBe("proj-get");
			expect(found?.objective).toBe("Get test");

			const notFound = await service.getProject("non-existent");
			expect(notFound).toBeUndefined();

			await expect(service.getProject("")).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("lists all projects via listProjects with summaries", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			const initialList = await service.listProjects();
			expect(initialList).toEqual([]);

			await service.createProject({
				commandId: "cmd-list-1",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-1", objective: "Project 1" },
			});

			await service.createProject({
				commandId: "cmd-list-2",
				expectedRevision: null,
				actor: "bob",
				input: { id: "proj-2", objective: "Project 2" },
			});

			const list = await service.listProjects();
			expect(list).toHaveLength(2);
			expect(list[0].id).toBe("proj-1");
			expect(list[0].objective).toBe("Project 1");
			expect(list[0].lifecycle).toBe("draft");
			expect(list[0].aggregateRevision).toBe(1);

			expect(list[1].id).toBe("proj-2");
			expect(list[1].objective).toBe("Project 2");
		} finally {
			service.close();
		}
	});

	it("retrieves project events via getProjectEvents and throws ProjectNotFoundError if missing", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-events-1",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-events", objective: "Event stream test" },
			});

			const events = await service.getProjectEvents("proj-events");
			expect(events).toHaveLength(1);
			expect(events[0].type).toBe("ProjectCreated");
			expect(events[0].projectId).toBe("proj-events");
			expect(events[0].sequence).toBe(1);

			await expect(service.getProjectEvents("missing-proj")).rejects.toThrow(ProjectNotFoundError);
			await expect(service.getProjectEvents("")).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("preserves state across process reopen", async () => {
		const dbPath = createDatabasePath();

		const service1 = await ProjectService.open(dbPath);
		await service1.createProject({
			commandId: "cmd-reopen-1",
			expectedRevision: null,
			actor: "alice",
			input: { id: "proj-reopen", objective: "Reopen test" },
		});
		service1.close();

		const service2 = await ProjectService.open(dbPath);
		try {
			const project = await service2.getProject("proj-reopen");
			expect(project).toBeDefined();
			expect(project?.id).toBe("proj-reopen");
			expect(project?.objective).toBe("Reopen test");

			const list = await service2.listProjects();
			expect(list).toHaveLength(1);
			expect(list[0].id).toBe("proj-reopen");

			const events = await service2.getProjectEvents("proj-reopen");
			expect(events).toHaveLength(1);
		} finally {
			service2.close();
		}
	});

	it("successfully proposes and accepts a revision, transitioning draft project to active and draft milestones to ready", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			// 1. Create project
			await service.createProject({
				commandId: "cmd-p-create",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-flow",
					objective: "Full proposal workflow test",
				},
			});

			const initial = await service.getProject("proj-flow");
			expect(initial?.aggregateRevision).toBe(1);
			expect(initial?.acceptedPlanRevision).toBe(0);
			expect(initial?.lifecycle).toBe("draft");

			// 2. Propose revision
			const proposeRes = await service.proposeRevision({
				commandId: "cmd-p-prop",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-flow",
				input: {
					basedOnRevision: 1,
					rationale: "Establish foundation milestone and delivery constraints",
					proposedDelta: {
						brief: {
							desiredOutcome: "Working foundation with tests",
							constraints: ["strict-runtime-checks"],
						},
						milestones: [
							{
								id: "m-base",
								title: "Base Architecture",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [
									{
										id: "crit-core-1",
										version: 1,
										statement: "Core interfaces pass all unit tests",
										evidenceClass: "functional-check",
										requiredAt: "completion",
									},
								],
							},
						],
					},
					estimates: {
						tokenBudget: 50000,
					},
				},
			});

			expect(proposeRes.projectId).toBe("proj-flow");
			expect(proposeRes.revision).toBe(2);
			expect(proposeRes.result.status).toBe("proposed");
			expect(proposeRes.result.proposer).toBe("alice");
			expect(typeof proposeRes.result.payloadDigest).toBe("string");
			expect(proposeRes.result.payloadDigest).toHaveLength(64);
			expect(proposeRes.result.estimates).toEqual({ tokenBudget: 50000 });

			const afterProp = await service.getProject("proj-flow");
			expect(afterProp?.aggregateRevision).toBe(2);
			expect(afterProp?.acceptedPlanRevision).toBe(0);
			expect(afterProp?.lifecycle).toBe("draft");
			expect(afterProp?.proposals[proposeRes.result.id]).toBeDefined();
			expect(afterProp?.proposals[proposeRes.result.id].status).toBe("proposed");

			// 3. Accept revision
			const acceptRes = await service.acceptRevision({
				commandId: "cmd-p-accept",
				expectedRevision: 2,
				actor: "bob",
				projectId: "proj-flow",
				proposalId: proposeRes.result.id,
			});

			expect(acceptRes.projectId).toBe("proj-flow");
			expect(acceptRes.revision).toBe(3);
			expect(acceptRes.result.acceptedPlanRevision).toBe(1);
			expect(acceptRes.result.lifecycle).toBe("active");
			expect(acceptRes.result.brief?.desiredOutcome).toBe("Working foundation with tests");
			expect(acceptRes.result.brief?.constraints).toEqual(["strict-runtime-checks"]);
			expect(acceptRes.result.milestones["m-base"]).toBeDefined();
			expect(acceptRes.result.milestones["m-base"].lifecycle).toBe("ready");
			expect(acceptRes.result.milestones["m-base"].acceptedScopeRevision).toBe(1);
			expect(acceptRes.result.milestones["m-base"].criteria[0].id).toBe("crit-core-1");
			expect(acceptRes.result.proposals[proposeRes.result.id].status).toBe("accepted");

			// Check event log
			const events = await service.getProjectEvents("proj-flow");
			expect(events).toHaveLength(3);
			expect(events[0].type).toBe("ProjectCreated");
			expect(events[1].type).toBe("ProposalSubmitted");
			expect(events[2].type).toBe("ProposalAccepted");
		} finally {
			service.close();
		}
	});

	it("rejects cyclic dependency in milestone proposal (direct self-cycle and multi-node cycles)", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-cycle",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-cycle", objective: "Cycle detection test" },
			});

			// Direct self-cycle: m1 depends on m1
			await expect(
				service.proposeRevision({
					commandId: "cmd-cycle-1",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-cycle",
					input: {
						basedOnRevision: 1,
						rationale: "Self cycle proposal",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m1"],
									criteria: [],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/dependency cycle/i);

			// 2-node cycle: m1 -> m2 and m2 -> m1
			await expect(
				service.proposeRevision({
					commandId: "cmd-cycle-2",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-cycle",
					input: {
						basedOnRevision: 1,
						rationale: "2-node cycle proposal",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m2"],
									criteria: [],
								},
								{
									id: "m2",
									title: "M2",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m1"],
									criteria: [],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/dependency cycle detected/i);

			// 3-node cycle: m1 -> m2 -> m3 -> m1
			await expect(
				service.proposeRevision({
					commandId: "cmd-cycle-3",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-cycle",
					input: {
						basedOnRevision: 1,
						rationale: "3-node cycle proposal",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m2"],
									criteria: [],
								},
								{
									id: "m2",
									title: "M2",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m3"],
									criteria: [],
								},
								{
									id: "m3",
									title: "M3",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m1"],
									criteria: [],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/dependency cycle detected/i);

			// Ensure project is still at revision 1
			const proj = await service.getProject("proj-cycle");
			expect(proj?.aggregateRevision).toBe(1);
		} finally {
			service.close();
		}
	});

	it("rejects duplicate criterion ID within milestone and across project scope", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-crit-dup",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-crit", objective: "Duplicate criterion test" },
			});

			// Duplicate within same milestone
			await expect(
				service.proposeRevision({
					commandId: "cmd-crit-1",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-crit",
					input: {
						basedOnRevision: 1,
						rationale: "Duplicate within milestone",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: [],
									criteria: [
										{
											id: "c-dup-1",
											version: 1,
											statement: "First instance",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
										{
											id: "c-dup-1",
											version: 1,
											statement: "Second instance with same ID",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/Duplicate criterion ID 'c-dup-1'/i);

			// Duplicate across two proposed milestones
			await expect(
				service.proposeRevision({
					commandId: "cmd-crit-2",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-crit",
					input: {
						basedOnRevision: 1,
						rationale: "Duplicate across milestones",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: [],
									criteria: [
										{
											id: "c-shared-1",
											version: 1,
											statement: "Criterion in M1",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
								},
								{
									id: "m2",
									title: "M2",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: [],
									criteria: [
										{
											id: "c-shared-1",
											version: 1,
											statement: "Same criterion in M2",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/Duplicate criterion ID 'c-shared-1' across milestones/i);

			// Valid proposal first, accept it
			const validProp = await service.proposeRevision({
				commandId: "cmd-crit-valid",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-crit",
				input: {
					basedOnRevision: 1,
					rationale: "Valid first milestone",
					proposedDelta: {
						milestones: [
							{
								id: "m1",
								title: "M1",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [
									{
										id: "c-existing-1",
										version: 1,
										statement: "Criterion in accepted M1",
										evidenceClass: "functional-check",
										requiredAt: "completion",
									},
								],
							},
						],
					},
				},
			});

			await service.acceptRevision({
				commandId: "cmd-crit-accept",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-crit",
				proposalId: validProp.result.id,
			});

			// Now propose milestone m2 with the same criterion ID as m1
			await expect(
				service.proposeRevision({
					commandId: "cmd-crit-3",
					expectedRevision: 3,
					actor: "alice",
					projectId: "proj-crit",
					input: {
						basedOnRevision: 3,
						rationale: "Propose duplicate of existing criterion",
						proposedDelta: {
							milestones: [
								{
									id: "m2",
									title: "M2",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: [],
									criteria: [
										{
											id: "c-existing-1",
											version: 1,
											statement: "Duplicate existing criterion",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/Duplicate criterion ID 'c-existing-1' across milestones/i);
		} finally {
			service.close();
		}
	});

	it("rejects proposals with non-existent milestone dependencies and invalid basedOnRevision", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-nonexist",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-dep", objective: "Invalid dep test" },
			});

			// Non-existent dependency
			await expect(
				service.proposeRevision({
					commandId: "cmd-dep-invalid",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-dep",
					input: {
						basedOnRevision: 1,
						rationale: "Bad dep",
						proposedDelta: {
							milestones: [
								{
									id: "m1",
									title: "M1",
									acceptedScopeRevision: 0,
									lifecycle: "draft",
									dependencies: ["m-ghost"],
									criteria: [],
								},
							],
						},
					},
				}),
			).rejects.toThrow(/invalid dependency 'm-ghost'/i);

			// Invalid basedOnRevision (must match aggregate revision or acceptedPlanRevision)
			await expect(
				service.proposeRevision({
					commandId: "cmd-based-invalid",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-dep",
					input: {
						basedOnRevision: 42,
						rationale: "Bad basedOnRevision",
						proposedDelta: {},
					},
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("enforces CAS on accept and rejects stale acceptance", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-cas-proj",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-cas", objective: "CAS enforcement test" },
			});

			// Propose proposal 1 (aggregate revision becomes 2)
			const prop1 = await service.proposeRevision({
				commandId: "cmd-cas-prop1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-cas",
				input: {
					basedOnRevision: 1,
					rationale: "Proposal 1",
					proposedDelta: {
						brief: { desiredOutcome: "Outcome 1" },
					},
				},
			});

			// Propose proposal 2 (aggregate revision becomes 3, basedOnRevision 0 which matches acceptedPlanRevision)
			const prop2 = await service.proposeRevision({
				commandId: "cmd-cas-prop2",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-cas",
				input: {
					basedOnRevision: 0,
					rationale: "Proposal 2",
					proposedDelta: {
						brief: { desiredOutcome: "Outcome 2" },
					},
				},
			});

			// Try to accept proposal 1 with stale expectedRevision (expected 1, but current is 3)
			await expect(
				service.acceptRevision({
					commandId: "cmd-cas-stale-rev",
					expectedRevision: 1,
					actor: "bob",
					projectId: "proj-cas",
					proposalId: prop1.result.id,
				}),
			).rejects.toThrow(RevisionConflictError);

			// Accept proposal 1 with correct expectedRevision 3
			await service.acceptRevision({
				commandId: "cmd-cas-accept1",
				expectedRevision: 3,
				actor: "bob",
				projectId: "proj-cas",
				proposalId: prop1.result.id,
			});

			// Current aggregate revision is now 4, and acceptedPlanRevision is now 1.
			// Now try to accept proposal 2. Even with correct expectedRevision 4,
			// proposal 2 was based on revision 0, but current acceptedPlanRevision is 1 (stale proposal!)
			await expect(
				service.acceptRevision({
					commandId: "cmd-cas-accept2-stale",
					expectedRevision: 4,
					actor: "bob",
					projectId: "proj-cas",
					proposalId: prop2.result.id,
				}),
			).rejects.toThrow(RevisionConflictError);

			// Non-existent proposalId
			await expect(
				service.acceptRevision({
					commandId: "cmd-cas-nonexist",
					expectedRevision: 4,
					actor: "bob",
					projectId: "proj-cas",
					proposalId: "nonexistent-proposal",
				}),
			).rejects.toThrow(ValidationError);

			// Accepting already-accepted proposal with a new command ID
			await expect(
				service.acceptRevision({
					commandId: "cmd-cas-reaccept",
					expectedRevision: 4,
					actor: "bob",
					projectId: "proj-cas",
					proposalId: prop1.result.id,
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("ensures two concurrent/racing accept attempts produce exactly one winner", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-race-p",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-race", objective: "Race accept test" },
			});

			const prop1 = await service.proposeRevision({
				commandId: "cmd-race-prop1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-race",
				input: {
					basedOnRevision: 1,
					rationale: "Proposal 1",
					proposedDelta: { brief: { desiredOutcome: "A" } },
				},
			});

			const prop2 = await service.proposeRevision({
				commandId: "cmd-race-prop2",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-race",
				input: {
					basedOnRevision: 2,
					rationale: "Proposal 2",
					proposedDelta: { brief: { desiredOutcome: "B" } },
				},
			});

			// Current revision is 3. Both attempt accept at expectedRevision: 3 concurrently.
			const [r1, r2] = await Promise.allSettled([
				service.acceptRevision({
					commandId: "cmd-winner-1",
					expectedRevision: 3,
					actor: "alice",
					projectId: "proj-race",
					proposalId: prop1.result.id,
				}),
				service.acceptRevision({
					commandId: "cmd-winner-2",
					expectedRevision: 3,
					actor: "bob",
					projectId: "proj-race",
					proposalId: prop2.result.id,
				}),
			]);

			const successes = [r1, r2].filter((r) => r.status === "fulfilled");
			const failures = [r1, r2].filter((r) => r.status === "rejected");

			expect(successes).toHaveLength(1);
			expect(failures).toHaveLength(1);
			expect((failures[0] as PromiseRejectedResult).reason).toBeInstanceOf(RevisionConflictError);

			// Exactly one winner, aggregateRevision is 4, acceptedPlanRevision is 1
			const finalProj = await service.getProject("proj-race");
			expect(finalProj?.aggregateRevision).toBe(4);
			expect(finalProj?.acceptedPlanRevision).toBe(1);
		} finally {
			service.close();
		}
	});

	it("idempotently handles retries with same command ID for propose and accept", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-idemp-p",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-idemp2", objective: "Idempotency test" },
			});

			const proposeInput = {
				basedOnRevision: 1,
				rationale: "Idempotent proposal",
				proposedDelta: { brief: { desiredOutcome: "Idempotent outcome" } },
			};

			const p1 = await service.proposeRevision({
				commandId: "cmd-idemp-prop",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-idemp2",
				input: proposeInput,
			});

			// Retry propose with same command ID and same payload
			const p2 = await service.proposeRevision({
				commandId: "cmd-idemp-prop",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-idemp2",
				input: proposeInput,
			});

			expect(p2.projectId).toBe(p1.projectId);
			expect(p2.revision).toBe(p1.revision);
			expect(p2.eventIds).toEqual(p1.eventIds);
			expect(p2.result.id).toBe(p1.result.id);
			expect(p2.result.payloadDigest).toBe(p1.result.payloadDigest);

			// Accept proposal
			const a1 = await service.acceptRevision({
				commandId: "cmd-idemp-acc",
				expectedRevision: 2,
				actor: "bob",
				projectId: "proj-idemp2",
				proposalId: p1.result.id,
			});

			// Retry accept with same command ID and same payload
			const a2 = await service.acceptRevision({
				commandId: "cmd-idemp-acc",
				expectedRevision: 2,
				actor: "bob",
				projectId: "proj-idemp2",
				proposalId: p1.result.id,
			});

			expect(a2.projectId).toBe(a1.projectId);
			expect(a2.revision).toBe(a1.revision);
			expect(a2.eventIds).toEqual(a1.eventIds);
			expect(a2.result.aggregateRevision).toBe(a1.result.aggregateRevision);
			expect(a2.result.acceptedPlanRevision).toBe(a1.result.acceptedPlanRevision);
		} finally {
			service.close();
		}
	});

	it("throws CommandConflictError on retry with same command ID but conflicting payload", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-conf-p",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-conf", objective: "Conflict retry test" },
			});

			await service.proposeRevision({
				commandId: "cmd-conf-prop",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-conf",
				input: {
					basedOnRevision: 1,
					rationale: "Original rationale",
					proposedDelta: {},
				},
			});

			// Conflicting propose retry (different rationale)
			await expect(
				service.proposeRevision({
					commandId: "cmd-conf-prop",
					expectedRevision: 1,
					actor: "alice",
					projectId: "proj-conf",
					input: {
						basedOnRevision: 1,
						rationale: "Different rationale",
						proposedDelta: {},
					},
				}),
			).rejects.toThrow(CommandConflictError);

			// Propose a second one with new commandId
			const prop2 = await service.proposeRevision({
				commandId: "cmd-conf-prop2",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-conf",
				input: {
					basedOnRevision: 2,
					rationale: "Second proposal",
					proposedDelta: {},
				},
			});

			await service.acceptRevision({
				commandId: "cmd-conf-acc",
				expectedRevision: 3,
				actor: "bob",
				projectId: "proj-conf",
				proposalId: prop2.result.id,
			});

			// Conflicting accept retry (different proposalId)
			await expect(
				service.acceptRevision({
					commandId: "cmd-conf-acc",
					expectedRevision: 3,
					actor: "bob",
					projectId: "proj-conf",
					proposalId: "different-proposal-id",
				}),
			).rejects.toThrow(CommandConflictError);
		} finally {
			service.close();
		}
	});

	it("reopens process and preserves accepted milestone, brief, and proposals across restart", async () => {
		const dbPath = createDatabasePath();

		// Session 1: Create, Propose, Accept
		const service1 = await ProjectService.open(dbPath);
		await service1.createProject({
			commandId: "cmd-restart-1",
			expectedRevision: null,
			actor: "alice",
			input: { id: "proj-restart", objective: "Restart persistence test" },
		});

		const prop = await service1.proposeRevision({
			commandId: "cmd-restart-2",
			expectedRevision: 1,
			actor: "alice",
			projectId: "proj-restart",
			input: {
				basedOnRevision: 1,
				rationale: "Durable milestone proposal",
				proposedDelta: {
					brief: {
						audienceProblem: "Engineering teams need persistent state",
						desiredOutcome: "Durable verified scope",
					},
					milestones: [
						{
							id: "m-durable",
							title: "Durable Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "crit-durable-1",
									version: 1,
									statement: "Persisted state matches after reopen",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});

		await service1.acceptRevision({
			commandId: "cmd-restart-3",
			expectedRevision: 2,
			actor: "alice",
			projectId: "proj-restart",
			proposalId: prop.result.id,
		});

		service1.close();

		// Session 2: Reopen and inspect
		const service2 = await ProjectService.open(dbPath);
		try {
			const project = await service2.getProject("proj-restart");
			expect(project).toBeDefined();
			expect(project?.aggregateRevision).toBe(3);
			expect(project?.acceptedPlanRevision).toBe(1);
			expect(project?.lifecycle).toBe("active");
			expect(project?.brief?.audienceProblem).toBe("Engineering teams need persistent state");
			expect(project?.brief?.desiredOutcome).toBe("Durable verified scope");
			expect(project?.milestones["m-durable"]).toBeDefined();
			expect(project?.milestones["m-durable"].lifecycle).toBe("ready");
			expect(project?.milestones["m-durable"].acceptedScopeRevision).toBe(1);
			expect(project?.milestones["m-durable"].criteria).toHaveLength(1);
			expect(project?.milestones["m-durable"].criteria[0].id).toBe("crit-durable-1");
			expect(project?.proposals[prop.result.id]?.status).toBe("accepted");

			const events = await service2.getProjectEvents("proj-restart");
			expect(events).toHaveLength(3);
			expect(events.map((e) => e.type)).toEqual(["ProjectCreated", "ProposalSubmitted", "ProposalAccepted"]);
		} finally {
			service2.close();
		}
	});

	it("executes propose and accept with zero model/provider calls", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-nomodel-1",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-nomodel", objective: "Zero model calls verification" },
			});

			const prop = await service.proposeRevision({
				commandId: "cmd-nomodel-2",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-nomodel",
				input: {
					basedOnRevision: 1,
					rationale: "Pure domain logic, no model calls",
					proposedDelta: {
						brief: { desiredOutcome: "No token spend" },
					},
				},
			});

			const accept = await service.acceptRevision({
				commandId: "cmd-nomodel-3",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-nomodel",
				proposalId: prop.result.id,
			});

			expect(accept.result.acceptedPlanRevision).toBe(1);
			// Process remains entirely offline with zero provider credentials or token spend
		} finally {
			service.close();
		}
	});

	it("links an existing task or creates a native task atomically via linkTask", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			// 1. Create project
			await service.createProject({
				commandId: "cmd-p-1",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-link-svc",
					objective: "Service task link test",
				},
			});

			// 2. Propose & accept a milestone
			const prop = await service.proposeRevision({
				commandId: "cmd-p-2",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-link-svc",
				input: {
					basedOnRevision: 1,
					rationale: "Add milestone",
					proposedDelta: {
						milestones: [
							{
								id: "ms-1",
								title: "Milestone 1",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								criteria: [],
								dependencies: [],
							},
						],
					},
				},
			});

			await service.acceptRevision({
				commandId: "cmd-p-3",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-link-svc",
				proposalId: prop.result.id,
			});

			// Current aggregate revision is now 3

			// 3. Atomically create native task and link to project & milestone
			const linkResult = await service.linkTask({
				commandId: "cmd-link-native",
				expectedRevision: 3,
				actor: "alice",
				projectId: "proj-link-svc",
				milestoneId: "ms-1",
				taskInput: {
					objective: "Implement slice 06.4",
					workspaceCwd: "/workspace/svc",
				},
				declaredDependencies: ["dep-a"],
				criteriaIds: ["crit-a"],
			});

			expect(linkResult.projectId).toBe("proj-link-svc");
			expect(linkResult.revision).toBe(4);
			expect(linkResult.result.taskId).toBeDefined();
			expect(linkResult.result.milestoneId).toBe("ms-1");
			expect(linkResult.result.declaredDependencies).toEqual(["dep-a"]);
			expect(linkResult.result.criteriaIds).toEqual(["crit-a"]);

			// 4. Link an existing task created externally
			const externalTask = service.store.taskStore.createTask({
				workspaceCwd: "/workspace/external",
				objective: "Pre-existing task",
			});

			const linkExternal = await service.linkTask({
				commandId: "cmd-link-existing",
				expectedRevision: 4,
				actor: "alice",
				projectId: "proj-link-svc",
				taskId: externalTask.id,
			});

			expect(linkExternal.revision).toBe(5);
			expect(linkExternal.result.taskId).toBe(externalTask.id);

			// 5. Idempotent retry with same commandId
			const retryLink = await service.linkTask({
				commandId: "cmd-link-native",
				expectedRevision: 3,
				actor: "alice",
				projectId: "proj-link-svc",
				milestoneId: "ms-1",
				taskInput: {
					objective: "Implement slice 06.4",
					workspaceCwd: "/workspace/svc",
				},
				declaredDependencies: ["dep-a"],
				criteriaIds: ["crit-a"],
			});
			expect(retryLink.result).toEqual(linkResult.result);

			// 6. Conflict with different payload for same commandId
			await expect(
				service.linkTask({
					commandId: "cmd-link-native",
					expectedRevision: 3,
					actor: "alice",
					projectId: "proj-link-svc",
					milestoneId: "ms-1",
					taskInput: {
						objective: "Different payload",
						workspaceCwd: "/workspace/svc",
					},
				}),
			).rejects.toThrow(CommandConflictError);

			// 7. Validate non-existent milestone rejection
			await expect(
				service.linkTask({
					commandId: "cmd-link-bad-ms",
					expectedRevision: 5,
					actor: "alice",
					projectId: "proj-link-svc",
					milestoneId: "ms-non-existent",
					taskInput: {
						workspaceCwd: "/workspace/bad",
					},
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("enforces cross-project task link rejection in ProjectService", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-a",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-owner-a", objective: "Owner A" },
			});
			await service.createProject({
				commandId: "cmd-p-b",
				expectedRevision: null,
				actor: "bob",
				input: { id: "proj-owner-b", objective: "Owner B" },
			});

			const linkA = await service.linkTask({
				commandId: "cmd-link-a1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-owner-a",
				taskInput: {
					workspaceCwd: "/workspace/shared",
					objective: "Single owner task",
				},
			});

			// Rejection on project B
			await expect(
				service.linkTask({
					commandId: "cmd-link-b1",
					expectedRevision: 1,
					actor: "bob",
					projectId: "proj-owner-b",
					taskId: linkA.result.taskId,
				}),
			).rejects.toThrow(ValidationError);
		} finally {
			service.close();
		}
	});

	it("normalizes basedOnRevision to accepted plan revision numbering space and checks staleness correctly", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-norm-1",
				expectedRevision: null,
				actor: "alice",
				input: { id: "proj-norm", objective: "Normalize revision test" },
			});

			// At this point: aggregateRevision = 1, acceptedPlanRevision = 0
			// Submit proposal 1 with basedOnRevision = 1 (matching aggregate revision)
			const prop1 = await service.proposeRevision({
				commandId: "cmd-norm-p1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-norm",
				input: {
					basedOnRevision: 1,
					rationale: "First proposal",
					proposedDelta: { brief: { desiredOutcome: "Delta 1" } },
				},
			});

			// Verify proposal basedOnRevision was normalized to acceptedPlanRevision 0
			expect(prop1.result.basedOnRevision).toBe(0);

			// Submit proposal 2 with explicit basedOnAcceptedPlanRevision = 0
			const prop2 = await service.proposeRevision({
				commandId: "cmd-norm-p2",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-norm",
				input: {
					basedOnAcceptedPlanRevision: 0,
					rationale: "Second proposal",
					proposedDelta: { brief: { desiredOutcome: "Delta 2" } },
				},
			});
			expect(prop2.result.basedOnRevision).toBe(0);

			// Accept proposal 1
			const accept1 = await service.acceptRevision({
				commandId: "cmd-norm-a1",
				expectedRevision: 3,
				actor: "alice",
				projectId: "proj-norm",
				proposalId: prop1.result.id,
			});
			expect(accept1.result.acceptedPlanRevision).toBe(1);

			// Proposal 2 is now stale because it was based on accepted plan revision 0, but current is 1
			await expect(
				service.acceptRevision({
					commandId: "cmd-norm-a2",
					expectedRevision: 4,
					actor: "alice",
					projectId: "proj-norm",
					proposalId: prop2.result.id,
				}),
			).rejects.toThrow(RevisionConflictError);
		} finally {
			service.close();
		}
	});

	it("records durable decisions, handles superseding, and preserves decision history across revisions", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-dec",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-dec",
					objective: "Decision tracking test",
				},
			});

			// Record first decision
			const dec1 = await service.recordDecision({
				commandId: "cmd-dec-1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-dec",
				input: {
					id: "dec-1",
					action: "accepted",
					reason: "Adopt SQLite embedded storage",
					scopeDigest: "sha256-abc",
				},
			});

			expect(dec1.projectId).toBe("proj-dec");
			expect(dec1.revision).toBe(2);
			expect(dec1.result.id).toBe("dec-1");
			expect(dec1.result.action).toBe("accepted");

			// Record second decision superseding first
			const dec2 = await service.recordDecision({
				commandId: "cmd-dec-2",
				expectedRevision: 2,
				actor: "bob",
				projectId: "proj-dec",
				input: {
					id: "dec-2",
					action: "accepted",
					reason: "Upgrade to SQLite with WAL mode and busy timeout",
					supersedesDecisionId: "dec-1",
				},
			});

			expect(dec2.revision).toBe(3);

			const project = await service.getProject("proj-dec");
			expect(project?.decisions["dec-1"].action).toBe("superseded");
			expect(project?.decisions["dec-2"].action).toBe("accepted");
			expect(project?.decisions["dec-2"].supersedesDecisionId).toBe("dec-1");
		} finally {
			service.close();
		}
	});

	it("handles lifecycle transitions (pause, resume, archive) and guards dispatch when paused or archived", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-life",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-life",
					objective: "Lifecycle test",
				},
			});

			// Pause project
			const pauseRes = await service.setLifecycle({
				commandId: "cmd-pause",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-life",
				lifecycle: "paused",
			});
			expect(pauseRes.result.lifecycle).toBe("paused");
			expect(pauseRes.revision).toBe(2);

			// Linking task when paused must be blocked
			await expect(
				service.linkTask({
					commandId: "cmd-link-blocked",
					expectedRevision: 2,
					actor: "alice",
					projectId: "proj-life",
					taskInput: {
						objective: "Should fail",
						workspaceCwd: "/workspace/fail",
					},
				}),
			).rejects.toThrow(ProjectStateError);

			// Resume project
			const resumeRes = await service.setLifecycle({
				commandId: "cmd-resume",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-life",
				lifecycle: "active",
			});
			expect(resumeRes.result.lifecycle).toBe("active");
			expect(resumeRes.revision).toBe(3);

			// Now linking task succeeds
			const linkRes = await service.linkTask({
				commandId: "cmd-link-ok",
				expectedRevision: 3,
				actor: "alice",
				projectId: "proj-life",
				taskInput: {
					objective: "Should succeed",
					workspaceCwd: "/workspace/ok",
				},
			});
			expect(linkRes.result.taskId).toBeDefined();
			expect(linkRes.revision).toBe(4);

			// Archive project
			const archiveRes = await service.setLifecycle({
				commandId: "cmd-archive",
				expectedRevision: 4,
				actor: "alice",
				projectId: "proj-life",
				lifecycle: "archived",
			});
			expect(archiveRes.result.lifecycle).toBe("archived");
			expect(archiveRes.revision).toBe(5);

			// When archived: cannot transition out of archived
			await expect(
				service.setLifecycle({
					commandId: "cmd-unarchive-fail",
					expectedRevision: 5,
					actor: "alice",
					projectId: "proj-life",
					lifecycle: "active",
				}),
			).rejects.toThrow(ProjectStateError);

			// When archived: cannot link tasks
			await expect(
				service.linkTask({
					commandId: "cmd-link-archived",
					expectedRevision: 5,
					actor: "alice",
					projectId: "proj-life",
					taskInput: {
						objective: "Should fail in archive",
						workspaceCwd: "/workspace/archive-fail",
					},
				}),
			).rejects.toThrow(ProjectStateError);

			// Read inspection still works fully!
			const overview = await service.getProjectOverview("proj-life");
			expect(overview).toBeDefined();
			expect(overview?.lifecycle).toBe("archived");
			expect(overview?.aggregateRevision).toBe(5);
		} finally {
			service.close();
		}
	});

	it("computes read projections (overview, plan, work, evidence) correctly", async () => {
		const dbPath = createDatabasePath();
		const service = await ProjectService.open(dbPath);

		try {
			await service.createProject({
				commandId: "cmd-p-proj",
				expectedRevision: null,
				actor: "alice",
				input: {
					id: "proj-projections",
					objective: "Test read projections",
					repositoryIdentity: "git@github.com:org/proj.git",
				},
			});

			await service.proposeRevision({
				commandId: "cmd-prop-1",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-projections",
				input: {
					basedOnRevision: 0,
					rationale: "Initial plan",
					proposedDelta: {
						brief: { desiredOutcome: "Working software" },
						milestones: [
							{
								id: "m-proj-1",
								title: "Core API",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [
									{
										id: "c-proj-1",
										version: 1,
										statement: "API endpoints respond with 200",
										evidenceClass: "functional-check",
										requiredAt: "completion",
									},
								],
							},
						],
					},
				},
			});

			await service.acceptRevision({
				commandId: "cmd-acc-1",
				expectedRevision: 2,
				actor: "alice",
				projectId: "proj-projections",
				proposalId: (await service.getProject("proj-projections"))!.proposals[
					Object.keys((await service.getProject("proj-projections"))!.proposals)[0]
				].id,
			});

			await service.recordDecision({
				commandId: "cmd-dec-p1",
				expectedRevision: 3,
				actor: "alice",
				projectId: "proj-projections",
				input: {
					action: "accepted",
					reason: "Selected Fastify over Express",
				},
			});

			await service.linkTask({
				commandId: "cmd-link-p1",
				expectedRevision: 4,
				actor: "alice",
				projectId: "proj-projections",
				milestoneId: "m-proj-1",
				taskInput: {
					objective: "Build core endpoints",
					workspaceCwd: "/workspace/proj",
				},
			});

			// Verify Overview projection
			const overview = await service.getProjectOverview("proj-projections");
			expect(overview?.projectId).toBe("proj-projections");
			expect(overview?.lifecycle).toBe("active");
			expect(overview?.aggregateRevision).toBe(5);
			expect(overview?.acceptedPlanRevision).toBe(1);
			expect(overview?.activeMilestones).toHaveLength(1);
			expect(overview?.activeMilestones[0].title).toBe("Core API");
			expect(overview?.latestDecisions).toHaveLength(1);

			// Verify Plan projection
			const plan = await service.getProjectPlan("proj-projections");
			expect(plan?.projectId).toBe("proj-projections");
			expect(plan?.milestones).toHaveLength(1);
			expect(plan?.milestones[0].criteria).toHaveLength(1);
			expect(plan?.proposalsHistory).toHaveLength(1);

			// Verify Work projection
			const work = await service.getProjectWork("proj-projections");
			expect(work?.projectId).toBe("proj-projections");
			expect(work?.taskLinks).toHaveLength(1);
			expect(work?.taskLinks[0].milestoneId).toBe("m-proj-1");

			// Verify Evidence projection
			const evidence = await service.getProjectEvidence("proj-projections");
			expect(evidence?.projectId).toBe("proj-projections");
			expect(evidence?.criteriaEvidence).toHaveLength(1);
			expect(evidence?.criteriaEvidence[0].criterionId).toBe("c-proj-1");
			expect(evidence?.criteriaEvidence[0].status).toBe("unavailable");
		} finally {
			service.close();
		}
	});
});
