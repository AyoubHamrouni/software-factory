import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { ProjectService, ProjectStateError, RevisionConflictError, ValidationError } from "../src/project/service.ts";
import { buildSourceContext, projectSourcesToFactStore } from "../src/project/source-context.ts";

describe("Source and Assumption Lifecycle (08.1)", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;
	let service: ProjectService;
	let dbPath: string;

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "project-source-context-test-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		dbPath = join(tempDir, "runtime.sqlite");
		service = await ProjectService.open(dbPath);
	});

	afterEach(() => {
		service.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function setupProjectWithBrief(projectId = "proj-src-1") {
		await service.createProject({
			commandId: "cmd-init",
			expectedRevision: null,
			actor: "lead",
			input: {
				id: projectId,
				objective: "Build a sourced service",
				brief: {
					version: 1,
					objective: "Build a sourced service",
					constraints: ["No network in sandbox"],
					nonGoals: ["Cloud deployment"],
					unresolvedAssumptions: [
						"Local SQLite performance is sufficient for 100k events",
						"Developers have Node 22+ installed",
					],
					proposer: "lead",
					createdAt: new Date().toISOString(),
				},
			},
		});
	}

	it("records a source reference with content hash, provenance, and access scope", async () => {
		await setupProjectWithBrief();

		const res = await service.recordSourceReference({
			commandId: "cmd-src-1",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-spec-1",
				uri: "file:///docs/spec.md",
				digest: "sha256:abcd1234",
				provenance: "product-spec",
				accessScope: "project:proj-src-1",
			},
		});

		expect(res.revision).toBe(2);
		expect(res.result.id).toBe("src-spec-1");
		expect(res.result.revoked).toBe(false);

		const project = await service.getProject("proj-src-1");
		expect(project?.sources["src-spec-1"]).toEqual({
			id: "src-spec-1",
			uri: "file:///docs/spec.md",
			digest: "sha256:abcd1234",
			provenance: "product-spec",
			accessScope: "project:proj-src-1",
			collectedAt: expect.any(String),
			revoked: false,
		});

		// CAS check: wrong expected revision fails
		await expect(
			service.recordSourceReference({
				commandId: "cmd-src-wrong-cas",
				expectedRevision: 1, // Current is 2
				actor: "lead",
				projectId: "proj-src-1",
				input: {
					id: "src-spec-2",
					uri: "file:///docs/spec2.md",
					digest: "sha256:efgh5678",
					provenance: "product-spec",
					accessScope: "project:proj-src-1",
				},
			}),
		).rejects.toThrow(RevisionConflictError);

		// Idempotency: exact duplicate command returns original result
		const duplicate = await service.recordSourceReference({
			commandId: "cmd-src-1",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-spec-1",
				uri: "file:///docs/spec.md",
				digest: "sha256:abcd1234",
				provenance: "product-spec",
				accessScope: "project:proj-src-1",
			},
		});
		expect(duplicate.revision).toBe(2);
		expect(duplicate.result.id).toBe("src-spec-1");
	});

	it("stores text content in ArtifactStore and binds content-addressed SHA-256 digest", async () => {
		await setupProjectWithBrief();

		const content = "# Architecture Document\n\nAll components communicate through SQLite events.\n";
		const res = await service.recordSourceReference({
			commandId: "cmd-src-content",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-arch-doc",
				uri: "local:notes/architecture.md",
				content,
				provenance: "architectural-note",
				accessScope: "project:proj-src-1",
			},
			artifactStore,
		});

		expect(res.result.digest).toMatch(/^[a-f0-9]{64}$/);
		expect(artifactStore.has(res.result.digest)).toBe(true);

		const loaded = artifactStore.getText({ sha256: res.result.digest });
		expect(loaded).toBe(content);
	});

	it("revokes a source reference and records revocation reason", async () => {
		await setupProjectWithBrief();

		await service.recordSourceReference({
			commandId: "cmd-src-to-revoke",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-deprecated",
				uri: "file:///docs/v1-spec.md",
				digest: "sha256:old-digest",
				provenance: "deprecated-spec",
				accessScope: "project:proj-src-1",
			},
		});

		const revokeRes = await service.revokeSourceReference({
			commandId: "cmd-revoke-1",
			expectedRevision: 2,
			actor: "lead",
			projectId: "proj-src-1",
			sourceId: "src-deprecated",
			reason: "Superseded by v2 specification",
		});

		expect(revokeRes.revision).toBe(3);
		expect(revokeRes.result.revoked).toBe(true);

		const project = await service.getProject("proj-src-1");
		expect(project?.sources["src-deprecated"].revoked).toBe(true);

		// Revoking a non-existent or already revoked source fails
		await expect(
			service.revokeSourceReference({
				commandId: "cmd-revoke-again",
				expectedRevision: 3,
				actor: "lead",
				projectId: "proj-src-1",
				sourceId: "src-deprecated",
			}),
		).rejects.toThrow(ValidationError);
	});

	it("projects sources into disposable FactStore and excludes revoked sources", async () => {
		await setupProjectWithBrief();

		// Record source 1 with content
		await service.recordSourceReference({
			commandId: "cmd-src-f1",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-active-1",
				uri: "notes/ux-guide.md",
				content: "Use dark theme by default.",
				provenance: "ux-guidelines",
				accessScope: "project:proj-src-1",
			},
			artifactStore,
		});

		// Record source 2
		await service.recordSourceReference({
			commandId: "cmd-src-f2",
			expectedRevision: 2,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-active-2",
				uri: "file:///api/contract.json",
				digest: "sha256:contract-hash",
				provenance: "api-contract",
				accessScope: "project:proj-src-1",
			},
		});

		// Record source 3 and revoke it
		await service.recordSourceReference({
			commandId: "cmd-src-f3",
			expectedRevision: 3,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-will-revoke",
				uri: "notes/old-ideas.md",
				digest: "sha256:old-ideas-hash",
				provenance: "brainstorming",
				accessScope: "project:proj-src-1",
			},
		});

		await service.revokeSourceReference({
			commandId: "cmd-src-revoke-f3",
			expectedRevision: 4,
			actor: "lead",
			projectId: "proj-src-1",
			sourceId: "src-will-revoke",
			reason: "Outdated ideas",
		});

		const project = (await service.getProject("proj-src-1"))!;

		// Project into FactStore
		const factStore = projectSourcesToFactStore(project, { artifactStore });
		const facts = factStore.factsFor();

		expect(facts).toHaveLength(2);
		expect(facts.map((f) => f.id)).toContain("src-active-1");
		expect(facts.map((f) => f.id)).toContain("src-active-2");
		expect(facts.map((f) => f.id)).not.toContain("src-will-revoke");

		const uxFact = facts.find((f) => f.id === "src-active-1")!;
		expect(uxFact.claim).toBe("Use dark theme by default.");
		expect(uxFact.source.uri).toBe("notes/ux-guide.md");
		expect(uxFact.invalidation.kind).toBe("explicit-revoke");
	});

	it("rebuilds identical context after process restart from SQLite events", async () => {
		await setupProjectWithBrief();

		await service.recordSourceReference({
			commandId: "cmd-persist-1",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-persist-1",
				uri: "docs/security.md",
				content: "All writes must pass capability check.",
				provenance: "security-policy",
				accessScope: "project:proj-src-1",
			},
			artifactStore,
		});

		// Simulate restart by closing service and reopening
		service.close();
		const restartedService = await ProjectService.open(dbPath);

		const project = (await restartedService.getProject("proj-src-1"))!;
		expect(project.sources["src-persist-1"]).toBeDefined();
		expect(project.sources["src-persist-1"].revoked).toBe(false);

		// Rebuild FactStore from reopened snapshot
		const factStore = projectSourcesToFactStore(project, { artifactStore });
		const facts = factStore.factsFor();
		expect(facts).toHaveLength(1);
		expect(facts[0].id).toBe("src-persist-1");
		expect(facts[0].claim).toBe("All writes must pass capability check.");

		restartedService.close();
	});

	it("compiles structured source context including unresolved assumptions from brief", async () => {
		await setupProjectWithBrief();

		await service.recordSourceReference({
			commandId: "cmd-ctx-1",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			input: {
				id: "src-ctx-1",
				uri: "docs/readme.md",
				content: "User guide and introductory documentation.",
				provenance: "documentation",
				accessScope: "project:proj-src-1",
			},
			artifactStore,
		});

		const project = (await service.getProject("proj-src-1"))!;
		const sourceContext = buildSourceContext(project, { artifactStore });

		expect(sourceContext.projectId).toBe("proj-src-1");
		expect(sourceContext.sources).toHaveLength(1);
		expect(sourceContext.sources[0].id).toBe("src-ctx-1");
		expect(sourceContext.sources[0].content).toBe("User guide and introductory documentation.");
		expect(sourceContext.unresolvedAssumptions).toEqual([
			"Local SQLite performance is sufficient for 100k events",
			"Developers have Node 22+ installed",
		]);
	});

	it("blocks source mutations when project is paused or archived", async () => {
		await setupProjectWithBrief();

		// Pause project
		await service.setLifecycle({
			commandId: "cmd-pause",
			expectedRevision: 1,
			actor: "lead",
			projectId: "proj-src-1",
			lifecycle: "paused",
		});

		// Attempt to record source reference on paused project must throw ProjectStateError
		await expect(
			service.recordSourceReference({
				commandId: "cmd-src-fail",
				expectedRevision: 2,
				actor: "lead",
				projectId: "proj-src-1",
				input: {
					id: "src-fail",
					uri: "docs/fail.md",
					digest: "sha256:fail",
					provenance: "test",
					accessScope: "project:proj-src-1",
				},
			}),
		).rejects.toThrow(ProjectStateError);
	});
});
