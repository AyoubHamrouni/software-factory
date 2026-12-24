import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectService } from "../src/project/service.ts";

describe("Project consistency and handoff (08.5)", () => {
	let tempDir: string;
	let service: ProjectService;
	let dbPath: string;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "project-consistency-test-"));
		dbPath = join(tempDir, "runtime.sqlite");
		service = await ProjectService.open(dbPath);
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function setupProjectWithProposal(projectId = "proj-cons-1") {
		await service.createProject({
			commandId: "cmd-create",
			expectedRevision: null,
			actor: "lead",
			input: {
				id: projectId,
				objective: "Build sourced milestone",
				brief: {
					version: 1,
					objective: "Build sourced milestone",
					constraints: ["offline only"],
					nonGoals: ["cloud"],
					unresolvedAssumptions: [],
					proposer: "lead",
					createdAt: new Date().toISOString(),
				},
			},
		});
		await service.recordSourceReference({
			commandId: "cmd-src",
			expectedRevision: 1,
			actor: "lead",
			projectId,
			input: {
				id: "src-1",
				uri: "file:///docs/spec.md",
				digest: "sha256:aaa",
				provenance: "spec",
				accessScope: `project:${projectId}`,
			},
		});
		const proposed = await service.proposeRevision({
			commandId: "cmd-propose",
			expectedRevision: 2,
			actor: "lead",
			projectId,
			input: {
				id: "prop-1",
				basedOnRevision: 2,
				basedOnAcceptedPlanRevision: 0,
				rationale: "initial scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-1",
							title: "Milestone one",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 1,
									statement: "First criterion holds",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		return proposed.result;
	}

	it("08.5a rejects acceptance when the exact proposal hash does not match", async () => {
		const proposal = await setupProjectWithProposal();
		expect(proposal.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
		await expect(
			(service as any).acceptRevision({
				commandId: "cmd-accept-bad-hash",
				expectedRevision: 3,
				expectedPayloadDigest: "0".repeat(64),
				actor: "lead",
				projectId: "proj-cons-1",
				proposalId: "prop-1",
			}),
		).rejects.toThrow(/digest|hash|mismatch/i);
	});

	it("08.5a accepts when the exact proposal hash matches", async () => {
		const proposal = await setupProjectWithProposal("proj-cons-1b");
		const res = await (service as any).acceptRevision({
			commandId: "cmd-accept-good-hash",
			expectedRevision: 3,
			expectedPayloadDigest: proposal.payloadDigest,
			actor: "lead",
			projectId: "proj-cons-1b",
			proposalId: "prop-1",
		});
		expect(res.revision).toBeGreaterThan(3);
	});

	it("08.5b revoked source invalidates proposal eligibility and preview", async () => {
		await setupProjectWithProposal("proj-cons-1c");
		// Proposal cites src-1 explicitly
		await service.proposeRevision({
			commandId: "cmd-propose-cited",
			expectedRevision: 3,
			actor: "lead",
			projectId: "proj-cons-1c",
			input: {
				id: "prop-cited",
				basedOnRevision: 3,
				basedOnAcceptedPlanRevision: 0,
				rationale: "cites src",
				proposedDelta: {
					sourceReferences: ["src-1"],
					milestones: [
						{
							id: "m-1",
							title: "Milestone one",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 1,
									statement: "First criterion holds",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		const afterPropose = await service.getProject("proj-cons-1c");
		const revAfterPropose = afterPropose!.aggregateRevision;
		await service.revokeSourceReference({
			commandId: "cmd-revoke",
			expectedRevision: revAfterPropose,
			actor: "lead",
			projectId: "proj-cons-1c",
			sourceId: "src-1",
			reason: "superseded",
		});
		const afterRevoke = await service.getProject("proj-cons-1c");
		const revAfterRevoke = afterRevoke!.aggregateRevision;
		// Acceptance must be refused once the cited source is revoked
		await expect(
			(service as any).acceptRevision({
				commandId: "cmd-accept-revoked",
				expectedRevision: revAfterRevoke,
				actor: "lead",
				projectId: "proj-cons-1c",
				proposalId: "prop-cited",
			}),
		).rejects.toThrow(/revok/i);
		// Preview must surface revoked source ineligibility
		const preview = await service.previewRevision({
			projectId: "proj-cons-1c",
			proposalId: "prop-cited",
		});
		expect(JSON.stringify(preview).toLowerCase()).toMatch(/revok/);
	});

	it("08.5c exports a concise accepted brief and decision history without the PM transcript", async () => {
		await setupProjectWithProposal("proj-cons-1d");
		const afterPropose = await service.getProject("proj-cons-1d");
		const rev = afterPropose!.aggregateRevision;
		await (service as any).acceptRevision({
			commandId: "cmd-accept-brief",
			expectedRevision: rev,
			actor: "lead",
			projectId: "proj-cons-1d",
			proposalId: "prop-1",
		});
		const afterAccept = await service.getProject("proj-cons-1d");
		await service.recordDecision({
			commandId: "cmd-decide",
			expectedRevision: afterAccept!.aggregateRevision,
			actor: "lead",
			projectId: "proj-cons-1d",
			input: { action: "accepted", reason: "scope approved for classroom" },
		});
		const brief = await (service as any).exportAcceptedBrief("proj-cons-1d");
		expect(brief.projectId).toBe("proj-cons-1d");
		expect(brief.objective).toContain("sourced milestone");
		expect(brief.acceptedPlanRevision).toBeGreaterThan(0);
		expect(brief.criteria.length).toBeGreaterThan(0);
		expect(brief.decisions.length).toBeGreaterThan(0);
		expect(JSON.stringify(brief).toLowerCase()).not.toMatch(/transcript/);
		// New constraint appears in later task context via the exported brief
		expect(brief.constraints).toEqual(expect.arrayContaining(["offline only"]));
	});

	it("08.5e exit scenario: React exercise, classroom constraint revision, preserved work", async () => {
		const projectId = "proj-exit-react";
		await service.createProject({
			commandId: "cmd-exit-create",
			expectedRevision: null,
			actor: "lead",
			input: {
				id: projectId,
				objective: "React learning exercise with saved progress",
				brief: {
					version: 1,
					objective: "React learning exercise with saved progress",
					constraints: ["offline fixture only"],
					nonGoals: ["production deploy"],
					unresolvedAssumptions: [],
					proposer: "lead",
					createdAt: new Date().toISOString(),
				},
			},
		});
		await service.recordSourceReference({
			commandId: "cmd-exit-src",
			expectedRevision: 1,
			actor: "lead",
			projectId,
			input: {
				id: "src-lesson",
				uri: "file:///docs/react-lesson.md",
				content: "Interactive exercise: counter with saved progress.",
				provenance: "lesson-notes",
				accessScope: `project:${projectId}`,
			},
		});
		// Propose one React learning exercise and accept it
		const first = await service.proposeRevision({
			commandId: "cmd-exit-propose-1",
			expectedRevision: 2,
			actor: "lead",
			projectId,
			input: {
				id: "prop-exit-1",
				basedOnRevision: 2,
				basedOnAcceptedPlanRevision: 0,
				rationale: "initial React exercise scope",
				proposedDelta: {
					sourceReferences: ["src-lesson"],
					milestones: [
						{
							id: "m-react",
							title: "Interactive exercise with saved progress",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-interactive",
									version: 1,
									statement: "Exercise renders and saves progress locally",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		await (service as any).acceptRevision({
			commandId: "cmd-exit-accept-1",
			expectedRevision: 3,
			expectedPayloadDigest: first.result.payloadDigest,
			actor: "lead",
			projectId,
			proposalId: "prop-exit-1",
		});
		const afterFirstAccept = await service.getProject(projectId);
		// Link and complete the exercise task: completed work must be preserved
		await service.linkTask({
			commandId: "cmd-exit-link",
			expectedRevision: afterFirstAccept!.aggregateRevision,
			actor: "lead",
			projectId,
			milestoneId: "m-react",
			taskInput: { objective: "build exercise", workspaceCwd: tempDir },
			criteriaIds: ["c-interactive"],
		});
		const afterLink = await service.getProject(projectId);
		for (const link of Object.values(afterLink!.taskLinks)) {
			service.store.taskStore.setStatus(link.taskId, "completed");
		}
		await service.recordDecision({
			commandId: "cmd-exit-decide",
			expectedRevision: (await service.getProject(projectId))!.aggregateRevision,
			actor: "lead",
			projectId,
			input: { action: "accepted", reason: "classroom shared-device constraint approved" },
		});
		// Add shared-device classroom constraints as a bounded revision
		const second = await service.proposeRevision({
			commandId: "cmd-exit-propose-2",
			expectedRevision: (await service.getProject(projectId))!.aggregateRevision,
			actor: "lead",
			projectId,
			input: {
				id: "prop-exit-2",
				basedOnRevision: (await service.getProject(projectId))!.aggregateRevision,
				basedOnAcceptedPlanRevision: (await service.getProject(projectId))!.acceptedPlanRevision,
				rationale: "support classroom shared devices",
				proposedDelta: {
					brief: { constraints: ["offline fixture only", "shared-device classroom: progress per learner"] },
					milestones: [
						{
							id: "m-react",
							title: "Interactive exercise with saved progress",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-interactive",
									version: 2,
									statement: "Exercise renders and saves per-learner progress on shared devices",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		// Preview impact before accepting: changed criterion, evidence invalidation, kept work
		const preview = await service.previewRevision({ projectId, proposalId: "prop-exit-2" });
		expect(preview.criteriaDiff.modified.map((c) => c.id)).toContain("c-interactive");
		expect(preview.evidenceInvalidations.map((e) => e.criterionId)).toContain("c-interactive");
		expect(preview.proposalEligible).toBe(true);
		// Accept the bounded revision with hash recheck
		const accepted = await (service as any).acceptRevision({
			commandId: "cmd-exit-accept-2",
			expectedRevision: (await service.getProject(projectId))!.aggregateRevision,
			expectedPayloadDigest: second.result.payloadDigest,
			actor: "lead",
			projectId,
			proposalId: "prop-exit-2",
		});
		expect(accepted.revision).toBeGreaterThan(0);
		// Completed work preserved; changed criterion and decision in later context
		const final = await service.getProject(projectId);
		expect(Object.values(final!.taskLinks).length).toBeGreaterThan(0);
		expect(final!.milestones["m-react"].criteria.find((c) => c.id === "c-interactive")?.version).toBe(2);
		const brief = await (service as any).exportAcceptedBrief(projectId);
		expect(brief.constraints).toEqual(expect.arrayContaining(["shared-device classroom: progress per learner"]));
		expect(brief.decisions.map((d: { reason: string }) => d.reason)).toEqual(
			expect.arrayContaining(["classroom shared-device constraint approved"]),
		);
		expect(brief.criteria.find((c: { id: string }) => c.id === "c-interactive")?.version).toBe(2);
	});

	it("08.5d refuses scope-changing acceptance while a linked task run is active", async () => {
		await setupProjectWithProposal("proj-cons-1e");
		const afterPropose = await service.getProject("proj-cons-1e");
		const rev = afterPropose!.aggregateRevision;
		// Accept initial scope first so milestone m-1 exists
		await (service as any).acceptRevision({
			commandId: "cmd-accept-init",
			expectedRevision: rev,
			actor: "lead",
			projectId: "proj-cons-1e",
			proposalId: "prop-1",
		});
		const afterAccept = await service.getProject("proj-cons-1e");
		// Link an active task to m-1
		await service.linkTask({
			commandId: "cmd-link",
			expectedRevision: afterAccept!.aggregateRevision,
			actor: "lead",
			projectId: "proj-cons-1e",
			milestoneId: "m-1",
			taskInput: { objective: "do work", workspaceCwd: tempDir },
			criteriaIds: ["c-1"],
		});
		const afterLink = await service.getProject("proj-cons-1e");
		// Propose a scope change touching m-1
		await service.proposeRevision({
			commandId: "cmd-propose-change",
			expectedRevision: afterLink!.aggregateRevision,
			actor: "lead",
			projectId: "proj-cons-1e",
			input: {
				id: "prop-change",
				basedOnRevision: afterLink!.aggregateRevision,
				basedOnAcceptedPlanRevision: afterLink!.acceptedPlanRevision,
				rationale: "change scope",
				proposedDelta: {
					milestones: [
						{
							id: "m-1",
							title: "Milestone one changed",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-1",
									version: 2,
									statement: "First criterion holds updated",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			},
		});
		const afterProposeChange = await service.getProject("proj-cons-1e");
		// Linked task is still active -> acceptance must be refused until 09 handoff exists
		await expect(
			(service as any).acceptRevision({
				commandId: "cmd-accept-change",
				expectedRevision: afterProposeChange!.aggregateRevision,
				actor: "lead",
				projectId: "proj-cons-1e",
				proposalId: "prop-change",
			}),
		).rejects.toThrow(/active|reconciliation|in-flight/i);
		// Completing the task unblocks acceptance
		const links = Object.values(afterProposeChange!.taskLinks);
		expect(links.length).toBeGreaterThan(0);
		for (const link of links) {
			service.store.taskStore.setStatus(link.taskId, "completed");
		}
		const afterComplete = await service.getProject("proj-cons-1e");
		const res = await (service as any).acceptRevision({
			commandId: "cmd-accept-change-2",
			expectedRevision: afterComplete!.aggregateRevision,
			actor: "lead",
			projectId: "proj-cons-1e",
			proposalId: "prop-change",
		});
		expect(res.revision).toBeGreaterThan(afterComplete!.aggregateRevision);
	});
});
