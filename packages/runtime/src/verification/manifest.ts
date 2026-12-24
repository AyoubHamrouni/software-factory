import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export class CandidateWorkspaceIntegrityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CandidateWorkspaceIntegrityError";
	}
}

export class MissingCandidateRootError extends CandidateWorkspaceIntegrityError {
	constructor(message: string) {
		super(message);
		this.name = "MissingCandidateRootError";
	}
}

export class SymlinkEscapeError extends CandidateWorkspaceIntegrityError {
	constructor(message: string) {
		super(message);
		this.name = "SymlinkEscapeError";
	}
}

export class CaptureIntegrityError extends CandidateWorkspaceIntegrityError {
	constructor(message: string) {
		super(message);
		this.name = "CaptureIntegrityError";
	}
}

export class CandidateDigestMismatchError extends CandidateWorkspaceIntegrityError {
	constructor(message: string) {
		super(message);
		this.name = "CandidateDigestMismatchError";
	}
}

export class InvalidWorkingDirectoryError extends CandidateWorkspaceIntegrityError {
	constructor(message: string) {
		super(message);
		this.name = "InvalidWorkingDirectoryError";
	}
}

export interface CaptureManifestEntry {
	path: string; // POSIX-style relative path from candidate root
	type: "file" | "symlink";
	sizeBytes?: number;
	digest?: string; // sha256 hex
	symlinkTarget?: string; // relative or raw target for symlink
}

export interface CaptureFailure {
	path: string;
	error: string;
	code?: string;
}

export interface CaptureManifest {
	schemaVersion: 1;
	candidateRoot: string;
	explicitExcludes: string[];
	entries: CaptureManifestEntry[];
	failures: CaptureFailure[];
	treeDigest: string;
	capturedAt: string;
}

export interface CaptureWorkspaceOptions {
	explicitExcludes?: string[];
	allowSymlinkEscape?: boolean;
	throwOnFailure?: boolean;
}

export const DEFAULT_WORKSPACE_EXCLUDES = [".git", "node_modules", "dist", ".cache", ".system_generated", "artifacts"];

export const TRANSIENT_FILE_EXTENSIONS = [".sqlite", ".sqlite-journal", ".sqlite-wal", ".sqlite-shm", ".tmp"];

function toPosixPath(p: string): string {
	return p.split("\\").join("/");
}

/**
 * Deterministically captures a candidate workspace tree manifest and computes its tree digest.
 *
 * Integrity rules:
 * - Candidate root directory must exist and be a directory (throws MissingCandidateRootError).
 * - Directories named 'agent' or 'tasks' are regular source code and are NEVER ignored by default.
 * - Symlinks escaping the candidate root are rejected (throws SymlinkEscapeError unless explicitly allowed).
 * - Unreadable files or directories throw CaptureIntegrityError and record failures.
 */
