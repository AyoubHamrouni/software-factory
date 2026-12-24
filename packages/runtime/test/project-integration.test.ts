import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { WORKTREE_OWNER_MARKER, WorktreeManager, WorktreeOwnershipError } from "../src/isolation/worktree-manager.ts";
import {
	assertSafeIntegrationPath,
	BaseDriftError,
	CandidateIntegrationService,
	type CandidatePatchRecord,
	CheckoutAuthorizationError,
	DirtyBaseError,
	IntegrationTamperError,
	IntegrationVerificationError,
	PatchConflictError,
	StaleAuthorityError,
	UnsafePathError,
} from "../src/project/integration.ts";
import { ProjectService } from "../src/project/service.ts";
import { CommandConflictError, ValidationError } from "../src/project/store.ts";
import { computeWorkspaceTreeDigest } from "../src/verification/runner.ts";
import type { VerificationExecutor, VerificationRequest, VerificationRun } from "../src/verification/types.ts";

const tempRoots: string[] = [];
const services: ProjectService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) {
		service.close();
	}
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "project-integration-test-"));
	tempRoots.push(root);
	return root;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(dir: string): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "test@local");
	git(dir, "config", "user.name", "test");
	writeFileSync(join(dir, "a.txt"), "hello\n");
	writeFileSync(join(dir, "keep.txt"), "keep\n");
	writeFileSync(join(dir, "old.txt"), "same-content\n");
	writeFileSync(join(dir, "img.bin"), Buffer.from([0x62, 0x69, 0x6e, 0x00, 0x01, 0x02, 0x6f, 0x6c, 0x64]));
	writeFileSync(join(dir, "mode.sh"), "echo base\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "init");
	return git(dir, "rev-parse", "HEAD");
}

function makeCandidate(baseDir: string, candDir: string, mutate: (dir: string) => void): void {
	cpSync(baseDir, candDir, {
		recursive: true,
		filter: (src) => !src.split(sep).includes(".git"),
	});
	mutate(candDir);
}

function standardMutations(dir: string): void {
	writeFileSync(join(dir, "a.txt"), "modified\n");
	writeFileSync(join(dir, "added.txt"), "newfile\n");
	rmSync(join(dir, "keep.txt"));
	writeFileSync(join(dir, "renamed.txt"), "same-content\n");
	rmSync(join(dir, "old.txt"));
	writeFileSync(
		join(dir, "img.bin"),
		Buffer.from([
			0x62, 0x69, 0x6e, 0x00, 0x01, 0x02, 0x6e, 0x65, 0x77, 0x2d, 0x70, 0x61, 0x79, 0x6c, 0x6f, 0x61, 0x64, 0x2d,
			0x6c, 0x6f, 0x6e, 0x67, 0x65, 0x72,
		]),
	);
	writeFileSync(join(dir, "mode.sh"), "echo hi\n");
	chmodSync(join(dir, "mode.sh"), 0o755);
	writeFileSync(join(dir, "my file.txt"), "spaced name\n");
}

function liveGrant(): unknown {
	return { taskId: "task-1", capabilities: new Set(["filesystem.read"]), issuedBy: "external-authority" };
}

function snapshotGrant(): unknown {
	return { taskId: "task-1", capabilities: ["filesystem.read"], issuedBy: "external-authority" };
}

