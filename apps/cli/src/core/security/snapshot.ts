import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SecurityPolicyLimits } from "@engineering-runtime/runtime";

export class SnapshotError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SnapshotError";
	}
}

export class SnapshotLimitExceededError extends SnapshotError {
	constructor(message: string) {
		super(message);
		this.name = "SnapshotLimitExceededError";
	}
}

export interface ChangedFileEntry {
	path: string;
	status: "added" | "modified" | "deleted" | "renamed" | "type-changed";
	oldPath?: string;
	isBinary?: boolean;
	isSymlink?: boolean;
	isSubmodule?: boolean;
	isLfs?: boolean;
	sizeBytes?: number;
	gitBlobSha?: string;
}

/**
 * Added line ranges per repository-relative path, in head-commit numbering.
 * Each range is an inclusive [startLine, endLine] pair.
 */
export type AddedLineRanges = Map<string, Array<readonly [number, number]>>;

/**
 * Decodes a C-style quoted git pathname (used when core.quotepath quotes
 * special or non-ASCII characters, e.g. `"b/src/path with space/x.ts"`).
 */
function decodeGitQuotedPath(inner: string): string {
	const bytes: number[] = [];
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch !== "\\") {
			const cp = ch.codePointAt(0) ?? 0;
			if (cp > 255) bytes.push(...Buffer.from(ch, "utf8"));
			else bytes.push(cp);
			continue;
		}
		const nx = inner[++i] ?? "";
		if (nx === "n") bytes.push(0x0a);
		else if (nx === "t") bytes.push(0x09);
		else if (nx === "\\" || nx === '"') bytes.push(nx.codePointAt(0) ?? 0x3f);
		else if (nx >= "0" && nx <= "7") {
			let oct = nx;
			for (let k = 0; k < 2 && i + 1 < inner.length && inner[i + 1] >= "0" && inner[i + 1] <= "7"; k++) {
				oct += inner[++i];
			}
			bytes.push(parseInt(oct, 8));
		} else {
			bytes.push(0x5c);
			const cp = nx.codePointAt(0) ?? 0x3f;
			if (cp > 255) bytes.push(...Buffer.from(nx, "utf8"));
			else bytes.push(cp);
		}
	}
	return Buffer.from(bytes).toString("utf8");
}

/**
 * Computes which lines each changed file added relative to base, using git.
 * A finding on an added line is new; a finding on any other line of a changed
 * file is preexisting (line shifts can no longer mislabel it). Returns
 * undefined when the diff cannot be produced; callers must then fail closed.
 */
export function computeAddedLineRanges(
	repoPath: string,
	baseCommit: string,
	headCommit: string,
): AddedLineRanges | undefined {
	let output: string;
	try {
		output = runGit(repoPath, [
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--unified=0",
			baseCommit,
			headCommit,
			"--",
		]).toString("utf8");
	} catch {
		return undefined;
	}
	const ranges: AddedLineRanges = new Map();
	let currentPath: string | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("+++ ")) {
			let target = line.slice(4).trim();
			if (target === "/dev/null") {
				currentPath = undefined;
				continue;
			}
			if (target.startsWith('"') && target.endsWith('"') && target.length >= 2) {
				target = decodeGitQuotedPath(target.slice(1, -1));
			}
			currentPath = target.replace(/^b\//, "");
			continue;
		}
		if (currentPath === undefined) continue;
		const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
		if (!hunk) continue;
		const start = Number.parseInt(hunk[1], 10);
		const count = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
		if (count <= 0) continue;
		const list = ranges.get(currentPath) ?? [];
		list.push([start, start + count - 1]);
		ranges.set(currentPath, list);
	}
	return ranges;
}

/**
 * Classifies a finding line against precomputed added-line ranges.
 * Returns true when the line was added (new), false when the file changed but
 * the line was untouched (preexisting), and undefined when no ranges are
 * available (caller falls back to its legacy comparison).
 */
export function isLineAddedByDiff(
	addedLines: AddedLineRanges | undefined,
	relPath: string,
	line: number,
): boolean | undefined {
	if (!addedLines) return undefined;
	const list = addedLines.get(relPath);
	if (!list) return false;
	return list.some(([start, end]) => line >= start && line <= end);
}

export interface CandidateSnapshotResult {
	snapshotDir: string;
	baseCommit: string;
	headCommit: string;
	changedFiles: ChangedFileEntry[];
	unsupportedItems: Array<{ path: string; reason: string }>;
	hasDirtyWorktree: boolean;
	dirtyFilesCount: number;
	snapshotDigest: string;
	manifestDigest: string;
	cleanup: () => void;
}

