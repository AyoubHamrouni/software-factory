/**
 * Plan 09 (slice 09.4) safe candidate integration.
 *
 * The inspected WorktreeManager copies changed files but is not a
 * conflict-aware Git merge. This module adds the governed path from a
 * settled attempt's candidate workspace to an isolated milestone
 * branch/worktree:
 *
 * - captureCandidatePatch records the exact clean base revision, refuses a
 *   dirty base without explicit input capture, and computes an exact patch
 *   (deletions, renames, modes, binary changes, safe paths only).
 * - integrateCandidate applies that patch in an isolated milestone
 *   branch/worktree (never by copying a whole tree into the user's
 *   checkout), refuses base drift/conflicts while retaining the candidate,
 *   re-resolves live authority (grant snapshots are refused), and verifies
 *   the integrated result through the 07 verification runner.
 * - applyToCheckout is a separate authorized operation with clean-base
 *   checks that applies the integrated result to the user's checkout.
 *
 * All mutating methods take a {commandId, actor} envelope and are
 * idempotent: replaying a commandId with the identical payload returns the
 * original result, while reusing it with a different payload fails. The
 * runtime never imports CLI modules.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ArtifactStore } from "../artifact-store.ts";
import { readWorktreeMarker, WorktreeManager, WorktreeOwnershipError } from "../isolation/worktree-manager.ts";
import { computeWorkspaceTreeDigest, VerificationRunner } from "../verification/runner.ts";
import type { MilestoneAssessment, VerificationExecutor } from "../verification/types.ts";
import { canonicalJsonStringify } from "./proposal-digest.ts";
import { CommandConflictError, type ProjectStore, ValidationError } from "./store.ts";

export {
	WORKTREE_OWNER_MARKER as INTEGRATION_OWNER_MARKER,
	WorktreeOwnershipError,
} from "../isolation/worktree-manager.ts";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const INTEGRATION_IDENTITY_NAME = "engineering-runtime";
const INTEGRATION_IDENTITY_EMAIL = "engineering-runtime@local";

export class UnsafePathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsafePathError";
	}
}

export class DirtyBaseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DirtyBaseError";
	}
}

export class BaseDriftError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BaseDriftError";
	}
}

export class PatchConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchConflictError";
	}
}

export class StaleAuthorityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StaleAuthorityError";
	}
}

export class IntegrationVerificationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IntegrationVerificationError";
	}
}

export class IntegrationTamperError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IntegrationTamperError";
	}
}

export class CheckoutAuthorizationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckoutAuthorizationError";
	}
}

export interface IntegrationCommandEnvelope {
	commandId: string;
	actor: string;
}

export type PatchFileStatus = "added" | "modified" | "deleted" | "renamed" | "typechange";

export interface PatchFileEntry {
	path: string;
	status: PatchFileStatus;
	oldPath?: string;
	oldMode?: string;
	newMode?: string;
	binary: boolean;
}

export interface AttemptReference {
	projectId: string;
	runId: string;
	attemptId: string;
}

export interface CaptureCandidatePatchInput extends IntegrationCommandEnvelope {
	baseRepoPath: string;
	candidatePath: string;
	capturedBaseInput?: string;
	sourceAttempt?: AttemptReference;
}

export interface CandidatePatchRecord {
	kind: "candidate-patch";
	commandId: string;
	actor: string;
	baseRepoPath: string;
	baseRevision: string;
	baseWasDirty: boolean;
	capturedBaseInput?: string;
	candidatePath: string;
	candidateDigest: string;
	patch: string;
	patchDigest: string;
	files: PatchFileEntry[];
	sourceAttempt?: AttemptReference;
	createdAt: string;
}

export interface IntegrationVerifierBundle {
	executor: VerificationExecutor;
	artifactStore: ArtifactStore;
	projectStore: ProjectStore;
	authority?: string;
}

export interface IntegrateCandidateInput extends IntegrationCommandEnvelope {
	patch: CandidatePatchRecord;
	branchName?: string;
	worktreeParentDir?: string;
	projectId: string;
	milestoneId: string;
	verifier: IntegrationVerifierBundle;
	liveGrant: unknown;
	sourceAttempt?: AttemptReference;
}

export interface CandidateIntegrationRecord {
	kind: "candidate-integration";
	commandId: string;
	actor: string;
	projectId: string;
	milestoneId: string;
	baseRepoPath: string;
	baseRevision: string;
	branchName: string;
	worktreePath: string;
	patchDigest: string;
	integratedCommit: string;
	integratedTreeDigest: string;
	assessment: MilestoneAssessment;
	files: PatchFileEntry[];
	sourceAttempt?: AttemptReference;
	createdAt: string;
}

export interface CheckoutAuthorization {
	actor: string;
	operation: string;
	operationDigest: string;
	expiresAt?: string;
}

export interface ApplyToCheckoutInput extends IntegrationCommandEnvelope {
	integration: CandidateIntegrationRecord;
	checkoutPath: string;
	authorization?: CheckoutAuthorization;
}

export interface CheckoutApplyResult {
	commandId: string;
	actor: string;
	checkoutPath: string;
	appliedFiles: string[];
	checkoutDigest: string;
	appliedAt: string;
}

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

async function runGit(cwd: string, args: string[], env?: Record<string, string>): Promise<GitResult> {
	try {
		const { stdout, stderr } = await execFileAsync("git", args, {
			cwd,
			env: { ...process.env, ...env },
			maxBuffer: GIT_MAX_BUFFER,
			encoding: "utf8",
		});
		return { code: 0, stdout: String(stdout), stderr: String(stderr) };
	} catch (error) {
		const failure = error as { code?: number; stdout?: unknown; stderr?: unknown };
		return {
			code: typeof failure.code === "number" ? failure.code : 1,
			stdout: typeof failure.stdout === "string" ? failure.stdout : "",
			stderr: typeof failure.stderr === "string" ? failure.stderr : "",
		};
	}
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Rejects patch paths that could escape the repository: absolute paths,
 * parent traversals, embedded .git segments, and empty paths.
 */