export function captureWorkspace(rootDir: string, options: CaptureWorkspaceOptions = {}): CaptureManifest {
	const resolvedRoot = resolve(rootDir);
	try {
		const stat = statSync(resolvedRoot);
		if (!stat.isDirectory()) {
			throw new MissingCandidateRootError(`Candidate workspace root '${rootDir}' is not a directory`);
		}
	} catch (err) {
		if (err instanceof MissingCandidateRootError) throw err;
		throw new MissingCandidateRootError(
			`Candidate workspace root '${rootDir}' does not exist or cannot be accessed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const explicitExcludes = options.explicitExcludes ?? DEFAULT_WORKSPACE_EXCLUDES;
	const throwOnFailure = options.throwOnFailure !== false;
	const allowSymlinkEscape = options.allowSymlinkEscape === true;

	const entries: CaptureManifestEntry[] = [];
	const failures: CaptureFailure[] = [];

	function scan(currentDir: string) {
		let dirEntries: Dirent[];
		try {
			dirEntries = readdirSync(currentDir, { withFileTypes: true });
		} catch (err: unknown) {
			const errorMsg = err instanceof Error ? err.message : String(err);
			const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined;
			const rel = toPosixPath(relative(resolvedRoot, currentDir));
			failures.push({ path: rel || ".", error: errorMsg, code });
			if (throwOnFailure) {
				throw new CaptureIntegrityError(
					`Failed to read candidate workspace directory '${currentDir}': ${errorMsg}`,
				);
			}
			return;
		}

		// Sort entries for deterministic scan order
		dirEntries.sort((a, b) => a.name.localeCompare(b.name));

		for (const entry of dirEntries) {
			if (explicitExcludes.includes(entry.name)) {
				continue;
			}
			if (TRANSIENT_FILE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
				continue;
			}

			const fullPath = join(currentDir, entry.name);
			const relPath = toPosixPath(relative(resolvedRoot, fullPath));

			// Check symlink before directory or file
			if (entry.isSymbolicLink()) {
				let rawTarget: string;
				try {
					rawTarget = readlinkSync(fullPath);
				} catch (err: unknown) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					failures.push({ path: relPath, error: errorMsg });
					if (throwOnFailure) {
						throw new CaptureIntegrityError(`Failed to read symlink target for '${relPath}': ${errorMsg}`);
					}
					continue;
				}

				const resolvedTarget = resolve(dirname(fullPath), rawTarget);
				const isEscape = !resolvedTarget.startsWith(`${resolvedRoot}/`) && resolvedTarget !== resolvedRoot;

				if (isEscape) {
					failures.push({
						path: relPath,
						error: `Symlink '${relPath}' points to '${rawTarget}' escaping workspace root '${resolvedRoot}'`,
					});
					if (!allowSymlinkEscape) {
						throw new SymlinkEscapeError(
							`Symlink '${relPath}' points to '${rawTarget}' escaping workspace root '${resolvedRoot}'`,
						);
					}
				}

				const normalizedTarget = isEscape ? rawTarget : toPosixPath(relative(resolvedRoot, resolvedTarget));
				entries.push({
					path: relPath,
					type: "symlink",
					symlinkTarget: normalizedTarget,
				});
				continue;
			}

			if (entry.isDirectory()) {
				scan(fullPath);
			} else if (entry.isFile()) {
				let content: Buffer;
				try {
					content = readFileSync(fullPath);
				} catch (err: unknown) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined;
					failures.push({ path: relPath, error: errorMsg, code });
					if (throwOnFailure) {
						throw new CaptureIntegrityError(`Failed to read candidate file '${relPath}': ${errorMsg}`);
					}
					continue;
				}

				const digest = createHash("sha256").update(content).digest("hex");
				entries.push({
					path: relPath,
					type: "file",
					sizeBytes: content.byteLength,
					digest,
				});
			}
		}
	}

	scan(resolvedRoot);

	// Sort entries in lexicographical order by POSIX path
	entries.sort((a, b) => a.path.localeCompare(b.path));

	const hash = createHash("sha256");
	for (const entry of entries) {
		hash.update(entry.path);
		hash.update("\0");
		if (entry.type === "symlink") {
			hash.update(`symlink:${entry.symlinkTarget}`);
		} else {
			const fullPath = join(resolvedRoot, entry.path);
			try {
				const content = readFileSync(fullPath);
				hash.update(content);
			} catch (err: unknown) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				failures.push({ path: entry.path, error: errorMsg });
				if (throwOnFailure) {
					throw new CaptureIntegrityError(
						`Failed to re-read candidate file '${entry.path}' during tree hashing: ${errorMsg}`,
					);
				}
			}
		}
	}

	const treeDigest = hash.digest("hex");

	return {
		schemaVersion: 1,
		candidateRoot: resolvedRoot,
		explicitExcludes,
		entries,
		failures,
		treeDigest,
		capturedAt: new Date().toISOString(),
	};
}

/**
 * Computes a deterministic sha256 tree digest of workspace files.
 * Replaces the legacy silent-ignoring function with strict capture integrity.
 */
export function computeWorkspaceTreeDigest(
	rootDir: string,
	ignoredNames: string[] = DEFAULT_WORKSPACE_EXCLUDES,
): string {
	const manifest = captureWorkspace(rootDir, { explicitExcludes: ignoredNames, throwOnFailure: true });
	return manifest.treeDigest;
}