async function setupVerifiedProject(
	root: string,
	withCommand: boolean,
): Promise<{
	service: ProjectService;
	artifactStore: ArtifactStore;
}> {
	const dbPath = join(root, "runtime.sqlite");
	const service = await ProjectService.open(dbPath);
	services.push(service);
	const artifactStore = new ArtifactStore(join(root, "artifacts"));
	await service.createProject({
		commandId: "cmd-int-proj",
		expectedRevision: null,
		actor: "tester",
		input: { id: "proj-int", objective: "integration test" },
	});
	const propRes = await service.proposeRevision({
		commandId: "cmd-int-prop",
		expectedRevision: 1,
		actor: "tester",
		projectId: "proj-int",
		input: {
			basedOnRevision: 0,
			rationale: "initial plan",
			proposedDelta: {
				milestones: [
					{
						id: "m-int-1",
						title: "integration milestone",
						acceptedScopeRevision: 0,
						lifecycle: "draft",
						dependencies: [],
						criteria: [
							{
								id: "c-int-1",
								version: 1,
								statement: "checks pass",
								evidenceClass: "functional-check",
								requiredAt: "completion",
								...(withCommand
									? { specification: { command: "node", args: ["-e", "process.exit(0)"], timeoutMs: 5000 } }
									: {}),
							},
						],
					},
				],
			},
		},
	});
	await service.acceptRevision({
		commandId: "cmd-int-acc",
		expectedRevision: 2,
		actor: "tester",
		projectId: "proj-int",
		proposalId: propRes.result.id,
	});
	return { service, artifactStore };
}

function passingExecutor(artifactStore: ArtifactStore): VerificationExecutor & { calls: VerificationRequest[] } {
	const calls: VerificationRequest[] = [];
	return {
		calls,
		async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
			calls.push(request);
			const ref = artifactStore.putText("ok\n");
			const now = new Date().toISOString();
			return {
				runId: `run-${calls.length}`,
				request,
				status: "passed",
				exitCode: 0,
				signal: null,
				stdoutArtifactHash: ref.sha256,
				stderrArtifactHash: null,
				candidateDigestBefore: request.candidateTreeDigest,
				candidateDigestAfter: request.candidateTreeDigest,
				startedAt: now,
				completedAt: now,
				producerIdentity: "host:supervised-process",
			};
		},
	};
}

function failingExecutor(artifactStore: ArtifactStore): VerificationExecutor & { calls: VerificationRequest[] } {
	const passing = passingExecutor(artifactStore);
	return {
		calls: passing.calls,
		async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
			const run = await passing.executeCheck(request);
			return { ...run, status: "failed", exitCode: 1 };
		},
	};
}

function createService(): CandidateIntegrationService {
	return new CandidateIntegrationService({ worktreeManager: new WorktreeManager() });
}