export function assertSafeIntegrationPath(path: string): void {
	if (!path || typeof path !== "string" || path.includes("\0")) {
		throw new UnsafePathError(`Refusing unsafe patch path '${path}': path must be a non-empty relative path`);
	}
	if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\")) {
		throw new UnsafePathError(`Refusing unsafe patch path '${path}': absolute paths are not allowed`);
	}
	const segments = path.split("/");
	for (const segment of segments) {
		if (segment === "..") {
			throw new UnsafePathError(`Refusing unsafe patch path '${path}': parent traversal is not allowed`);
		}
		if (segment === ".git") {
			throw new UnsafePathError(`Refusing unsafe patch path '${path}': .git paths are not allowed`);
		}
		if (segment === "") {
			throw new UnsafePathError(`Refusing unsafe patch path '${path}': empty path segments are not allowed`);
		}
	}
}

function unquoteGitPath(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			return JSON.parse(trimmed) as string;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	return trimmed;
}

function parseRawEntries(raw: string): Array<{
	path: string;
	status: PatchFileStatus;
	oldPath?: string;
	oldMode?: string;
	newMode?: string;
}> {
	const entries: Array<{
		path: string;
		status: PatchFileStatus;
		oldPath?: string;
		oldMode?: string;
		newMode?: string;
	}> = [];
	const tokens = raw.split("\0").filter((token) => token.length > 0);
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		// With -z, the header and each path are separate NUL-terminated
		// fields: ":oldmode newmode oldsha newsha STATUS[score]" then the
		// path (renames carry old and new paths as two fields).
		const match = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([ADMRTUC])(\d*)$/.exec(token);
		if (!match) {
			throw new ValidationError(`Unable to parse raw diff entry '${token.slice(0, 80)}'`);
		}
		const [, oldMode, newMode, , , letter] = match;
		const statusLetter = letter;
		const takePath = (): string => {
			const next = tokens[i + 1];
			if (next === undefined || next.startsWith(":")) {
				throw new ValidationError("Unable to parse raw diff entry: missing path field");
			}
			i += 1;
			return unquoteGitPath(next);
		};
		if (statusLetter === "R" || statusLetter === "C") {
			const oldPath = takePath();
			const newPath = takePath();
			entries.push({
				path: newPath,
				status: statusLetter === "R" ? "renamed" : "modified",
				oldPath,
				oldMode,
				newMode,
			});
			continue;
		}
		const path = takePath();
		const status: PatchFileStatus =
			statusLetter === "A"
				? "added"
				: statusLetter === "D"
					? "deleted"
					: statusLetter === "T"
						? "typechange"
						: "modified";
		entries.push({
			path,
			status,
			...(oldMode !== newMode ? { oldMode, newMode } : {}),
		});
	}
	return entries;
}

