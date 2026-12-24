import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CommandConflictError,
	IdempotencyConflictError,
	ProjectAlreadyExistsError,
	type ProjectEvent,
	ProjectNotFoundError,
	ProjectStore,
	RevisionConflictError,
	reduceProjectEvents,
	type TaskLink,
	ValidationError,
} from "../src/project/index.ts";

const temporaryDirectories: string[] = [];

function createDatabasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "project-store-test-"));
	temporaryDirectories.push(directory);
	return join(directory, "runtime.sqlite");
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("reduceProjectEvents", () => {
	it("returns undefined for empty events or events missing ProjectCreated", () => {
		expect(reduceProjectEvents([])).toBeUndefined();
		const orphanedEvent: ProjectEvent = {
			sequence: 1,
			projectId: "p-1",
			type: "BriefUpdated",
			idempotencyKey: "k-1",
			payload: {
				brief: {
					version: 1,
					objective: "test",
					constraints: [],
					nonGoals: [],
					unresolvedAssumptions: [],
					proposer: "alice",
					createdAt: "2026-09-22T00:00:00Z",
				},
			},
			occurredAt: "2026-09-22T00:00:00Z",
		};
		expect(reduceProjectEvents([orphanedEvent])).toBeUndefined();
	});

	it("purely reduces full project lifecycle and domain events", () => {
		const events: ProjectEvent[] = [
			{
				sequence: 1,
				projectId: "proj-1",
				type: "ProjectCreated",
				idempotencyKey: "create-1",
				payload: {
					id: "proj-1",
					ownerReference: "alice",
					objective: "Build runtime",
					repositoryIdentity: "github.com/org/repo",
					policyReference: "default-policy",
				},
				occurredAt: "2026-09-22T10:00:00Z",
			},
			{
				sequence: 2,
				projectId: "proj-1",
				type: "BriefUpdated",
				idempotencyKey: "brief-1",
				payload: {
					brief: {
						version: 1,
						objective: "Build runtime v1",
						constraints: ["strict-sandbox"],
						nonGoals: ["cloud-hosting"],
						unresolvedAssumptions: ["sqlite-performance"],
						proposer: "alice",
						createdAt: "2026-09-22T10:05:00Z",
					},
				},
				occurredAt: "2026-09-22T10:05:00Z",
			},
			{
				sequence: 3,
				projectId: "proj-1",
				type: "SourceReferenceRecorded",
				idempotencyKey: "src-1",
				payload: {
					source: {
						id: "spec-doc",
						uri: "file:///docs/spec.md",
						digest: "sha256:1111",
						provenance: "imported",
						accessScope: "project",
						collectedAt: "2026-09-22T10:06:00Z",
						revoked: false,
					},
				},
				occurredAt: "2026-09-22T10:06:00Z",
			},
			{
				sequence: 4,
				projectId: "proj-1",
				type: "ProposalSubmitted",
				idempotencyKey: "prop-1",
				payload: {
					proposal: {
						id: "prop-1",
						basedOnRevision: 0,
						proposedDelta: {
							brief: { objective: "Deliver Project OS" },
							milestones: [
								{
									id: "m-1",
									title: "Core Storage",
									acceptedScopeRevision: 0,
									criteria: [
										{
											id: "crit-1",
											version: 1,
											statement: "Pass unit tests",
											evidenceClass: "functional-check",
											requiredAt: "completion",
										},
									],
									dependencies: [],
									lifecycle: "draft",
								},
							],
						},
						rationale: "Initial delivery slice",
						proposer: "alice",
						payloadDigest: "sha256:2222",
						status: "proposed",
						createdAt: "2026-09-22T10:10:00Z",
					},
				},
				occurredAt: "2026-09-22T10:10:00Z",
			},
			{
				sequence: 5,
				projectId: "proj-1",
				type: "ProposalAccepted",
				idempotencyKey: "accept-1",
				payload: {
					proposalId: "prop-1",
					revision: 1,
				},
				occurredAt: "2026-09-22T10:15:00Z",
			},
			{
				sequence: 6,
				projectId: "proj-1",
				type: "DecisionRecorded",
				idempotencyKey: "dec-1",
				payload: {
					decision: {
						id: "dec-1",
						action: "accepted",
						actor: "alice",
						reason: "Initial scope approved",
						scopeDigest: "sha256:2222",
						targetRevision: 1,
						timestamp: "2026-09-22T10:15:00Z",
					},
				},
				occurredAt: "2026-09-22T10:15:00Z",
			},
			{
				sequence: 7,
				projectId: "proj-1",
				type: "TaskLinked",
				idempotencyKey: "link-1",
				payload: {
					taskLink: {
						projectId: "proj-1",
						milestoneId: "m-1",
						taskId: "task-100",
						taskRevision: 1,
						declaredDependencies: [],
						criteriaIds: ["crit-1"],
						disposition: "active",
					},
				},
				occurredAt: "2026-09-22T10:20:00Z",
			},
			{
				sequence: 8,
				projectId: "proj-1",
				type: "ProjectLifecycleChanged",
				idempotencyKey: "life-1",
				payload: { lifecycle: "paused" },
				occurredAt: "2026-09-22T10:25:00Z",
			},
			{
				sequence: 9,
				projectId: "proj-1",
				type: "SourceReferenceRevoked",
				idempotencyKey: "revoke-1",
				payload: { sourceId: "spec-doc" },
				occurredAt: "2026-09-22T10:30:00Z",
			},
		];

		const snapshot = reduceProjectEvents(events);
		expect(snapshot).toBeDefined();
		expect(snapshot?.id).toBe("proj-1");
		expect(snapshot?.objective).toBe("Deliver Project OS");
		expect(snapshot?.aggregateRevision).toBe(9);
		expect(snapshot?.acceptedPlanRevision).toBe(1);
		expect(snapshot?.lifecycle).toBe("paused");
		expect(snapshot?.brief?.objective).toBe("Deliver Project OS");
		expect(snapshot?.proposals["prop-1"].status).toBe("accepted");
		expect(snapshot?.milestones["m-1"].lifecycle).toBe("ready");
		expect(snapshot?.milestones["m-1"].acceptedScopeRevision).toBe(1);
		expect(snapshot?.milestones["m-1"].criteria).toHaveLength(1);
		expect(snapshot?.decisions["dec-1"].action).toBe("accepted");
		expect(snapshot?.taskLinks["task-100"].milestoneId).toBe("m-1");
		expect(snapshot?.sources["spec-doc"].revoked).toBe(true);
	});

	it("sorts out-of-order events before reduction without mutating input array", () => {
		const e1: ProjectEvent = {
			sequence: 1,
			projectId: "proj-sort",
			type: "ProjectCreated",
			idempotencyKey: "sort-1",
			payload: {
				id: "proj-sort",
				ownerReference: "alice",
				objective: "Sort test initial",
				repositoryIdentity: "github.com/org/repo",
			},
			occurredAt: "2026-09-22T10:00:00Z",
		};
		const e2: ProjectEvent = {
			sequence: 2,
			projectId: "proj-sort",
			type: "BriefUpdated",
			idempotencyKey: "sort-2",
			payload: {
				brief: {
					version: 1,
					objective: "Sort test updated",
					constraints: [],
					nonGoals: [],
					unresolvedAssumptions: [],
					proposer: "alice",
					createdAt: "2026-09-22T10:05:00Z",
				},
			},
			occurredAt: "2026-09-22T10:05:00Z",
		};
		const e3: ProjectEvent = {
			sequence: 3,
			projectId: "proj-sort",
			type: "ProjectLifecycleChanged",
			idempotencyKey: "sort-3",
			payload: { lifecycle: "active" },
			occurredAt: "2026-09-22T10:10:00Z",
		};

		// Pass events out of sequence: [e3, e1, e2]
		const outOfOrder = [e3, e1, e2];
		const snapshot = reduceProjectEvents(outOfOrder);

		expect(snapshot).toBeDefined();
		expect(snapshot?.aggregateRevision).toBe(3);
		expect(snapshot?.objective).toBe("Sort test updated");
		expect(snapshot?.lifecycle).toBe("active");

		// Verify input array was not mutated in place
		expect(outOfOrder[0]).toBe(e3);
		expect(outOfOrder[1]).toBe(e1);
		expect(outOfOrder[2]).toBe(e2);
	});

	it("preserves strict event immutability by deep copying criteria arrays on milestone proposal acceptance", () => {
		const originalCriteria = [
			{
				id: "crit-1",
				version: 1,
				statement: "Criterion 1",
				evidenceClass: "functional-check" as const,
				requiredAt: "completion" as const,
			},
		];
		const proposal = {
			id: "prop-1",
			basedOnRevision: 0,
			proposedDelta: {
				milestones: [
					{
						id: "m-1",
						title: "Milestone 1",
						acceptedScopeRevision: 0,
						criteria: originalCriteria,
						dependencies: ["dep-1"],
						lifecycle: "ready" as const,
					},
				],
			},
			rationale: "Initial plan",
			proposer: "alice",
			payloadDigest: "sha256:1",
			status: "proposed" as const,
			createdAt: "2026-09-22T10:00:00Z",
		};

		const events: ProjectEvent[] = [
			{
				sequence: 1,
				projectId: "proj-immut",
				type: "ProjectCreated",
				idempotencyKey: "c-1",
				payload: {
					id: "proj-immut",
					ownerReference: "alice",
					objective: "Immutability test",
					repositoryIdentity: "github.com/org/repo",
				},
				occurredAt: "2026-09-22T10:00:00Z",
			},
			{
				sequence: 2,
				projectId: "proj-immut",
				type: "ProposalSubmitted",
				idempotencyKey: "c-2",
				payload: { proposal },
				occurredAt: "2026-09-22T10:01:00Z",
			},
			{
				sequence: 3,
				projectId: "proj-immut",
				type: "ProposalAccepted",
				idempotencyKey: "c-3",
				payload: { proposalId: "prop-1", revision: 1 },
				occurredAt: "2026-09-22T10:02:00Z",
			},
		];

		const snapshot = reduceProjectEvents(events);
		expect(snapshot).toBeDefined();

		// Verify snapshot criteria is distinct from original event criteria
		const snapshotMilestone = snapshot?.milestones["m-1"];
		expect(snapshotMilestone).toBeDefined();
		expect(snapshotMilestone?.criteria).not.toBe(originalCriteria);
		expect(snapshotMilestone?.criteria[0]).not.toBe(originalCriteria[0]);
		expect(snapshotMilestone?.criteria[0]).toEqual(originalCriteria[0]);

		// Mutating the snapshot's criteria must NOT mutate the original event payload
		snapshotMilestone!.criteria[0].statement = "Mutated statement";
		expect(originalCriteria[0].statement).toBe("Criterion 1");

		snapshotMilestone!.criteria.push({
			id: "crit-2",
			version: 1,
			statement: "Criterion 2",
			evidenceClass: "inspection",
			requiredAt: "in-flight",
		});
		expect(originalCriteria).toHaveLength(1);
	});
});

