import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	LeaseManager,
	type MergeReviewRequest,
	type SubtaskDelegationContract,
	TaskStore,
	WorktreeManager,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

function createTempDir(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("Subtask Write Isolation, Leases, and Verification-Gated Merges", () => {
	it("two subtasks writing the same file do not interleave without a lease", () => {
		const leaseManager = new LeaseManager();
		const resourcePath = "src/core/config.json";

		// Subtask 1 acquires a write lease
		const lease1 = leaseManager.acquire("subtask-1", resourcePath, 5000);
		expect(lease1.status).toBe("active");
		expect(lease1.taskId).toBe("subtask-1");
		expect(leaseManager.isLocked(resourcePath)).toBe(true);

		// Subtask 2 attempts to acquire lease for the same resource: must throw
		expect(() => {
			leaseManager.acquire("subtask-2", resourcePath, 5000);
		}).toThrow(/currently leased by task "subtask-1"/);

		// Subtask 1 releases its lease
		leaseManager.release("subtask-1", lease1.id);
		expect(leaseManager.isLocked(resourcePath)).toBe(false);

		// Subtask 2 is now able to acquire the lease cleanly
		const lease2 = leaseManager.acquire("subtask-2", resourcePath, 5000);
		expect(lease2.status).toBe("active");
		expect(lease2.taskId).toBe("subtask-2");
		expect(leaseManager.isLocked(resourcePath)).toBe(true);
	});

	it("parallel reads run freely without any lease and without blocking", async () => {
		const testDir = createTempDir("parallel-reads-");
		const targetFile = join(testDir, "dataset.json");
		const payload = JSON.stringify({ items: [1, 2, 3, 4, 5], version: "1.0.0" });
		writeFileSync(targetFile, payload, "utf8");

		const leaseManager = new LeaseManager();

		// Ensure that reading does not require or set any lease
		expect(leaseManager.isLocked(targetFile)).toBe(false);

		// Execute 10 parallel reads concurrently
		const readerIds = Array.from({ length: 10 }, (_, i) => `reader-${i}`);
		const readResults = await Promise.all(
			readerIds.map(async (readerId) => {
				// No lease acquired - reads proceed directly and concurrently
				const content = await readFile(targetFile, "utf8");
				return { readerId, data: JSON.parse(content) as { version: string } };
			}),
		);

		// All readers completed concurrently with the correct data
		expect(readResults).toHaveLength(10);
		for (const result of readResults) {
			expect(result.data.version).toBe("1.0.0");
		}

		// Resource remains completely unlocked
		expect(leaseManager.isLocked(targetFile)).toBe(false);
	});

	it("a worktree write merges only after review + verification evidence", async () => {
		const parentWorkspace = createTempDir("parent-workspace-");
		const dbDir = createTempDir("db-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		// Seed parent workspace
		writeFileSync(join(parentWorkspace, "app.ts"), "const version = 1;", "utf8");

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-parent-1",
		});

		const contract: SubtaskDelegationContract = {
			objective: "Implement feature X in isolated worktree",
			authority: {
				capabilities: ["filesystem.read", "filesystem.write"],
				filesystemScope: { workspaceRoot: parentWorkspace },
			},
			expectedEvidence: ["diff-art-1", "verify-ev-1"],
		};

		const subtask = store.delegateTask(parent.id, contract);
		const worktreeManager = new WorktreeManager();

		// Create isolated workspace
		const worktreePath = await worktreeManager.createIsolatedWorkspace(parentWorkspace, subtask.id);
		temporaryDirectories.push(worktreePath);

		// Verify initial files were copied
		expect(readFileSync(join(worktreePath, "app.ts"), "utf8")).toBe("const version = 1;");

		// Subtask modifies existing file and adds a new file in isolated workspace
		writeFileSync(join(worktreePath, "app.ts"), "const version = 2; // updated", "utf8");
		writeFileSync(join(worktreePath, "feature.ts"), "export const featureX = true;", "utf8");

		// Parent workspace is unaffected
		expect(readFileSync(join(parentWorkspace, "app.ts"), "utf8")).toBe("const version = 1;");
		expect(existsSync(join(parentWorkspace, "feature.ts"))).toBe(false);

		const mergeRequest: MergeReviewRequest = {
			subtaskId: subtask.id,
			parentTaskId: parent.id,
			worktreePath,
			parentWorkspacePath: parentWorkspace,
			diffArtifactId: "diff-art-1",
			verificationEvidenceId: "verify-ev-1",
		};

		// 1. Attempt merge without diff artifact or verification evidence: FAILS
		let mergeResult = await worktreeManager.mergeSubtask(mergeRequest, store);
		expect(mergeResult.approved).toBe(false);
		expect(mergeResult.merged).toBe(false);
		expect(mergeResult.reason).toBe("Missing or unverified evidence");
		expect(readFileSync(join(parentWorkspace, "app.ts"), "utf8")).toBe("const version = 1;");

		// 2. Record only diff artifact: STILL FAILS (missing verification)
		store.recordArtifact(subtask.id, "diff-art-1", {
			type: "diff",
			files: ["app.ts", "feature.ts"],
		});
		mergeResult = await worktreeManager.mergeSubtask(mergeRequest, store);
		expect(mergeResult.approved).toBe(false);
		expect(mergeResult.merged).toBe(false);
		expect(mergeResult.reason).toBe("Missing or unverified evidence");

		// 3. Record failed verification: STILL FAILS
		store.recordVerification(subtask.id, "verify-ev-fail", {
			status: "failed",
			passed: false,
			errors: ["SyntaxError: unexpected token"],
		});
		mergeResult = await worktreeManager.mergeSubtask(
			{ ...mergeRequest, verificationEvidenceId: "verify-ev-fail" },
			store,
		);
		expect(mergeResult.approved).toBe(false);
		expect(mergeResult.merged).toBe(false);
		expect(mergeResult.reason).toBe("Missing or unverified evidence");

		// 4. Record passed verification: SUCCEEDS and applies changes
		store.recordVerification(subtask.id, "verify-ev-pass", {
			status: "passed",
			passed: true,
			testSuite: "unit-tests",
			total: 5,
			passedCount: 5,
		});

		mergeResult = await worktreeManager.mergeSubtask(
			{ ...mergeRequest, verificationEvidenceId: "verify-ev-pass" },
			store,
		);
		expect(mergeResult.approved).toBe(true);
		expect(mergeResult.merged).toBe(true);
		expect(mergeResult.reason).toBe("Verified and merged");

		// Parent workspace now reflects verified changes
		expect(readFileSync(join(parentWorkspace, "app.ts"), "utf8")).toBe("const version = 2; // updated");
		expect(readFileSync(join(parentWorkspace, "feature.ts"), "utf8")).toBe("export const featureX = true;");
	});

	it("a crashed writer's expired lease can be reaped/released and leaves the parent mergeable", async () => {
		const parentWorkspace = createTempDir("parent-crashed-");
		const dbDir = createTempDir("db-crashed-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		writeFileSync(join(parentWorkspace, "model.ts"), "export interface User { id: string; }", "utf8");

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-parent-2",
		});

		const leaseManager = new LeaseManager();
		const worktreeManager = new WorktreeManager();

		// Writer 1 (which will crash) acquires lease with very short TTL
		const shortTtlMs = 50;
		const lease1 = leaseManager.acquire("crashed-writer", "model.ts", shortTtlMs);
		expect(leaseManager.isLocked("model.ts")).toBe(true);

		// Writer 2 cannot acquire while Writer 1 holds active lease
		expect(() => {
			leaseManager.acquire("recovering-writer", "model.ts", 5000);
		}).toThrow(/currently leased by task "crashed-writer"/);

		// Simulate crash: Writer 1 exits without releasing lease. Wait for TTL expiry.
		await new Promise((resolve) => setTimeout(resolve, 70));

		// Reap expired leases
		const reapedCount = leaseManager.reapExpired();
		expect(reapedCount).toBeGreaterThanOrEqual(1);
		expect(leaseManager.isLocked("model.ts")).toBe(false);
		expect(leaseManager.getLease(lease1.id)?.status).toBe("expired");

		// Delegate recovering writer subtask
		const subtask = store.delegateTask(parent.id, {
			objective: "Recover write and merge model update",
			authority: {
				capabilities: ["filesystem.write"],
				filesystemScope: { workspaceRoot: parentWorkspace },
			},
			expectedEvidence: ["diff-rec", "verify-rec"],
		});

		// Recovering writer acquires lease now that the crashed lease was reaped
		const lease2 = leaseManager.acquire(subtask.id, "model.ts", 5000);
		expect(lease2.status).toBe("active");

		// Recovering writer writes to isolated worktree
		const worktreePath = await worktreeManager.createIsolatedWorkspace(parentWorkspace, subtask.id);
		temporaryDirectories.push(worktreePath);

		writeFileSync(
			join(worktreePath, "model.ts"),
			"export interface User { id: string; name: string; email: string; }",
			"utf8",
		);

		// Record evidence in TaskStore
		store.recordArtifact(subtask.id, "diff-rec", { diff: "+name, +email" });
		store.recordVerification(subtask.id, "verify-rec", { status: "passed", passed: true });

		// Merge succeeds
		const mergeResult = await worktreeManager.mergeSubtask(
			{
				subtaskId: subtask.id,
				parentTaskId: parent.id,
				worktreePath,
				parentWorkspacePath: parentWorkspace,
				diffArtifactId: "diff-rec",
				verificationEvidenceId: "verify-rec",
			},
			store,
		);

		expect(mergeResult.approved).toBe(true);
		expect(mergeResult.merged).toBe(true);
		expect(readFileSync(join(parentWorkspace, "model.ts"), "utf8")).toBe(
			"export interface User { id: string; name: string; email: string; }",
		);

		// Release lease after merge
		leaseManager.release(subtask.id, lease2.id);
		expect(leaseManager.isLocked("model.ts")).toBe(false);
	});

	it("rejects merge if subtask is not a delegated descendant of parentTaskId", async () => {
		const parentWorkspace = createTempDir("parent-lineage-");
		const dbDir = createTempDir("db-lineage-");
		const store = await TaskStore.open(join(dbDir, "tasks.sqlite"));

		const parent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-parent-lin",
		});

		// Create an unrelated task (not delegated from parent)
		const otherParent = store.ensureTask({
			kind: "compatibility-transcript",
			workspaceCwd: parentWorkspace,
			sessionId: "session-other-parent",
		});
		const unrelatedSubtask = store.delegateTask(otherParent.id, {
			objective: "Unrelated subtask",
			authority: { capabilities: ["filesystem.write"] },
		});

		store.recordArtifact(unrelatedSubtask.id, "diff-unrelated", { diff: "+change" });
		store.recordVerification(unrelatedSubtask.id, "verify-unrelated", { status: "passed", passed: true });

		const worktreeManager = new WorktreeManager();
		const worktreePath = await worktreeManager.createIsolatedWorkspace(parentWorkspace, unrelatedSubtask.id);
		temporaryDirectories.push(worktreePath);

		const result = await worktreeManager.mergeSubtask(
			{
				subtaskId: unrelatedSubtask.id,
				parentTaskId: parent.id, // Does not match unrelatedSubtask's parent!
				worktreePath,
				parentWorkspacePath: parentWorkspace,
				diffArtifactId: "diff-unrelated",
				verificationEvidenceId: "verify-unrelated",
			},
			store,
		);

		expect(result.approved).toBe(false);
		expect(result.merged).toBe(false);
		expect(result.reason).toBe("Subtask is not a delegated subtask of parent task");
	});

	it("creates and cleans up native git worktree when inside a git repository", async () => {
		const gitRepoDir = createTempDir("git-repo-");
		// Initialize a minimal git repository with an initial commit
		execFileSync("git", ["init", "-b", "main"], { cwd: gitRepoDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: gitRepoDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "agent@test.local"], { cwd: gitRepoDir, stdio: "ignore" });
		writeFileSync(join(gitRepoDir, "index.ts"), "export const a = 1;\n", "utf8");
		execFileSync("git", ["add", "index.ts"], { cwd: gitRepoDir, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "initial commit"], { cwd: gitRepoDir, stdio: "ignore" });

		const worktreeManager = new WorktreeManager();
		const worktreePath = await worktreeManager.createIsolatedWorkspace(gitRepoDir, "subtask-git-1");
		temporaryDirectories.push(worktreePath);

		// Verify it created a valid git worktree (the .git file exists and points to the git repo)
		expect(existsSync(join(worktreePath, ".git"))).toBe(true);
		expect(readFileSync(join(worktreePath, "index.ts"), "utf8")).toBe("export const a = 1;\n");

		// Clean up
		await worktreeManager.removeIsolatedWorkspace(worktreePath, gitRepoDir);
		expect(existsSync(worktreePath)).toBe(false);
	});
});