function patchSectionPaths(header: string): { oldPath: string | null; newPath: string | null } {
	const prefix = "diff --git ";
	if (!header.startsWith(prefix)) return { oldPath: null, newPath: null };
	const rest = header.slice(prefix.length);
	const parts: string[] = [];
	let i = 0;
	while (i < rest.length && parts.length < 2) {
		while (rest[i] === " ") i += 1;
		if (rest[i] === '"') {
			let j = i + 1;
			let out = "";
			while (j < rest.length && rest[j] !== '"') {
				if (rest[j] === "\\" && j + 1 < rest.length) {
					out += rest[j] + rest[j + 1];
					j += 2;
				} else {
					out += rest[j] ?? "";
					j += 1;
				}
			}
			parts.push(`"${out}"`);
			i = j + 1;
		} else {
			let j = i;
			while (j < rest.length && rest[j] !== " ") j += 1;
			parts.push(rest.slice(i, j));
			i = j;
		}
	}
	if (parts.length < 2) return { oldPath: null, newPath: null };
	const strip = (value: string): string | null => {
		const unquoted = unquoteGitPath(value);
		if (unquoted === "/dev/null") return null;
		return unquoted.replace(/^[ab]\//, "");
	};
	return { oldPath: strip(parts[0] ?? ""), newPath: strip(parts[1] ?? "") };
}

function binaryPathsInPatch(patch: string): Set<string> {
	const flagged = new Set<string>();
	const lines = patch.split("\n");
	let current: string[] = [];
	const flush = (): void => {
		if (current.length === 0) return;
		const header = current[0];
		const { oldPath, newPath } = patchSectionPaths(header);
		const isBinary = current.some((line) => line.startsWith("GIT binary patch") || line.startsWith("Binary "));
		if (isBinary) {
			for (const candidate of [newPath, oldPath]) {
				if (candidate) flagged.add(candidate);
			}
		}
		current = [];
	};
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			flush();
			current.push(line);
		} else if (current.length > 0) {
			current.push(line);
		}
	}
	flush();
	return flagged;
}

function slugCommandId(commandId: string): string {
	return commandId
		.trim()
		.replace(/[^A-Za-z0-9-_]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 120);
}

function requireAttemptReference(value: unknown, field: string): AttemptReference {
	if (!value || typeof value !== "object") {
		throw new ValidationError(`${field} must be an object if provided`);
	}
	const ref = value as Partial<AttemptReference>;
	const projectId = ref.projectId;
	const runId = ref.runId;
	const attemptId = ref.attemptId;
	const fields: Array<[string, unknown]> = [
		["projectId", projectId],
		["runId", runId],
		["attemptId", attemptId],
	];
	for (const [key, fieldValue] of fields) {
		if (!fieldValue || typeof fieldValue !== "string" || !fieldValue.trim()) {
			throw new ValidationError(`${field}.${key} is required and must be a non-empty string`);
		}
	}
	return {
		projectId: (projectId as string).trim(),
		runId: (runId as string).trim(),
		attemptId: (attemptId as string).trim(),
	};
}

export class CandidateIntegrationService {
	private readonly worktreeManager: WorktreeManager;
	private readonly ledger = new Map<string, { digest: string; result: unknown }>();

	constructor(deps?: { worktreeManager?: WorktreeManager }) {
		this.worktreeManager = deps?.worktreeManager ?? new WorktreeManager();
	}

	private requireEnvelope(input: { commandId?: string; actor?: string }): { commandId: string; actor: string } {
		if (!input || typeof input !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!input.commandId || typeof input.commandId !== "string" || !input.commandId.trim()) {
			throw new ValidationError("commandId is required and must be a non-empty string");
		}
		if (!input.actor || typeof input.actor !== "string" || !input.actor.trim()) {
			throw new ValidationError("actor is required and must be a non-empty string");
		}
		return { commandId: input.commandId.trim(), actor: input.actor.trim() };
	}

	private async idempotent<T>(
		method: string,
		commandId: string,
		payload: unknown,
		produce: () => Promise<T>,
	): Promise<T> {
		const key = `${method}:${commandId}`;
		const digest = sha256Hex(canonicalJsonStringify(payload));
		const existing = this.ledger.get(key);
		if (existing) {
			if (existing.digest !== digest) {
				throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
			}
			return structuredClone(existing.result) as T;
		}
		const result = await produce();
		this.ledger.set(key, { digest, result: structuredClone(result) });
		return result;
	}