describe("safe candidate integration (09.4)", () => {
	it("captures an exact patch covering modify/add/delete/rename/mode/binary", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		const baseRev = initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const service = createService();

		const record = await service.captureCandidatePatch({
			commandId: "cap-1",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});

		expect(record.baseRevision).toBe(baseRev);
		expect(record.baseWasDirty).toBe(false);
		expect(record.patchDigest).toBe(createHash("sha256").update(record.patch).digest("hex"));
		const byPath = new Map(record.files.map((f) => [f.path, f]));
		expect(byPath.get("a.txt")?.status).toBe("modified");
		expect(byPath.get("added.txt")?.status).toBe("added");
		expect(byPath.get("keep.txt")?.status).toBe("deleted");
		expect(byPath.get("renamed.txt")?.status).toBe("renamed");
		expect(byPath.get("renamed.txt")?.oldPath).toBe("old.txt");
		expect(byPath.get("img.bin")?.binary).toBe(true);
		expect(byPath.get("my file.txt")?.status).toBe("added");
		expect(byPath.get("mode.sh")?.oldMode).toBe("100644");
		expect(byPath.get("mode.sh")?.newMode).toBe("100755");
		expect(record.patch).toContain("rename from old.txt");
		expect(record.patch).toContain("old mode");
		expect(record.patch).toContain("new mode");
		expect(record.patch).toContain("GIT binary patch");
		expect(record.patch).toContain("deleted file mode");

		const replay = await service.captureCandidatePatch({
			commandId: "cap-1",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});
		expect(replay).toEqual(record);

		await expect(
			service.captureCandidatePatch({
				commandId: "cap-1",
				actor: "owner",
				baseRepoPath: base,
				candidatePath: root,
			}),
		).rejects.toBeInstanceOf(CommandConflictError);

		await expect(
			service.captureCandidatePatch({ commandId: "cap-x", actor: "  ", baseRepoPath: base, candidatePath: cand }),
		).rejects.toBeInstanceOf(ValidationError);
	});

	it("refuses a dirty base without explicit input capture, records capture when given", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		writeFileSync(join(base, "a.txt"), "dirty\n");
		const cand = join(root, "cand");
		makeCandidate(base, cand, (dir) => {
			writeFileSync(join(dir, "added.txt"), "newfile\n");
		});
		const service = createService();

		await expect(
			service.captureCandidatePatch({
				commandId: "cap-dirty",
				actor: "owner",
				baseRepoPath: base,
				candidatePath: cand,
			}),
		).rejects.toBeInstanceOf(DirtyBaseError);

		const record = await service.captureCandidatePatch({
			commandId: "cap-dirty-ok",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
			capturedBaseInput: "base had uncommitted a.txt edit before capture",
		});
		expect(record.baseWasDirty).toBe(true);
		expect(record.capturedBaseInput).toBe("base had uncommitted a.txt edit before capture");
	});

	it("refuses an empty patch and nested-repo candidates", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, () => {});
		const service = createService();

		await expect(
			service.captureCandidatePatch({
				commandId: "cap-empty",
				actor: "owner",
				baseRepoPath: base,
				candidatePath: cand,
			}),
		).rejects.toThrow(/no changes/);

		const nested = join(root, "nested");
		makeCandidate(base, nested, (dir) => {
			writeFileSync(join(dir, "added.txt"), "x\n");
		});
		git(nested, "init", "-q", "-b", "main");
		await expect(
			service.captureCandidatePatch({
				commandId: "cap-nested",
				actor: "owner",
				baseRepoPath: base,
				candidatePath: nested,
			}),
		).rejects.toThrow(/nested git repository/);
	});

	it("rejects unsafe patch paths", () => {
		expect(() => assertSafeIntegrationPath("src/ok.ts")).not.toThrow();
		for (const bad of ["", "../evil.txt", "a/../../b", "/abs.txt", ".git/config", "a/.git/hooks/x", "a/\0b"]) {
			expect(() => assertSafeIntegrationPath(bad), bad).toThrow(UnsafePathError);
		}
	});

	it("integrates in an isolated branch/worktree through 07 without touching the user checkout", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		const baseRev = initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();

		const patch = await service.captureCandidatePatch({
			commandId: "cap-happy",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});
		const record = await service.integrateCandidate({
			commandId: "int-happy",
			actor: "owner",
			patch,
			projectId: "proj-int",
			milestoneId: "m-int-1",
			worktreeParentDir: join(root, "iso"),
			verifier: { executor, artifactStore, projectStore: projectService.store },
			liveGrant: liveGrant(),
		});

		expect(record.baseRevision).toBe(baseRev);
		expect(record.assessment.overallStatus).toBe("satisfied");
		expect(executor.calls.length).toBeGreaterThan(0);
		expect(record.integratedTreeDigest).toBe(computeWorkspaceTreeDigest(record.worktreePath));
		expect(record.integratedCommit).toBe(git(record.worktreePath, "rev-parse", "HEAD"));
		expect(git(base, "rev-parse", "HEAD")).toBe(baseRev);
		expect(existsSync(join(base, "added.txt"))).toBe(false);
		expect(readFileSync(join(record.worktreePath, "a.txt"), "utf8")).toBe("modified\n");
		expect(existsSync(join(record.worktreePath, "keep.txt"))).toBe(false);
		const marker = JSON.parse(readFileSync(join(record.worktreePath, WORKTREE_OWNER_MARKER), "utf8")) as {
			managedBy: string;
		};
		expect(marker.managedBy).toBe("engineering-runtime");
		expect(git(record.worktreePath, "status", "--porcelain")).toContain(WORKTREE_OWNER_MARKER);
		expect(existsSync(cand)).toBe(true);

		const replay = await service.integrateCandidate({
			commandId: "int-happy",
			actor: "owner",
			patch,
			projectId: "proj-int",
			milestoneId: "m-int-1",
			worktreeParentDir: join(root, "iso"),
			verifier: { executor, artifactStore, projectStore: projectService.store },
			liveGrant: liveGrant(),
		});
		expect(replay).toEqual(record);

		await service.assertIntegratedIntact({
			worktreePath: record.worktreePath,
			integratedTreeDigest: record.integratedTreeDigest,
		});
	});

	it("refuses a serialized grant snapshot and demands live authority", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-grant",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});

		await expect(
			service.integrateCandidate({
				commandId: "int-snapshot",
				actor: "owner",
				patch,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor, artifactStore, projectStore: projectService.store },
				liveGrant: snapshotGrant(),
			}),
		).rejects.toBeInstanceOf(StaleAuthorityError);
		expect(executor.calls).toHaveLength(0);
	});

	it("refuses base drift and retains the candidate", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		const baseRev = initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-drift",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});

		writeFileSync(join(base, "drift.txt"), "drift\n");
		git(base, "add", "-A");
		git(base, "commit", "-qm", "drift");
		expect(git(base, "rev-parse", "HEAD")).not.toBe(baseRev);

		await expect(
			service.integrateCandidate({
				commandId: "int-drift",
				actor: "owner",
				patch,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor, artifactStore, projectStore: projectService.store },
				liveGrant: liveGrant(),
			}),
		).rejects.toBeInstanceOf(BaseDriftError);
		expect(existsSync(join(cand, "added.txt"))).toBe(true);
	});

	it("refuses non-applicable patches as conflicts and retains the candidate workspace", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		const baseRev = initRepo(base);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();

		const patchText = [
			"diff --git a/a.txt b/a.txt",
			"index ce01362..2e09960 100644",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1 +1 @@",
			"-this line does not exist",
			"+replacement",
			"",
		].join("\n");
		const forged: CandidatePatchRecord = {
			kind: "candidate-patch",
			commandId: "forged",
			actor: "owner",
			baseRepoPath: base,
			baseRevision: baseRev,
			baseWasDirty: false,
			candidatePath: join(root, "cand-missing"),
			candidateDigest: "forged",
			patch: patchText,
			patchDigest: createHash("sha256").update(patchText).digest("hex"),
			files: [{ path: "a.txt", status: "modified", binary: false }],
			createdAt: new Date().toISOString(),
		};

		await expect(
			service.integrateCandidate({
				commandId: "int-conflict",
				actor: "owner",
				patch: forged,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor, artifactStore, projectStore: projectService.store },
				liveGrant: liveGrant(),
			}),
		).rejects.toBeInstanceOf(PatchConflictError);
		expect(git(base, "rev-parse", "--verify", "candidate/int-conflict")).toMatch(/^[0-9a-f]{40}$/);
		expect(existsSync(join(root, "iso", "int-conflict"))).toBe(true);
	});

	it("refuses unsafe paths in a forged patch record before creating anything", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		const baseRev = initRepo(base);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patchText = "diff --git a/../evil.txt b/../evil.txt\n";
		const forged: CandidatePatchRecord = {
			kind: "candidate-patch",
			commandId: "forged-unsafe",
			actor: "owner",
			baseRepoPath: base,
			baseRevision: baseRev,
			baseWasDirty: false,
			candidatePath: join(root, "cand"),
			candidateDigest: "forged",
			patch: patchText,
			patchDigest: createHash("sha256").update(patchText).digest("hex"),
			files: [{ path: "../evil.txt", status: "added", binary: false }],
			createdAt: new Date().toISOString(),
		};

		await expect(
			service.integrateCandidate({
				commandId: "int-unsafe",
				actor: "owner",
				patch: forged,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor, artifactStore, projectStore: projectService.store },
				liveGrant: liveGrant(),
			}),
		).rejects.toBeInstanceOf(UnsafePathError);
		expect(executor.calls).toHaveLength(0);
	});

	it("per-task completion cannot substitute for 07: failed or inconclusive verification refuses", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-07",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});

		const failing = failingExecutor(artifactStore);
		await expect(
			service.integrateCandidate({
				commandId: "int-07-fail",
				actor: "owner",
				patch,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor: failing, artifactStore, projectStore: projectService.store },
				liveGrant: liveGrant(),
				sourceAttempt: { projectId: "proj-int", runId: "run-1", attemptId: "attempt-1" },
			}),
		).rejects.toBeInstanceOf(IntegrationVerificationError);
		expect(failing.calls.length).toBeGreaterThan(0);
		expect(existsSync(join(root, "iso", "int-07-fail"))).toBe(true);

		const { service: inconclusiveService, artifactStore: inconclusiveStore } = await setupVerifiedProject(
			makeRoot(),
			false,
		);
		const inconclusiveExec = passingExecutor(inconclusiveStore);
		await expect(
			service.integrateCandidate({
				commandId: "int-07-inc",
				actor: "owner",
				patch,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso2"),
				verifier: {
					executor: inconclusiveExec,
					artifactStore: inconclusiveStore,
					projectStore: inconclusiveService.store,
				},
				liveGrant: liveGrant(),
				sourceAttempt: { projectId: "proj-int", runId: "run-1", attemptId: "attempt-1" },
			}),
		).rejects.toBeInstanceOf(IntegrationVerificationError);
	});

	it("detects tampering of the integrated result after verification", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-tamper",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});
		const record = await service.integrateCandidate({
			commandId: "int-tamper",
			actor: "owner",
			patch,
			projectId: "proj-int",
			milestoneId: "m-int-1",
			worktreeParentDir: join(root, "iso"),
			verifier: { executor, artifactStore, projectStore: projectService.store },
			liveGrant: liveGrant(),
		});

		writeFileSync(join(record.worktreePath, "a.txt"), "tampered\n");
		await expect(
			service.assertIntegratedIntact({
				worktreePath: record.worktreePath,
				integratedTreeDigest: record.integratedTreeDigest,
			}),
		).rejects.toBeInstanceOf(IntegrationTamperError);
	});

	it("reuses ownership markers and never deletes unrelated target directories", async () => {
		const manager = new WorktreeManager();
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-own",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});

		const occupied = join(root, "iso", "int-own");
		mkdirSync(occupied, { recursive: true });
		writeFileSync(join(occupied, "unrelated.txt"), "do not touch\n");
		await expect(
			service.integrateCandidate({
				commandId: "int-own",
				actor: "owner",
				patch,
				projectId: "proj-int",
				milestoneId: "m-int-1",
				worktreeParentDir: join(root, "iso"),
				verifier: { executor, artifactStore, projectStore: projectService.store },
				liveGrant: liveGrant(),
			}),
		).rejects.toBeInstanceOf(WorktreeOwnershipError);
		expect(readFileSync(join(occupied, "unrelated.txt"), "utf8")).toBe("do not touch\n");

		await expect(manager.removeIsolatedWorkspace(occupied, base)).rejects.toBeInstanceOf(WorktreeOwnershipError);
		expect(readFileSync(join(occupied, "unrelated.txt"), "utf8")).toBe("do not touch\n");

		const record = await service.integrateCandidate({
			commandId: "int-own-ok",
			actor: "owner",
			patch,
			projectId: "proj-int",
			milestoneId: "m-int-1",
			worktreeParentDir: join(root, "iso"),
			verifier: { executor, artifactStore, projectStore: projectService.store },
			liveGrant: liveGrant(),
		});
		expect(existsSync(join(record.worktreePath, WORKTREE_OWNER_MARKER))).toBe(true);
		await manager.removeIsolatedWorkspace(record.worktreePath, base);
		expect(existsSync(record.worktreePath)).toBe(false);
	});

	it("checkout application is separate, authorized, and clean-base-checked", async () => {
		const root = makeRoot();
		const base = join(root, "base");
		initRepo(base);
		const cand = join(root, "cand");
		makeCandidate(base, cand, standardMutations);
		const { service: projectService, artifactStore } = await setupVerifiedProject(root, true);
		const executor = passingExecutor(artifactStore);
		const service = createService();
		const patch = await service.captureCandidatePatch({
			commandId: "cap-apply",
			actor: "owner",
			baseRepoPath: base,
			candidatePath: cand,
		});
		const record = await service.integrateCandidate({
			commandId: "int-apply",
			actor: "owner",
			patch,
			projectId: "proj-int",
			milestoneId: "m-int-1",
			worktreeParentDir: join(root, "iso"),
			verifier: { executor, artifactStore, projectStore: projectService.store },
			liveGrant: liveGrant(),
		});

		const checkout = join(root, "checkout");
		git(root, "clone", "-q", base, checkout);
		git(checkout, "config", "user.email", "test@local");
		git(checkout, "config", "user.name", "test");
		expect(existsSync(join(checkout, "added.txt"))).toBe(false);

		const envelope = { commandId: "apply-1", actor: "owner", integration: record, checkoutPath: checkout };
		await expect(service.applyToCheckout(envelope)).rejects.toBeInstanceOf(CheckoutAuthorizationError);
		await expect(
			service.applyToCheckout({
				...envelope,
				authorization: { actor: "owner", operation: "push", operationDigest: record.patchDigest },
			}),
		).rejects.toBeInstanceOf(CheckoutAuthorizationError);
		await expect(
			service.applyToCheckout({
				...envelope,
				authorization: { actor: "owner", operation: "checkout.apply", operationDigest: "wrong" },
			}),
		).rejects.toBeInstanceOf(CheckoutAuthorizationError);
		await expect(
			service.applyToCheckout({
				...envelope,
				authorization: {
					actor: "owner",
					operation: "checkout.apply",
					operationDigest: record.patchDigest,
					expiresAt: new Date(Date.now() - 1000).toISOString(),
				},
			}),
		).rejects.toBeInstanceOf(CheckoutAuthorizationError);

		writeFileSync(join(checkout, "a.txt"), "checkout-dirty\n");
		await expect(
			service.applyToCheckout({
				...envelope,
				authorization: { actor: "owner", operation: "checkout.apply", operationDigest: record.patchDigest },
			}),
		).rejects.toBeInstanceOf(DirtyBaseError);
		git(checkout, "checkout", "--", "a.txt");

		writeFileSync(join(checkout, "local.txt"), "local\n");
		git(checkout, "add", "-A");
		git(checkout, "commit", "-qm", "local advance");
		await expect(
			service.applyToCheckout({
				...envelope,
				authorization: { actor: "owner", operation: "checkout.apply", operationDigest: record.patchDigest },
			}),
		).rejects.toBeInstanceOf(BaseDriftError);
		git(checkout, "reset", "--hard", "-q", record.baseRevision);

		const applied = await service.applyToCheckout({
			...envelope,
			authorization: { actor: "owner", operation: "checkout.apply", operationDigest: record.patchDigest },
		});
		expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("modified\n");
		expect(existsSync(join(checkout, "added.txt"))).toBe(true);
		expect(existsSync(join(checkout, "keep.txt"))).toBe(false);
		expect(git(checkout, "rev-parse", "HEAD")).toBe(record.baseRevision);
		expect(applied.checkoutDigest).toBe(computeWorkspaceTreeDigest(checkout));

		const replay = await service.applyToCheckout({
			...envelope,
			authorization: { actor: "owner", operation: "checkout.apply", operationDigest: record.patchDigest },
		});
		expect(replay).toEqual(applied);
	});

	it("rejects malformed envelopes on every mutating method", async () => {
		const service = createService();
		await expect(
			service.captureCandidatePatch({ commandId: " ", actor: "owner", baseRepoPath: "/x", candidatePath: "/y" }),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			service.integrateCandidate({
				commandId: "x",
				actor: "",
				patch: undefined as never,
				projectId: "p",
				milestoneId: "m",
				verifier: undefined as never,
				liveGrant: undefined,
			}),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			service.applyToCheckout({
				commandId: "x",
				actor: "owner",
				integration: undefined as never,
				checkoutPath: "/c",
			}),
		).rejects.toBeInstanceOf(ValidationError);
	});
});
