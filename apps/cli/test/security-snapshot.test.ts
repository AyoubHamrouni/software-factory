import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	acquireCandidateSnapshot,
	assertAncestor,
	checkDirtyWorktree,
	resolveGitCommit,
	SnapshotError,
	SnapshotLimitExceededError,
} from "../src/core/security/snapshot.ts";

describe("Candidate Git Snapshot Acquisition", () => {
	let testRepoDir: string;

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: testRepoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		testRepoDir = mkdtempSync(join(tmpdir(), "sec-snap-repo-"));
		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Test Committer"]);
		runGit(["config", "user.email", "committer@example.com"]);

		// Create base commit
		writeFileSync(join(testRepoDir, "README.md"), "# Test Repo\n");
		writeFileSync(join(testRepoDir, "config.json"), '{"name":"app"}\n');
		runGit(["add", "."]);
		runGit(["commit", "-m", "Initial commit"]);
	});

	afterEach(() => {
		try {
			rmSync(testRepoDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("resolves git refs to immutable 40-character SHAs and verifies ancestry", () => {
		const baseSha = resolveGitCommit(testRepoDir, "HEAD");
		expect(baseSha).toMatch(/^[0-9a-f]{40}$/);

		writeFileSync(join(testRepoDir, "feature.txt"), "new feature\n");
		runGit(["add", "feature.txt"]);
		runGit(["commit", "-m", "Add feature"]);
		const headSha = resolveGitCommit(testRepoDir, "HEAD");

		expect(() => assertAncestor(testRepoDir, baseSha, headSha)).not.toThrow();
		// Inverted order should throw SnapshotError
		expect(() => assertAncestor(testRepoDir, headSha, baseSha)).toThrow(SnapshotError);
	});

	it("detects dirty worktree status", () => {
		expect(checkDirtyWorktree(testRepoDir)).toEqual({ dirty: false, count: 0 });

		writeFileSync(join(testRepoDir, "untracked.txt"), "hello");
		const status = checkDirtyWorktree(testRepoDir);
		expect(status.dirty).toBe(true);
		expect(status.count).toBeGreaterThan(0);
	});

	it("extracts changed files directly into private snapshot and cleans up", () => {
		const baseSha = resolveGitCommit(testRepoDir, "HEAD");

		// Add changes including unusual filenames (spaces, leading dashes, nested directories)
		mkdirSync(join(testRepoDir, "src", "nested"), { recursive: true });
		writeFileSync(join(testRepoDir, "src", "nested", "file with space.ts"), "export const a = 1;\n");
		writeFileSync(join(testRepoDir, "-dash-file.txt"), "leading dash content\n");
		writeFileSync(join(testRepoDir, "README.md"), "# Updated Test Repo\n");

		runGit(["add", "."]);
		runGit(["commit", "-m", "Add changes"]);
		const headSha = resolveGitCommit(testRepoDir, "HEAD");

		const snapshot = acquireCandidateSnapshot({
			repoPath: testRepoDir,
			baseRef: baseSha,
			headRef: headSha,
		});

		try {
			expect(snapshot.baseCommit).toBe(baseSha);
			expect(snapshot.headCommit).toBe(headSha);
			expect(snapshot.changedFiles.length).toBe(3);
			expect(snapshot.unsupportedItems.length).toBe(0);

			// Verify extracted contents in snapshotDir
			const spaceContent = readFileSync(join(snapshot.snapshotDir, "src", "nested", "file with space.ts"), "utf8");
			expect(spaceContent).toBe("export const a = 1;\n");

			const dashContent = readFileSync(join(snapshot.snapshotDir, "-dash-file.txt"), "utf8");
			expect(dashContent).toBe("leading dash content\n");

			expect(snapshot.snapshotDigest).toMatch(/^[0-9a-f]{64}$/);
			expect(snapshot.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
		} finally {
			snapshot.cleanup();
			expect(existsSync(snapshot.snapshotDir)).toBe(false);
		}
	});

	it("discloses unsupported items: symlinks, binaries, and git lfs pointers", () => {
		const baseSha = resolveGitCommit(testRepoDir, "HEAD");

		// 1. Create a symlink
		symlinkSync("README.md", join(testRepoDir, "symlink-readme.md"));

		// 2. Create a binary file (containing null bytes)
		const binaryBuffer = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x42]);
		writeFileSync(join(testRepoDir, "data.bin"), binaryBuffer);

		// 3. Create a Git LFS pointer file
		const lfsPointer = "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a282a16da\nsize 12345\n";
		writeFileSync(join(testRepoDir, "asset.psd"), lfsPointer);

		runGit(["add", "."]);
		runGit(["commit", "-m", "Add unsupported items"]);
		const headSha = resolveGitCommit(testRepoDir, "HEAD");

		const snapshot = acquireCandidateSnapshot({
			repoPath: testRepoDir,
			baseRef: baseSha,
			headRef: headSha,
		});

		try {
			expect(snapshot.unsupportedItems.length).toBe(3);
			expect(
				snapshot.unsupportedItems.some((u) => u.path === "symlink-readme.md" && u.reason.includes("Symlink")),
			).toBe(true);
			expect(snapshot.unsupportedItems.some((u) => u.path === "data.bin" && u.reason.includes("Binary"))).toBe(true);
			expect(snapshot.unsupportedItems.some((u) => u.path === "asset.psd" && u.reason.includes("LFS"))).toBe(true);
		} finally {
			snapshot.cleanup();
		}
	});

	it("enforces max changed paths limit", () => {
		const baseSha = resolveGitCommit(testRepoDir, "HEAD");

		for (let i = 0; i < 5; i++) {
			writeFileSync(join(testRepoDir, `file_${i}.txt`), `content ${i}\n`);
		}
		runGit(["add", "."]);
		runGit(["commit", "-m", "Add 5 files"]);
		const headSha = resolveGitCommit(testRepoDir, "HEAD");

		expect(() =>
			acquireCandidateSnapshot({
				repoPath: testRepoDir,
				baseRef: baseSha,
				headRef: headSha,
				limits: { maxChangedPaths: 3 },
			}),
		).toThrow(SnapshotLimitExceededError);
	});

	it("enforces single file size limit without failing entirely (marks as unsupported)", () => {
		const baseSha = resolveGitCommit(testRepoDir, "HEAD");

		const bigContent = "A".repeat(5000);
		writeFileSync(join(testRepoDir, "big.txt"), bigContent);
		writeFileSync(join(testRepoDir, "small.txt"), "small\n");

		runGit(["add", "."]);
		runGit(["commit", "-m", "Add big and small files"]);
		const headSha = resolveGitCommit(testRepoDir, "HEAD");

		const snapshot = acquireCandidateSnapshot({
			repoPath: testRepoDir,
			baseRef: baseSha,
			headRef: headSha,
			limits: { maxFileSizeBytes: 1000 },
		});

		try {
			expect(snapshot.unsupportedItems.some((u) => u.path === "big.txt" && u.reason.includes("exceeds limit"))).toBe(
				true,
			);
			expect(existsSync(join(snapshot.snapshotDir, "small.txt"))).toBe(true);
			expect(existsSync(join(snapshot.snapshotDir, "big.txt"))).toBe(false);
		} finally {
			snapshot.cleanup();
		}
	});
});
