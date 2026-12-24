import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { TaskStore } from "../task-store.ts";
import type { MergeReviewRequest, MergeReviewResult } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Ownership marker written into every isolated workspace this manager
 * creates. Removal and re-creation refuse to touch an existing directory
 * that does not carry this marker, so unrelated user directories are never
 * deleted. Plan 09 slice 09.4 reuses these markers for candidate workspaces.
 */
export const WORKTREE_OWNER_MARKER = ".engineering-runtime-worktree.json";

export interface WorktreeMarker {
	managedBy: "engineering-runtime";
	purpose: string;
	createdAt: string;
	owner?: string;
}

export class WorktreeOwnershipError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorktreeOwnershipError";
	}
}

export function readWorktreeMarker(dir: string): WorktreeMarker | null {
	try {
		const raw = readFileSync(join(dir, WORKTREE_OWNER_MARKER), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeMarker>;
		if (parsed && parsed.managedBy === "engineering-runtime" && typeof parsed.purpose === "string") {
			return parsed as WorktreeMarker;
		}
		return null;
	} catch {
		return null;
	}
}

async function writeWorktreeMarker(dir: string, purpose: string, owner?: string): Promise<void> {
	const marker: WorktreeMarker = {
		managedBy: "engineering-runtime",
		purpose,
		createdAt: new Date().toISOString(),
		...(owner !== undefined ? { owner } : {}),
	};
	await writeFile(join(dir, WORKTREE_OWNER_MARKER), `${JSON.stringify(marker, null, 2)}\n`, "utf8");
}

async function gitWorktreeList(repoPath: string): Promise<string[]> {
	try {
		const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repoPath });
		return stdout
			.split("\n")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice("worktree ".length).trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

export class WorktreeManager {
	private readonly baseDir?: string;

	constructor(baseDir?: string) {
		this.baseDir = baseDir;
	}

	/**
	 * Creates an isolated directory / worktree for subtask writes.
	 * When in a git repository, utilizes native git worktrees for zero-copy, fast isolation.
	 * Falls back gracefully to directory snapshot for non-git environments or empty repos.
	 *
	 * An existing target directory is only re-created when it carries this
	 * manager's ownership marker; an unrelated existing directory is refused
	 * rather than deleted.
	 */
	async createIsolatedWorkspace(
		parentWorkspace: string,
		subtaskId: string,
		purpose = "subtask-isolation",
	): Promise<string> {
		const targetDir = this.baseDir
			? join(this.baseDir, subtaskId)
			: join(tmpdir(), "engineering-runtime-worktrees", subtaskId);

		if (existsSync(targetDir) && !readWorktreeMarker(targetDir)) {
			throw new WorktreeOwnershipError(
				`Refusing to delete unmanaged directory '${targetDir}': missing ownership marker`,
			);
		}
		await rm(targetDir, { recursive: true, force: true });

		const isGitRepo = existsSync(join(parentWorkspace, ".git"));
		if (isGitRepo) {
			try {
				await execFileAsync("git", ["worktree", "add", "--detach", targetDir, "HEAD"], {
					cwd: parentWorkspace,
				});
				await writeWorktreeMarker(targetDir, purpose);
				return targetDir;
			} catch {
				// Fallback to directory copy if worktree add fails (e.g. repo with no commits)
			}
		}

		await mkdir(targetDir, { recursive: true });

		if (existsSync(parentWorkspace)) {
			await this.copyDirectory(parentWorkspace, targetDir);
		}

		await writeWorktreeMarker(targetDir, purpose);
		return targetDir;
	}

	/**
	 * Reviews and merges an isolated subtask workspace into the parent workspace.
	 *
	 * Verification gates:
	 * - subtaskId must be a delegated subtask of parentTaskId.
	 * - request.diffArtifactId must exist in subtask artifacts.
	 * - request.verificationEvidenceId must exist in subtask verifications and have status "passed" or passed: true.
	 */
	async mergeSubtask(request: MergeReviewRequest, taskStore: TaskStore): Promise<MergeReviewResult> {
		const subtask = taskStore.getTask(request.subtaskId);
		if (!subtask) {
			return { approved: false, merged: false, reason: "Missing or unverified evidence" };
		}

		const parentTask = taskStore.getTask(request.parentTaskId);
		if (!parentTask) {
			return { approved: false, merged: false, reason: "Missing or unverified evidence" };
		}

		// Verify subtaskId is a delegated subtask of parentTaskId
		const isDelegated =
			subtask.parentTaskId === request.parentTaskId &&
			(Boolean(parentTask.delegatedSubtasks?.[request.subtaskId]) || Boolean(subtask.subtaskContract));

		if (!isDelegated) {
			return {
				approved: false,
				merged: false,
				reason: "Subtask is not a delegated subtask of parent task",
			};
		}

		// Verify diff artifact exists in subtask artifacts
		const hasDiffArtifact = Boolean(subtask.artifacts?.[request.diffArtifactId]);

		// Verify verification evidence exists and has status "passed" or passed: true
		const verification = subtask.verifications?.[request.verificationEvidenceId];
		const isVerificationPassed = Boolean(
			verification && (verification.status === "passed" || verification.passed === true),
		);

		if (!hasDiffArtifact || !isVerificationPassed) {
			return {
				approved: false,
				merged: false,
				reason: "Missing or unverified evidence",
			};
		}

		if (request.requireTrustedVerification) {
			if (verification && (verification.trusted === false || verification.source === "worker-claim")) {
				return {
					approved: false,
					merged: false,
					reason: "Worker-returned booleans are claims, not trusted verification evidence",
				};
			}
		}

		// Apply changed files from worktree to parent workspace
		await this.applyChanges(request.worktreePath, request.parentWorkspacePath);

		return {
			approved: true,
			merged: true,
			reason: "Verified and merged",
		};
	}

	/**
	 * Removes an isolated workspace. If it was a git worktree, unregisters it from git.
	 * Refuses to delete a directory that does not carry this manager's
	 * ownership marker, so unrelated existing directories are never removed.
	 */
	async removeIsolatedWorkspace(worktreePath: string, parentWorkspace?: string): Promise<void> {
		if (!existsSync(worktreePath)) return;
		if (!readWorktreeMarker(worktreePath)) {
			throw new WorktreeOwnershipError(
				`Refusing to delete unmanaged directory '${worktreePath}': missing ownership marker`,
			);
		}
		if (parentWorkspace && existsSync(join(parentWorkspace, ".git"))) {
			try {
				await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], {
					cwd: parentWorkspace,
				});
			} catch {
				// Ignore and proceed to filesystem cleanup
			}
		}
		await rm(worktreePath, { recursive: true, force: true });
	}

	/**
	 * Creates (or reuses) an isolated worktree checked out at the given
	 * branch for candidate integration. The branch is created at
	 * baseRevision when it does not exist yet. An existing target directory
	 * without an ownership marker is refused rather than deleted.
	 */
	async createBranchWorktree(
		repoPath: string,
		options: { branch: string; baseRevision?: string; targetDir: string; purpose?: string; owner?: string },
	): Promise<string> {
		const { branch, targetDir } = options;
		const purpose = options.purpose ?? "candidate-integration";
		if (!branch || !targetDir) {
			throw new Error("createBranchWorktree requires a branch and targetDir");
		}
		if (existsSync(targetDir) && !readWorktreeMarker(targetDir)) {
			throw new WorktreeOwnershipError(
				`Refusing to delete unmanaged directory '${targetDir}': missing ownership marker`,
			);
		}
		const registered = await gitWorktreeList(repoPath);
		if (registered.includes(targetDir)) {
			return targetDir;
		}
		await rm(targetDir, { recursive: true, force: true });

		let branchExists = true;
		try {
			await execFileAsync("git", ["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: repoPath });
		} catch {
			branchExists = false;
		}

		try {
			if (branchExists) {
				await execFileAsync("git", ["worktree", "add", targetDir, branch], { cwd: repoPath });
			} else if (options.baseRevision) {
				await execFileAsync("git", ["worktree", "add", "-b", branch, targetDir, options.baseRevision], {
					cwd: repoPath,
				});
			} else {
				await execFileAsync("git", ["worktree", "add", "-b", branch, targetDir, "HEAD"], { cwd: repoPath });
			}
		} catch (error) {
			const stderr = (error as { stderr?: string })?.stderr ?? String(error);
			throw new Error(`Failed to create branch worktree '${targetDir}' at '${branch}': ${stderr}`);
		}
		await writeWorktreeMarker(targetDir, purpose, options.owner);
		return targetDir;
	}

	private async copyDirectory(src: string, dest: string): Promise<void> {
		const entries = await readdir(src, { withFileTypes: true });
		for (const entry of entries) {
			if (
				entry.name === ".git" ||
				entry.name === ".worktrees" ||
				entry.name === "node_modules" ||
				entry.name === WORKTREE_OWNER_MARKER
			) {
				continue;
			}
			const srcPath = join(src, entry.name);
			const destPath = join(dest, entry.name);
			if (entry.isDirectory()) {
				await mkdir(destPath, { recursive: true });
				await this.copyDirectory(srcPath, destPath);
			} else if (entry.isFile()) {
				await copyFile(srcPath, destPath);
			}
		}
	}

	private async listAllFiles(dir: string): Promise<string[]> {
		const results: string[] = [];
		if (!existsSync(dir)) return results;
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (
				entry.name === ".git" ||
				entry.name === ".worktrees" ||
				entry.name === "node_modules" ||
				entry.name === WORKTREE_OWNER_MARKER
			) {
				continue;
			}
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				results.push(...(await this.listAllFiles(fullPath)));
			} else if (entry.isFile()) {
				results.push(fullPath);
			}
		}
		return results;
	}

	private async applyChanges(worktreePath: string, parentWorkspacePath: string): Promise<void> {
		const files = await this.listAllFiles(worktreePath);
		for (const filePath of files) {
			const rel = relative(worktreePath, filePath);
			if (rel.startsWith(".git") || rel.startsWith(".worktrees") || rel.includes("node_modules")) {
				continue;
			}
			const targetPath = join(parentWorkspacePath, rel);
			let isChanged = false;
			if (!existsSync(targetPath)) {
				isChanged = true;
			} else {
				const [srcBuf, dstBuf] = await Promise.all([readFile(filePath), readFile(targetPath)]);
				if (!srcBuf.equals(dstBuf)) {
					isChanged = true;
				}
			}
			if (isChanged) {
				await mkdir(dirname(targetPath), { recursive: true });
				await copyFile(filePath, targetPath);
			}
		}
	}
}