	/**
	 * Captures the exact clean base revision and computes the exact patch
	 * between that revision and the candidate workspace, covering deletions,
	 * renames, mode changes, and binary changes. A dirty base is refused
	 * unless the caller explicitly captures the pre-existing dirtiness via
	 * capturedBaseInput.
	 */
	async captureCandidatePatch(input: CaptureCandidatePatchInput): Promise<CandidatePatchRecord> {
		const { commandId, actor } = this.requireEnvelope(input);
		if (!input.baseRepoPath || typeof input.baseRepoPath !== "string" || !input.baseRepoPath.trim()) {
			throw new ValidationError("baseRepoPath is required and must be a non-empty string");
		}
		if (!input.candidatePath || typeof input.candidatePath !== "string" || !input.candidatePath.trim()) {
			throw new ValidationError("candidatePath is required and must be a non-empty string");
		}
		const baseRepoPath = input.baseRepoPath.trim();
		const candidatePath = input.candidatePath.trim();
		const capturedBaseInput = input.capturedBaseInput?.trim() ? input.capturedBaseInput.trim() : undefined;
		const sourceAttempt =
			input.sourceAttempt !== undefined ? requireAttemptReference(input.sourceAttempt, "sourceAttempt") : undefined;

		return this.idempotent<CandidatePatchRecord>(
			"capture",
			commandId,
			{ actor, baseRepoPath, candidatePath, capturedBaseInput, sourceAttempt },
			async () => {
				const head = await runGit(baseRepoPath, ["rev-parse", "HEAD"]);
				if (head.code !== 0) {
					throw new ValidationError(`baseRepoPath '${baseRepoPath}' is not a git repository with a HEAD revision`);
				}
				const baseRevision = head.stdout.trim();
				const status = await runGit(baseRepoPath, ["status", "--porcelain"]);
				if (status.code !== 0) {
					throw new ValidationError(`Unable to inspect base repository status: ${status.stderr.trim()}`);
				}
				const baseWasDirty = status.stdout.trim().length > 0;
				if (baseWasDirty && !capturedBaseInput) {
					throw new DirtyBaseError(
						"Refusing to capture from a dirty base without explicit input capture: pass capturedBaseInput describing the pre-existing dirtiness",
					);
				}
				if (!existsSync(candidatePath)) {
					throw new ValidationError(`candidatePath '${candidatePath}' does not exist`);
				}
				if (existsSync(join(candidatePath, ".git")) && !this.isGitFile(join(candidatePath, ".git"))) {
					throw new ValidationError(
						`candidatePath '${candidatePath}' contains a nested git repository: use a plain directory or linked worktree`,
					);
				}

				const gitDir = await runGit(baseRepoPath, ["rev-parse", "--absolute-git-dir"]);
				if (gitDir.code !== 0) {
					throw new ValidationError(`Unable to resolve git directory for '${baseRepoPath}'`);
				}
				const scratch = await mkdtemp(join(tmpdir(), "candidate-patch-"));
				const indexFile = join(scratch, "index");
				try {
					const stageEnv = {
						GIT_DIR: gitDir.stdout.trim(),
						GIT_WORK_TREE: candidatePath,
						GIT_INDEX_FILE: indexFile,
					};
					const staged = await runGit(candidatePath, ["add", "-A"], stageEnv);
					if (staged.code !== 0) {
						throw new ValidationError(`Unable to stage candidate workspace: ${staged.stderr.trim()}`);
					}
					const indexEnv = { GIT_INDEX_FILE: indexFile };
					const raw = await runGit(
						baseRepoPath,
						["diff", "--cached", "--raw", "-z", "-M", baseRevision],
						indexEnv,
					);
					if (raw.code !== 0) {
						throw new ValidationError(`Unable to compute candidate diff: ${raw.stderr.trim()}`);
					}
					const patchResult = await runGit(
						baseRepoPath,
						["diff", "--cached", "--binary", "-M", "--src-prefix=a/", "--dst-prefix=b/", baseRevision],
						indexEnv,
					);
					if (patchResult.code !== 0) {
						throw new ValidationError(`Unable to render candidate patch: ${patchResult.stderr.trim()}`);
					}
					const rawEntries = parseRawEntries(raw.stdout);
					if (rawEntries.length === 0) {
						throw new ValidationError(
							"Candidate introduces no changes relative to the base revision: nothing to integrate",
						);
					}
					const binaryPaths = binaryPathsInPatch(patchResult.stdout);
					const files: PatchFileEntry[] = rawEntries.map((entry) => {
						assertSafeIntegrationPath(entry.path);
						if (entry.oldPath !== undefined) assertSafeIntegrationPath(entry.oldPath);
						return {
							path: entry.path,
							status: entry.status,
							...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
							...(entry.oldMode !== undefined ? { oldMode: entry.oldMode } : {}),
							...(entry.newMode !== undefined ? { newMode: entry.newMode } : {}),
							binary: binaryPaths.has(entry.path),
						};
					});
					const patch = patchResult.stdout;
					const candidateDigest = computeWorkspaceTreeDigest(candidatePath);
					return {
						kind: "candidate-patch",
						commandId,
						actor,
						baseRepoPath,
						baseRevision,
						baseWasDirty,
						...(capturedBaseInput !== undefined ? { capturedBaseInput } : {}),
						candidatePath,
						candidateDigest,
						patch,
						patchDigest: sha256Hex(patch),
						files,
						...(sourceAttempt !== undefined ? { sourceAttempt } : {}),
						createdAt: new Date().toISOString(),
					};
				} finally {
					await rm(scratch, { recursive: true, force: true });
				}
			},
		);
	}