describe("ProjectStore", () => {
	it("creates a project and records a rebuildable snapshot", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		const created = store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "project-alpha",
				ownerReference: "alice",
				objective: "Deploy core features",
				repositoryIdentity: "git@github.com:org/core.git",
			},
		});

		expect(created.projectId).toBe("project-alpha");
		expect(created.revision).toBe(1);
		expect(created.eventIds).toHaveLength(1);
		expect(created.result.id).toBe("project-alpha");
		expect(created.result.lifecycle).toBe("draft");
		expect(created.result.acceptedPlanRevision).toBe(0);

		// Rebuild snapshot
		const rebuilt = store.rebuildSnapshot("project-alpha");
		expect(rebuilt).toEqual(created.result);

		store.close();
	});

	it("reconstructs project state after process reopen", async () => {
		const dbPath = createDatabasePath();
		const store1 = await ProjectStore.open(dbPath);

		store1.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-reopen",
				ownerReference: "alice",
				objective: "Reopen test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const initial = store1.getProject("proj-reopen");
		expect(initial).toBeDefined();
		store1.close();

		// Reopen on same database file
		const store2 = await ProjectStore.open(dbPath);
		const reopened = store2.getProject("proj-reopen");
		expect(reopened).toEqual(initial);
		expect(store2.listProjects().map((p) => p.id)).toEqual(["proj-reopen"]);

		store2.close();
	});

	it("rebuilds snapshot from events when snapshot cache is missing", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-rebuild",
				ownerReference: "alice",
				objective: "Rebuild test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const original = store.getProject("proj-rebuild");
		expect(original).toBeDefined();

		// Manually delete snapshot row
		store.connection.exec("DELETE FROM project_snapshots WHERE project_id = 'proj-rebuild'");

		// getProject automatically rebuilds from events
		const recovered = store.getProject("proj-rebuild");
		expect(recovered).toEqual(original);

		store.close();
	});

	it("handles command deduplication idempotently and rejects payload conflicts", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		const input = {
			id: "proj-dedup",
			ownerReference: "alice",
			objective: "Deduplication test",
			repositoryIdentity: "git@github.com:org/test.git",
		};

		const first = store.createProject({
			commandId: "cmd-dedup-1",
			actor: "alice",
			input,
		});

		// Same commandId, same payload -> returns original result without re-executing
		const duplicate = store.createProject({
			commandId: "cmd-dedup-1",
			actor: "alice",
			input,
		});

		expect(duplicate.revision).toBe(first.revision);
		expect(duplicate.eventIds).toEqual(first.eventIds);
		expect(store.getEvents("proj-dedup")).toHaveLength(1);

		// Same commandId, different payload -> throws CommandConflictError
		expect(() =>
			store.createProject({
				commandId: "cmd-dedup-1",
				actor: "alice",
				input: { ...input, objective: "Different objective" },
			}),
		).toThrow(CommandConflictError);

		store.close();
	});

	it("strictly handles event idempotency and rejects key conflicts with different payloads", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-1",
			actor: "alice",
			input: {
				id: "proj-ev-idemp",
				ownerReference: "alice",
				objective: "Event idempotency test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const ev1 = store.appendEvent("proj-ev-idemp", {
			type: "ProjectLifecycleChanged",
			idempotencyKey: "key-life-1",
			payload: { lifecycle: "paused" },
		});

		// Same key, same payload -> idempotent return
		const ev2 = store.appendEvent("proj-ev-idemp", {
			type: "ProjectLifecycleChanged",
			idempotencyKey: "key-life-1",
			payload: { lifecycle: "paused" },
		});

		expect(ev2.sequence).toBe(ev1.sequence);
		expect(store.getEvents("proj-ev-idemp")).toHaveLength(2); // ProjectCreated + 1 ProjectLifecycleChanged

		// Same key, different payload -> IdempotencyConflictError
		expect(() =>
			store.appendEvent("proj-ev-idemp", {
				type: "ProjectLifecycleChanged",
				idempotencyKey: "key-life-1",
				payload: { lifecycle: "archived" },
			}),
		).toThrow(IdempotencyConflictError);

		store.close();
	});

	it("strictly enforces revision CAS on mutating commands", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		const created = store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-cas",
				ownerReference: "alice",
				objective: "CAS test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});
		expect(created.revision).toBe(1);

		// Mutating command with matching expectedRevision (1) -> succeeds
		const mutation1 = store.executeCommand({
			commandId: "cmd-mutate-1",
			projectId: "proj-cas",
			expectedRevision: 1,
			actor: "alice",
			input: { newLifecycle: "active" },
			execute: () => ({
				events: [
					{
						type: "ProjectLifecycleChanged",
						idempotencyKey: "cas-life-1",
						payload: { lifecycle: "active" },
					},
				],
				result: "ok",
			}),
		});
		expect(mutation1.revision).toBe(2);

		// Mutating command with stale expectedRevision (1, but current is 2) -> throws RevisionConflictError
		expect(() =>
			store.executeCommand({
				commandId: "cmd-mutate-2",
				projectId: "proj-cas",
				expectedRevision: 1,
				actor: "alice",
				input: { newLifecycle: "paused" },
				execute: () => ({
					events: [
						{
							type: "ProjectLifecycleChanged",
							idempotencyKey: "cas-life-2",
							payload: { lifecycle: "paused" },
						},
					],
					result: "ok",
				}),
			}),
		).toThrow(RevisionConflictError);

		// Mutating non-existent project -> throws ProjectNotFoundError
		expect(() =>
			store.executeCommand({
				commandId: "cmd-mutate-nonexistent",
				projectId: "does-not-exist",
				expectedRevision: 1,
				actor: "alice",
				input: {},
				execute: () => ({ events: [], result: "none" }),
			}),
		).toThrow(ProjectNotFoundError);

		store.close();
	});

	it("links tasks to projects and persists task links", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-link",
				ownerReference: "alice",
				objective: "Task linking test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const taskLink: TaskLink = {
			projectId: "proj-link",
			milestoneId: "m-1",
			taskId: "task-xyz",
			taskRevision: 1,
			declaredDependencies: ["task-abc"],
			criteriaIds: ["crit-1"],
			disposition: "active",
		};

		const linkResult = store.linkTask(taskLink, {
			commandId: "cmd-link-1",
			actor: "alice",
			expectedRevision: 1,
		});

		expect(linkResult.result).toEqual(taskLink);
		expect(store.getTaskLinks("proj-link")).toEqual([taskLink]);
		expect(store.getTaskLink("proj-link", "task-xyz")).toEqual(taskLink);

		store.close();
	});

	it("provides atomic transaction rollback between task creation and project task linking", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-atomic",
				ownerReference: "alice",
				objective: "Atomicity test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const session = {
			kind: "compatibility-transcript" as const,
			workspaceCwd: "/workspace",
			sessionId: "session-abort",
		};

		let attemptedTaskId: string | undefined;

		// Simulated failure in transaction after creating task but before committing link
		expect(() =>
			store.transaction(() => {
				const task = store.taskStore.ensureTask(session);
				attemptedTaskId = task.id;

				// Simulated failure / invariant violation
				throw new Error("Simulated failure during task linking");
			}),
		).toThrow("Simulated failure during task linking");

		// Verify task was rolled back and does not exist
		expect(attemptedTaskId).toBeDefined();
		expect(store.taskStore.getTask(attemptedTaskId!)).toBeUndefined();
		expect(store.getTaskLinks("proj-atomic")).toHaveLength(0);

		// Now test successful atomic creation and linking
		const successResult = store.transaction(() => {
			const task = store.taskStore.ensureTask({
				kind: "compatibility-transcript",
				workspaceCwd: "/workspace",
				sessionId: "session-success",
			});
			const link = store.linkTask({
				projectId: "proj-atomic",
				taskId: task.id,
				taskRevision: task.version,
				declaredDependencies: [],
				criteriaIds: [],
				disposition: "active",
			});
			return { task, link };
		});

		expect(store.taskStore.getTask(successResult.task.id)).toBeDefined();
		expect(store.getTaskLink("proj-atomic", successResult.task.id)).toBeDefined();

		store.close();
	});

	it("enforces CAS precondition when expectedRevision is null, omitted, or invalid", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-cas-checks",
				ownerReference: "alice",
				objective: "CAS checks",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		// 1. createProject throws ProjectAlreadyExistsError when project already exists
		expect(() =>
			store.createProject({
				commandId: "cmd-create-dup",
				actor: "alice",
				input: {
					id: "proj-cas-checks",
					ownerReference: "alice",
					objective: "Duplicate",
					repositoryIdentity: "git@github.com:org/test.git",
				},
			}),
		).toThrow(ProjectAlreadyExistsError);

		// 2. executeCommand with expectedRevision: null throws ProjectAlreadyExistsError when project exists
		expect(() =>
			store.executeCommand({
				commandId: "cmd-null-rev",
				projectId: "proj-cas-checks",
				expectedRevision: null,
				actor: "alice",
				input: {},
				execute: () => ({ events: [], result: "none" }),
			}),
		).toThrow(ProjectAlreadyExistsError);

		// 3. executeCommand with expectedRevision omitted (undefined) throws ProjectNotFoundError for non-existent project
		expect(() =>
			store.executeCommand({
				commandId: "cmd-omit-rev-missing",
				projectId: "missing-project",
				actor: "alice",
				input: {},
				execute: () => ({ events: [], result: "none" }),
			}),
		).toThrow(ProjectNotFoundError);

		// 4. executeCommand with invalid expectedRevision (negative, non-integer) throws Error
		expect(() =>
			store.executeCommand({
				commandId: "cmd-invalid-rev-neg",
				projectId: "proj-cas-checks",
				expectedRevision: -1,
				actor: "alice",
				input: {},
				execute: () => ({ events: [], result: "none" }),
			}),
		).toThrow(/Invalid expectedRevision/);

		expect(() =>
			store.executeCommand({
				commandId: "cmd-invalid-rev-float",
				projectId: "proj-cas-checks",
				expectedRevision: 1.5,
				actor: "alice",
				input: {},
				execute: () => ({ events: [], result: "none" }),
			}),
		).toThrow(/Invalid expectedRevision/);

		store.close();
	});

	it("linkTask rolls back atomically if transaction fails", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-create-1",
			actor: "alice",
			input: {
				id: "proj-link-atomic",
				ownerReference: "alice",
				objective: "Atomic link test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		// Calling linkTask on non-existent project throws ProjectNotFoundError and creates no links or events
		expect(() =>
			store.linkTask({
				projectId: "missing-project",
				taskId: "task-missing",
				taskRevision: 1,
				declaredDependencies: [],
				criteriaIds: [],
				disposition: "active",
			}),
		).toThrow(ProjectNotFoundError);

		expect(store.connection.prepare("SELECT COUNT(*) as count FROM project_task_links").get()).toEqual({ count: 0 });

		store.close();
	});

	it("creates a native task and links it atomically when taskId is omitted", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-p-1",
			actor: "alice",
			input: {
				id: "proj-native-link",
				ownerReference: "alice",
				objective: "Native link test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const result = store.linkTask({
			commandId: "cmd-link-auto-1",
			expectedRevision: 1,
			actor: "alice",
			projectId: "proj-native-link",
			taskInput: {
				objective: "Do atomic work",
				workspaceCwd: "/workspace/atomic",
			},
			declaredDependencies: ["dep-1"],
			criteriaIds: ["crit-1"],
		});

		expect(result.projectId).toBe("proj-native-link");
		expect(result.revision).toBe(2);
		expect(result.result.taskId).toBeDefined();
		expect(result.result.projectId).toBe("proj-native-link");
		expect(result.result.declaredDependencies).toEqual(["dep-1"]);
		expect(result.result.criteriaIds).toEqual(["crit-1"]);

		// Verify task exists in taskStore
		const task = store.taskStore.getTask(result.result.taskId);
		expect(task).toBeDefined();
		expect(task?.objective).toBe("Do atomic work");
		expect(task?.workspace.cwd).toBe("/workspace/atomic");
		expect(task?.sessions).toHaveLength(0);

		// Verify link in snapshot and table
		const project = store.getProject("proj-native-link");
		expect(project?.taskLinks[result.result.taskId]).toBeDefined();
		expect(store.getTaskLink("proj-native-link", result.result.taskId)).toEqual(result.result);

		store.close();
	});

	it("enforces single owning project per task and rejects cross-project linking", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-p-1",
			actor: "alice",
			input: {
				id: "proj-a",
				ownerReference: "alice",
				objective: "Project A",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		store.createProject({
			commandId: "cmd-p-2",
			actor: "bob",
			input: {
				id: "proj-b",
				ownerReference: "bob",
				objective: "Project B",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		// Create native task and link to proj-a
		const linkA = store.linkTask({
			commandId: "cmd-link-a",
			expectedRevision: 1,
			actor: "alice",
			projectId: "proj-a",
			taskInput: {
				workspaceCwd: "/workspace/proj-a",
				objective: "Task owned by Proj A",
			},
		});

		const taskId = linkA.result.taskId;
		expect(taskId).toBeDefined();

		// Attempt to link same taskId to proj-b -> must reject
		expect(() =>
			store.linkTask({
				commandId: "cmd-link-b",
				expectedRevision: 1,
				actor: "bob",
				projectId: "proj-b",
				taskId,
			}),
		).toThrow(/already linked to project 'proj-a'/);

		// Ensure proj-b has no links
		expect(store.getTaskLinks("proj-b")).toHaveLength(0);

		store.close();
	});

	it("rolls back native task creation when project link transaction fails (e.g. CAS conflict or non-existent milestone)", async () => {
		const dbPath = createDatabasePath();
		const store = await ProjectStore.open(dbPath);

		store.createProject({
			commandId: "cmd-p-1",
			actor: "alice",
			input: {
				id: "proj-cas-rollback",
				ownerReference: "alice",
				objective: "Rollback test",
				repositoryIdentity: "git@github.com:org/test.git",
			},
		});

		const tasksBefore = store.connection.prepare("SELECT COUNT(*) as count FROM engineering_tasks").get() as {
			count: number;
		};
		expect(tasksBefore.count).toBe(0);

		// Attempt to link with wrong expectedRevision (CAS conflict)
		expect(() =>
			store.linkTask({
				commandId: "cmd-link-cas-fail",
				expectedRevision: 999, // Stale/wrong revision!
				actor: "alice",
				projectId: "proj-cas-rollback",
				taskInput: {
					workspaceCwd: "/workspace/atomic-rollback",
					objective: "Should not be persisted",
				},
			}),
		).toThrow(RevisionConflictError);

		// Verify task creation was rolled back!
		const tasksAfter = store.connection.prepare("SELECT COUNT(*) as count FROM engineering_tasks").get() as {
			count: number;
		};
		expect(tasksAfter.count).toBe(0);

		// Attempt to link with non-existent milestone
		expect(() =>
			store.linkTask({
				commandId: "cmd-link-milestone-fail",
				expectedRevision: 1,
				actor: "alice",
				projectId: "proj-cas-rollback",
				milestoneId: "non-existent-milestone",
				taskInput: {
					workspaceCwd: "/workspace/atomic-rollback-2",
					objective: "Should also not be persisted",
				},
			}),
		).toThrow(ValidationError);

		const tasksAfterMilestoneFail = store.connection
			.prepare("SELECT COUNT(*) as count FROM engineering_tasks")
			.get() as { count: number };
		expect(tasksAfterMilestoneFail.count).toBe(0);

		store.close();
	});
});