export interface AcquireSnapshotOptions {
	repoPath: string;
	baseRef: string;
	headRef: string;
	limits?: SecurityPolicyLimits;
}

function runGit(repoPath: string, args: string[]): Buffer {
	try {
		return execFileSync("git", ["--no-pager", ...args], {
			cwd: repoPath,
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 50 * 1024 * 1024,
		});
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new SnapshotError(`Git operation failed (args: ${args.join(" ")}): ${msg}`);
	}
}

/**
 * Resolves a git ref to an exact 40-character commit sha.
 */
export function resolveGitCommit(repoPath: string, ref: string): string {
	if (!ref || typeof ref !== "string" || !ref.trim()) {
		throw new SnapshotError("Git ref must be a non-empty string");
	}
	const cleanRef = ref.trim();
	try {
		const buf = runGit(repoPath, ["rev-parse", "--verify", `${cleanRef}^{commit}`]);
		const commit = buf.toString("utf8").trim();
		if (!/^[0-9a-f]{40}$/.test(commit)) {
			throw new SnapshotError(`Resolved commit '${commit}' is not a valid 40-char SHA`);
		}
		return commit;
	} catch (err: unknown) {
		throw new SnapshotError(
			`Failed to resolve ref '${cleanRef}' to commit in '${repoPath}': ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Asserts base commit is an ancestor of head commit for v1 diff review.
 */
export function assertAncestor(repoPath: string, baseCommit: string, headCommit: string): void {
	try {
		runGit(repoPath, ["merge-base", "--is-ancestor", baseCommit, headCommit]);
	} catch {
		throw new SnapshotError(
			`Base commit '${baseCommit.slice(0, 8)}' is not an ancestor of head commit '${headCommit.slice(0, 8)}'`,
		);
	}
}

/**
 * Checks for uncommitted changes in the repository.
 */
export function checkDirtyWorktree(repoPath: string): { dirty: boolean; count: number } {
	try {
		const buf = runGit(repoPath, ["status", "--porcelain", "-z"]);
		if (buf.length === 0) return { dirty: false, count: 0 };
		const parts = buf.toString("utf8").split("\0").filter(Boolean);
		return { dirty: parts.length > 0, count: parts.length };
	} catch {
		return { dirty: false, count: 0 };
	}
}

/**
 * Acquires a private immutable snapshot of changed git objects between base and head commits.
 *
 * Rules:
 * - Direct object extraction: never invokes git checkout, hooks, filters, or repository scripts.
 * - Handles arbitrary filenames: spaces, newlines, quotes, leading dashes via null-terminated streams.
 * - Confines paths inside private snapshot directory.
 * - Enforces file size, count, and content limits.
 * - Discloses unsupported items (symlinks, submodules, LFS, binaries) without silent skipping.
 */
export function acquireCandidateSnapshot(options: AcquireSnapshotOptions): CandidateSnapshotResult {
	const resolvedRepo = resolve(options.repoPath);
	const baseCommit = resolveGitCommit(resolvedRepo, options.baseRef);
	const headCommit = resolveGitCommit(resolvedRepo, options.headRef);

	assertAncestor(resolvedRepo, baseCommit, headCommit);

	const dirtyStatus = checkDirtyWorktree(resolvedRepo);

	const maxPaths = options.limits?.maxChangedPaths ?? 10_000;
	const maxFileSize = options.limits?.maxFileSizeBytes ?? 10 * 1024 * 1024;
	const maxTotalSize = options.limits?.maxCapturedContentBytes ?? 100 * 1024 * 1024;

	// Parse changed files using git diff-tree with -z (null-delimited)
	const diffBuf = runGit(resolvedRepo, [
		"diff-tree",
		"-r",
		"--no-commit-id",
		"--name-status",
		"-z",
		baseCommit,
		headCommit,
	]);
	const rawTokens = diffBuf.toString("utf8").split("\0");

	const changedFiles: ChangedFileEntry[] = [];
	let tokenIndex = 0;

	while (tokenIndex < rawTokens.length - 1) {
		const statusRaw = rawTokens[tokenIndex++].trim();
		if (!statusRaw) continue;

		const statusCode = statusRaw[0];
		if (statusCode === "R" || statusCode === "C") {
			// Renamed or copied has oldPath and newPath
			const oldPath = rawTokens[tokenIndex++];
			const newPath = rawTokens[tokenIndex++];
			changedFiles.push({
				path: newPath,
				status: statusCode === "R" ? "renamed" : "added",
				oldPath,
			});
		} else {
			const filePath = rawTokens[tokenIndex++];
			let status: ChangedFileEntry["status"] = "modified";
			if (statusCode === "A") status = "added";
			else if (statusCode === "D") status = "deleted";
			else if (statusCode === "T") status = "type-changed";
			changedFiles.push({ path: filePath, status });
		}
	}

	if (changedFiles.length > maxPaths) {
		throw new SnapshotLimitExceededError(
			`Candidate changes ${changedFiles.length} paths, exceeding limit of ${maxPaths}`,
		);
	}

	const snapshotDir = mkdtempSync(join(tmpdir(), "sec-snap-"));
	let totalBytesCaptured = 0;
	const unsupportedItems: Array<{ path: string; reason: string }> = [];

	// Extract changed files present in headCommit into snapshotDir
	for (const file of changedFiles) {
		if (file.status === "deleted") continue;

		// Path traversal check
		const targetPath = resolve(snapshotDir, file.path);
		if (!targetPath.startsWith(`${snapshotDir}/`) && targetPath !== snapshotDir) {
			unsupportedItems.push({ path: file.path, reason: "Path traversal / escapes snapshot directory" });
			continue;
		}

		// Inspect object metadata via git ls-tree
		let lsTreeBuf: Buffer;
		try {
			lsTreeBuf = runGit(resolvedRepo, ["ls-tree", "-z", headCommit, "--", file.path]);
		} catch {
			continue;
		}

		const lsTreeStr = lsTreeBuf.toString("utf8");
		const modeMatch = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40})\t/.exec(lsTreeStr);
		if (!modeMatch) continue;

		const mode = modeMatch[1];
		const type = modeMatch[2];
		const blobSha = modeMatch[3];
		file.gitBlobSha = blobSha;

		// Detect submodules
		if (mode === "160000" || type === "commit") {
			file.isSubmodule = true;
			unsupportedItems.push({ path: file.path, reason: "Submodule commit reference unsupported" });
			continue;
		}

		// Detect symlinks
		if (mode === "120000") {
			file.isSymlink = true;
			unsupportedItems.push({ path: file.path, reason: "Symlink object unsupported" });
			continue;
		}

		// Read raw blob bytes directly via git cat-file (no filters or hooks)
		let blobBytes: Buffer;
		try {
			blobBytes = runGit(resolvedRepo, ["cat-file", "-p", blobSha]);
		} catch (err: unknown) {
			unsupportedItems.push({ path: file.path, reason: `Failed to read blob: ${String(err)}` });
			continue;
		}

		file.sizeBytes = blobBytes.length;

		// Enforce single file size limit
		if (blobBytes.length > maxFileSize) {
			unsupportedItems.push({
				path: file.path,
				reason: `File size ${blobBytes.length} exceeds limit of ${maxFileSize} bytes`,
			});
			continue;
		}

		// Enforce total captured size limit
		totalBytesCaptured += blobBytes.length;
		if (totalBytesCaptured > maxTotalSize) {
			rmSync(snapshotDir, { recursive: true, force: true });
			throw new SnapshotLimitExceededError(
				`Total captured candidate content exceeds limit of ${maxTotalSize} bytes`,
			);
		}

		// Check for Git LFS pointer
		if (blobBytes.length < 500 && blobBytes.includes("https://git-lfs.github.com/spec/v1")) {
			file.isLfs = true;
			unsupportedItems.push({ path: file.path, reason: "Git LFS pointer file unsupported" });
			continue;
		}

		// Check for binary content (null bytes in first 8000 bytes)
		const checkSlice = blobBytes.subarray(0, Math.min(blobBytes.length, 8000));
		if (checkSlice.includes(0)) {
			file.isBinary = true;
			unsupportedItems.push({ path: file.path, reason: "Binary content unsupported for secret preview" });
			continue;
		}

		// Write to snapshotDir
		mkdirSync(dirname(targetPath), { recursive: true });
		writeFileSync(targetPath, blobBytes);
	}

	// Compute manifest and snapshot digests
	const sortedFiles = [...changedFiles].sort((a, b) => a.path.localeCompare(b.path));
	const manifestDigest = createHash("sha256")
		.update(JSON.stringify(sortedFiles.map((f) => ({ path: f.path, status: f.status, sha: f.gitBlobSha }))))
		.digest("hex");

	const snapshotDigest = createHash("sha256")
		.update(`snapshot-v1:${baseCommit}:${headCommit}:${manifestDigest}`)
		.digest("hex");

	return {
		snapshotDir,
		baseCommit,
		headCommit,
		changedFiles,
		unsupportedItems,
		hasDirtyWorktree: dirtyStatus.dirty,
		dirtyFilesCount: dirtyStatus.count,
		snapshotDigest,
		manifestDigest,
		cleanup: () => {
			try {
				rmSync(snapshotDir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		},
	};
}