	/**
	 * Integrates a captured patch in an isolated milestone branch/worktree
	 * and verifies the integrated result through the 07 verification runner.
	 * The user's checkout is never touched. Base drift and patch conflicts
	 * are refused while the candidate workspace is retained. Grant snapshots
	 * are refused: the caller must re-resolve the live grant.
	 *
	 * Run-table binding (09.6 note): a presented sourceAttempt (explicit or
	 * carried by the patch record) is recorded as provenance but NOT
	 * existence-checked here. Mandatory existence validation is deferred:
	 * the reviewed 09.4 suite exercises integrate-candidate with decorative
	 * sourceAttempts and no durable run rows, so refusing unknown runs
	 * would break that contract. The follow-up that owns 09.4's fixtures
	 * should bind real runs there (or make sourceAttempt mandatory) rather
	 * than this slice redefining the seam.
	 *
	 * Idempotency note (verifier swaps): the ledger keys on commandId plus
	 * the payload digest (actor, patch digest, project, milestone, branch,
	 * worktree dir, sourceAttempt) and does NOT bind the verifier bundle —
	 * executors are not serializable. Replaying a commandId with a different
	 * verifier replays the ORIGINAL result; use a fresh commandId to
	 * re-verify under a new verifier.
	 */
	async integrateCandidate(input: IntegrateCandidateInput): Promise<CandidateIntegrationRecord> {
		const { commandId, actor } = this.requireEnvelope(input);
		if (!input || typeof input !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!input.projectId || typeof input.projectId !== "string" || !input.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (!input.milestoneId || typeof input.milestoneId !== "string" || !input.milestoneId.trim()) {
			throw new ValidationError("milestoneId is required and must be a non-empty string");
		}
		if (!input.verifier || typeof input.verifier !== "object") {
			throw new ValidationError(
				"verifier is required and must bundle the 07 executor, artifact store, and project store",
			);
		}
		const projectId = input.projectId.trim();
		const milestoneId = input.milestoneId.trim();
		const sourceAttempt =
			input.sourceAttempt !== undefined ? requireAttemptReference(input.sourceAttempt, "sourceAttempt") : undefined;

		return this.idempotent<CandidateIntegrationRecord>(
			"integrate",
			commandId,
			{
				actor,
				patchDigest: (input.patch as CandidatePatchRecord | undefined)?.patchDigest,
				projectId,
				milestoneId,
				branchName: input.branchName,
				worktreeParentDir: input.worktreeParentDir,
				sourceAttempt,
			},
			async () => {
				this.assertLiveGrant(input.liveGrant);
				const patch = this.requireIntactPatch(input.patch);
				const baseRepoPath = patch.baseRepoPath;

				const head = await runGit(baseRepoPath, ["rev-parse", "HEAD"]);
				if (head.code !== 0 || head.stdout.trim() !== patch.baseRevision) {
					throw new BaseDriftError(
						`Refusing to integrate: base revision drifted (expected ${patch.baseRevision}, current ${head.stdout.trim() || "unknown"}); candidate retained at '${patch.candidatePath}'`,
					);
				}

				const branchName = input.branchName?.trim() || `candidate/${slugCommandId(commandId)}`;
				const refFormat = await runGit(baseRepoPath, ["check-ref-format", `refs/heads/${branchName}`]);
				if (refFormat.code !== 0) {
					throw new ValidationError(`branchName '${branchName}' is not a valid git branch name`);
				}
				const parentDir =
					input.worktreeParentDir && typeof input.worktreeParentDir === "string" && input.worktreeParentDir.trim()
						? input.worktreeParentDir.trim()
						: join(tmpdir(), "engineering-runtime-candidates");
				const targetDir = join(parentDir, slugCommandId(commandId) || "candidate");
				if (existsSync(targetDir) && !readWorktreeMarker(targetDir)) {
					throw new WorktreeOwnershipError(
						`Refusing to delete unmanaged directory '${targetDir}': missing ownership marker`,
					);
				}

				const worktreePath = await this.worktreeManager.createBranchWorktree(baseRepoPath, {
					branch: branchName,
					baseRevision: patch.baseRevision,
					targetDir,
					purpose: "candidate-integration",
					owner: actor,
				});

				const scratch = await mkdtemp(join(tmpdir(), "candidate-apply-"));
				try {
					const patchFile = join(scratch, "candidate.patch");
					await writeFile(patchFile, patch.patch, "utf8");
					const check = await runGit(worktreePath, ["apply", "--check", patchFile]);
					if (check.code !== 0) {
						throw new PatchConflictError(
							`Refusing to integrate: patch does not apply cleanly onto ${patch.baseRevision} (${check.stderr.trim()}); candidate retained at '${worktreePath}' on branch '${branchName}'`,
						);
					}
					const applied = await runGit(worktreePath, ["apply", "--index", patchFile]);
					if (applied.code !== 0) {
						throw new PatchConflictError(
							`Refusing to integrate: patch application failed (${applied.stderr.trim()}); candidate retained at '${worktreePath}' on branch '${branchName}'`,
						);
					}
					const committed = await runGit(worktreePath, [
						"-c",
						`user.name=${INTEGRATION_IDENTITY_NAME}`,
						"-c",
						`user.email=${INTEGRATION_IDENTITY_EMAIL}`,
						"commit",
						"-qm",
						`candidate integration ${patch.patchDigest.slice(0, 12)} for ${projectId}/${milestoneId}`,
					]);
					if (committed.code !== 0) {
						throw new PatchConflictError(
							`Refusing to integrate: unable to commit integrated result (${committed.stderr.trim()}); candidate retained at '${worktreePath}'`,
						);
					}
					const integratedCommit = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

					const treeDigestBefore = computeWorkspaceTreeDigest(worktreePath);
					const assessment = await VerificationRunner.verifyMilestone({
						projectId,
						milestoneId,
						executor: input.verifier.executor,
						artifactStore: input.verifier.artifactStore,
						projectStore: input.verifier.projectStore,
						candidateWorkspaceDir: worktreePath,
						candidateTreeDigest: treeDigestBefore,
						...(input.verifier.authority !== undefined ? { authority: input.verifier.authority } : {}),
					});
					const treeDigestAfter = computeWorkspaceTreeDigest(worktreePath);
					if (treeDigestBefore !== treeDigestAfter) {
						throw new IntegrationVerificationError(
							"Refusing to integrate: integrated workspace was modified during 07 verification; candidate retained for inspection",
						);
					}
					if (assessment.overallStatus !== "satisfied") {
						throw new IntegrationVerificationError(
							`Refusing to integrate: 07 verification of the integrated result is '${assessment.overallStatus}', not 'satisfied'; per-task checks cannot substitute; candidate retained at '${worktreePath}'`,
						);
					}

					return {
						kind: "candidate-integration",
						commandId,
						actor,
						projectId,
						milestoneId,
						baseRepoPath,
						baseRevision: patch.baseRevision,
						branchName,
						worktreePath,
						patchDigest: patch.patchDigest,
						integratedCommit,
						integratedTreeDigest: treeDigestAfter,
						assessment,
						files: patch.files,
						...((sourceAttempt ?? patch.sourceAttempt)
							? { sourceAttempt: sourceAttempt ?? patch.sourceAttempt }
							: {}),
						createdAt: new Date().toISOString(),
					};
				} finally {
					await rm(scratch, { recursive: true, force: true });
				}
			},
		);
	}

	/**
	 * Recomputes the integrated tree digest and refuses when the integrated
	 * result was tampered with (or removed) after 07 verification.
	 */
	async assertIntegratedIntact(input: { worktreePath: string; integratedTreeDigest: string }): Promise<string> {
		if (!input || typeof input !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!input.worktreePath || typeof input.worktreePath !== "string" || !input.worktreePath.trim()) {
			throw new ValidationError("worktreePath is required and must be a non-empty string");
		}
		if (
			!input.integratedTreeDigest ||
			typeof input.integratedTreeDigest !== "string" ||
			!input.integratedTreeDigest.trim()
		) {
			throw new ValidationError("integratedTreeDigest is required and must be a non-empty string");
		}
		if (!existsSync(input.worktreePath)) {
			throw new IntegrationTamperError(
				`Integrated workspace '${input.worktreePath}' is missing after verification: refusing as tampered`,
			);
		}
		const current = computeWorkspaceTreeDigest(input.worktreePath);
		if (current !== input.integratedTreeDigest) {
			throw new IntegrationTamperError(
				"Integrated workspace was modified after 07 verification: refusing as tampered",
			);
		}
		return current;
	}

	/**
	 * Applies a 07-verified integration to the user's checkout as a separate
	 * authorized operation. Requires explicit authorization binding the exact
	 * patch digest, a clean checkout at the captured base revision, and an
	 * intact integrated result. Never deletes directories; only the exact
	 * patch is applied.
	 */
	async applyToCheckout(input: ApplyToCheckoutInput): Promise<CheckoutApplyResult> {
		const { commandId, actor } = this.requireEnvelope(input);
		if (!input || typeof input !== "object") {
			throw new ValidationError("request is required and must be an object");
		}
		if (!input.integration || typeof input.integration !== "object") {
			throw new ValidationError("integration is required and must be a verified candidate integration record");
		}
		if (!input.checkoutPath || typeof input.checkoutPath !== "string" || !input.checkoutPath.trim()) {
			throw new ValidationError("checkoutPath is required and must be a non-empty string");
		}
		const checkoutPath = input.checkoutPath.trim();
		const authorization = input.authorization;

		return this.idempotent<CheckoutApplyResult>(
			"apply",
			commandId,
			{
				actor,
				integrationCommandId: (input.integration as CandidateIntegrationRecord).commandId,
				patchDigest: (input.integration as CandidateIntegrationRecord).patchDigest,
				checkoutPath,
				authorization,
			},
			async () => {
				const integration = input.integration as CandidateIntegrationRecord;
				this.requireCheckoutAuthorization(authorization, actor, integration);
				if (integration.kind !== "candidate-integration" || integration.assessment?.overallStatus !== "satisfied") {
					throw new CheckoutAuthorizationError(
						"Refusing checkout application: integration was not verified through 07 (overallStatus must be 'satisfied')",
					);
				}
				await this.assertIntegratedIntact({
					worktreePath: integration.worktreePath,
					integratedTreeDigest: integration.integratedTreeDigest,
				});

				const head = await runGit(checkoutPath, ["rev-parse", "HEAD"]);
				if (head.code !== 0) {
					throw new CheckoutAuthorizationError(
						`Refusing checkout application: '${checkoutPath}' is not a git repository`,
					);
				}
				const status = await runGit(checkoutPath, ["status", "--porcelain"]);
				if (status.code !== 0) {
					throw new CheckoutAuthorizationError(`Unable to inspect checkout status: ${status.stderr.trim()}`);
				}
				if (status.stdout.trim().length > 0) {
					throw new DirtyBaseError("Refusing checkout application onto a dirty checkout: commit or stash first");
				}
				if (head.stdout.trim() !== integration.baseRevision) {
					throw new BaseDriftError(
						`Refusing checkout application: checkout base drifted (expected ${integration.baseRevision}, current ${head.stdout.trim()})`,
					);
				}

				const scratch = await mkdtemp(join(tmpdir(), "checkout-apply-"));
				try {
					const diff = await runGit(integration.baseRepoPath, [
						"diff",
						"--binary",
						"-M",
						"--src-prefix=a/",
						"--dst-prefix=b/",
						integration.baseRevision,
						integration.integratedCommit,
					]);
					if (diff.code !== 0 || diff.stdout.trim().length === 0) {
						throw new CheckoutAuthorizationError(
							"Refusing checkout application: unable to re-derive the integrated patch from the milestone branch",
						);
					}
					if (sha256Hex(diff.stdout) !== integration.patchDigest) {
						throw new CheckoutAuthorizationError(
							"Refusing checkout application: integrated branch no longer matches the verified patch digest",
						);
					}
					const patchFile = join(scratch, "checkout.patch");
					await writeFile(patchFile, diff.stdout, "utf8");
					const check = await runGit(checkoutPath, ["apply", "--check", patchFile]);
					if (check.code !== 0) {
						throw new PatchConflictError(
							`Refusing checkout application: patch does not apply cleanly (${check.stderr.trim()})`,
						);
					}
					const applied = await runGit(checkoutPath, ["apply", patchFile]);
					if (applied.code !== 0) {
						throw new PatchConflictError(`Checkout application failed (${applied.stderr.trim()})`);
					}
					const names = await runGit(checkoutPath, ["diff", "--name-only"]);
					const appliedFiles = names.stdout
						.split("\n")
						.map((line) => line.trim())
						.filter(Boolean);
					return {
						commandId,
						actor,
						checkoutPath,
						appliedFiles,
						checkoutDigest: computeWorkspaceTreeDigest(checkoutPath),
						appliedAt: new Date().toISOString(),
					};
				} finally {
					await rm(scratch, { recursive: true, force: true });
				}
			},
		);
	}

	private assertLiveGrant(liveGrant: unknown): void {
		const grant = liveGrant as { capabilities?: unknown; issuedBy?: unknown } | null;
		if (
			!grant ||
			typeof grant !== "object" ||
			!(grant.capabilities instanceof Set) ||
			typeof grant.issuedBy !== "string" ||
			!grant.issuedBy.trim()
		) {
			throw new StaleAuthorityError(
				"Refusing to integrate without live authority: re-resolve the live grant (with a capability Set) for the integrate step; serialized grant snapshots are not authority",
			);
		}
	}

	private requireIntactPatch(patch: unknown): CandidatePatchRecord {
		const record = patch as CandidatePatchRecord | null;
		if (!record || typeof record !== "object" || record.kind !== "candidate-patch") {
			throw new ValidationError("patch is required and must be a candidate patch record from captureCandidatePatch");
		}
		if (!record.patch || typeof record.patch !== "string" || !record.baseRevision) {
			throw new ValidationError("patch record is malformed: missing patch text or base revision");
		}
		if (sha256Hex(record.patch) !== record.patchDigest) {
			throw new ValidationError("Refusing to integrate: patch digest mismatch; the captured patch was modified");
		}
		if (!Array.isArray(record.files)) {
			throw new ValidationError("patch record is malformed: missing file entries");
		}
		for (const file of record.files) {
			assertSafeIntegrationPath(file.path);
			if (file.oldPath !== undefined) assertSafeIntegrationPath(file.oldPath);
		}
		return record;
	}

	private requireCheckoutAuthorization(
		authorization: CheckoutAuthorization | undefined,
		actor: string,
		integration: CandidateIntegrationRecord,
	): void {
		if (!authorization || typeof authorization !== "object") {
			throw new CheckoutAuthorizationError(
				"Refusing checkout application: explicit authorization is required as a separate operation",
			);
		}
		if (!authorization.actor || typeof authorization.actor !== "string" || authorization.actor.trim() !== actor) {
			throw new CheckoutAuthorizationError(
				"Refusing checkout application: authorization actor must match the authenticated owner applying the checkout",
			);
		}
		if (authorization.operation !== "checkout.apply") {
			throw new CheckoutAuthorizationError(
				`Refusing checkout application: authorization operation must be 'checkout.apply', got '${authorization.operation}'`,
			);
		}
		if (authorization.operationDigest !== integration.patchDigest) {
			throw new CheckoutAuthorizationError(
				"Refusing checkout application: authorization digest does not bind the exact verified patch",
			);
		}
		if (authorization.expiresAt !== undefined) {
			const expiry = Date.parse(authorization.expiresAt);
			if (Number.isNaN(expiry)) {
				throw new CheckoutAuthorizationError(
					"Refusing checkout application: authorization expiresAt is not a valid timestamp",
				);
			}
			if (expiry <= Date.now()) {
				throw new CheckoutAuthorizationError("Refusing checkout application: authorization has expired");
			}
		}
	}

	private isGitFile(path: string): boolean {
		try {
			return readFileSync(path, "utf8").startsWith("gitdir:");
		} catch {
			return false;
		}
	}
}
