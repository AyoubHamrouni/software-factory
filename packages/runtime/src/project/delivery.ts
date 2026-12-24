/**
 * Plan 11 (slice 11.1) local delivery package.
 *
 * `project deliver <id> --milestone <id> --destination local` exports a
 * reviewable bundle and manifest built ONLY from actual artifacts:
 *
 * - 07 criterion assessments bound to the exact accepted plan revision,
 *   criterion versions, and candidate tree digest (the refusal oracle for
 *   missing/stale evidence — never silently omitted);
 * - milestone-scoped evidence logs (stdout/stderr artifacts referenced by
 *   the bound verification runs — never unrelated sources or other
 *   milestones' data);
 * - a real candidate diff captured from the candidate workspace;
 * - caller-supplied limitations and, separately, the owner's review decision.
 *
 * A DeliveryPackage binds milestone/accepted revision, candidate digest,
 * criterion assessments, diff/log artifacts, limitations, and review
 * decision. Delivery status is prepared/requested/confirmed/failed/
 * needs-reconciliation; 11.1 only ever prepares local exports
 * (requested/confirmed carry a remote identity/version and belong to 11.2).
 * Every local export has an actual file artifact on disk. A rejected owner
 * review maps the package to failed (terminal owner refusal);
 * needs-reconciliation is reserved for uncertain remote effects (11.2).
 *
 * Limitations are bundle content: they are bound into the deterministic
 * receipt and the scope-approval operation digest (redacted form), so two
 * exports of the same evidence with different limitations are different
 * deliveries with different receipts, and an approval binds the exact
 * limitation text it reviewed.
 *
 * Content hash and scope approval are rechecked before sending: the
 * candidate digest is recomputed from the workspace when a directory is
 * given (an explicit digest that disagrees is digest drift), and a durable
 * bound approval for operation `delivery.export` must exist for the exact
 * content digest, plan revision, and exporting actor.
 *
 * Preparation and acceptance are separate durable records: preparation
 * writes the bundle + manifest + preparation row; acceptance records the
 * owner's review decision in its own row (and a review-decision.json
 * convenience copy) without rewriting the preparation. Repeated exports of
 * the same request return the same receipt; the receipt is deterministic
 * over the content binding and durable in SQLite across reopen.
 *
 * All mutating methods take a {commandId, actor} envelope and are
 * idempotent: replaying a commandId with the identical payload returns the
 * original result, while reusing it with a different payload fails. The
 * runtime never imports CLI modules. Offline only: no live calls, no
 * publishing, no remote actions.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ArtifactStore } from "../artifact-store.ts";
import { assessMilestone } from "../verification/assessment.ts";
import { computeWorkspaceTreeDigest } from "../verification/runner.ts";
import type { MilestoneAssessment, VerificationRun } from "../verification/types.ts";
import { evaluateProjectApproval } from "./approvals.ts";
import { canonicalJsonStringify } from "./proposal-digest.ts";
import { CommandConflictError, type ProjectStore, ValidationError } from "./store.ts";

/** Delivery lifecycle. 11.1 prepares local exports; requested/confirmed need a remote identity (11.2). */
export type DeliveryStatus = "prepared" | "requested" | "confirmed" | "failed" | "needs-reconciliation";

/** 11.1 supports local export only. Any other destination is refused at the CLI. */
export type DeliveryDestination = "local";

/** Operation bound by the durable scope approval rechecked before export. */
export const DELIVERY_EXPORT_OPERATION = "delivery.export";

export type DeliveryStaleKind = "revision-advanced" | "criterion-changed" | "digest-drifted";

export class MissingEvidenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MissingEvidenceError";
	}
}

export class StaleEvidenceError extends Error {
	readonly staleKind: DeliveryStaleKind;
	constructor(message: string, staleKind: DeliveryStaleKind) {
		super(message);
		this.name = "StaleEvidenceError";
		this.staleKind = staleKind;
	}
}

export class UnsatisfiedEvidenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsatisfiedEvidenceError";
	}
}

export class ScopeApprovalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScopeApprovalError";
	}
}

export interface DeliveryCriterionBinding {
	id: string;
	version: number;
}

export interface DeliveryCriterionAssessment {
	criterionId: string;
	version: number;
	status: string;
	reason: string;
	evidenceRunId?: string;
}

export interface DeliveryManifestFile {
	path: string;
	sha256: string;
	bytes: number;
}

export interface DeliveryManifestAcceptance {
	reviewer: string;
	decision: "approved" | "rejected";
	notes?: string;
	recordedAt: string;
}

export interface DeliveryManifest {
	version: 1;
	receipt: string;
	projectId: string;
	milestoneId: string;
	acceptedRevision: number;
	candidateDigest: string;
	overallStatus: string;
	criteria: DeliveryCriterionAssessment[];
	/** Content files covered by bundleHash. manifest.json and review-decision.json are excluded. */
	files: DeliveryManifestFile[];
	bundleHash: string;
	limitations: string[];
	scopeApproval: {
		operation: string;
		operationDigest: string;
		planRevision: number;
		actor: string;
	};
	acceptance: DeliveryManifestAcceptance | null;
	createdAt: string;
}

export interface DeliveryPreparationRecord {
	receipt: string;
	commandId: string;
	actor: string;
	projectId: string;
	milestoneId: string;
	acceptedRevision: number;
	candidateDigest: string;
	bundlePath: string;
	bundleHash: string;
	createdAt: string;
}

export interface DeliveryAcceptanceRecord {
	receipt: string;
	commandId: string;
	actor: string;
	reviewer: string;
	decision: "approved" | "rejected";
	notes?: string;
	recordedAt: string;
}

export interface DeliveryReviewDecision {
	reviewer: string;
	decision: "approved" | "rejected";
	notes?: string;
	recordedAt: string;
	actor: string;
}

export interface DeliveryPackage {
	receipt: string;
	projectId: string;
	milestoneId: string;
	acceptedRevision: number;
	candidateDigest: string;
	status: DeliveryStatus;
	destination: DeliveryDestination;
	bundlePath: string;
	bundleHash: string;
	manifest: DeliveryManifest;
	limitations: string[];
	reviewDecision: DeliveryReviewDecision | null;
	preparation: DeliveryPreparationRecord;
	createdAt: string;
	updatedAt: string;
}

export interface PrepareLocalDeliveryInput {
	commandId: string;
	actor: string;
	projectId: string;
	milestoneId: string;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	artifactStore: ArtifactStore;
	exportRoot: string;
	limitations?: string[];
}

export interface LocalDeliveryResult {
	receipt: string;
	bundlePath: string;
	manifest: DeliveryManifest;
	package: DeliveryPackage;
}

export interface RecordDeliveryAcceptanceInput {
	commandId: string;
	actor: string;
	receipt: string;
	reviewer: string;
	decision: "approved" | "rejected";
	notes?: string;
}

const SECRET_PATTERNS: RegExp[] = [
	// PEM private key blocks (multiline).
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
	// Well-known token shapes.
	/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
	/\bsk-(?:live|test)-[A-Za-z0-9\-_]{8,}\b/g,
	/\bsk-[A-Za-z0-9\-_]{16,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
	/\bxox[bpas]-[A-Za-z0-9-]{8,}\b/g,
	// Bearer tokens.
	/(\bBearer\s+)[A-Za-z0-9\-._~+/=]{8,}/gi,
	// Key = value assignments for credential-looking keys (value redacted, key kept).
	/([A-Za-z0-9_.-]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key|(?:^|[\s_])token)\s*[:=]\s*)(['"]?)([^\s'";,]+)\2/gi,
];

/**
 * Redacts credential-looking values from text destined for an export bundle.
 * Fail-closed for secrets: known token shapes and credential assignments
 * are replaced with [REDACTED] while ordinary text passes through.
 */
export function redactSecretsText(text: string): string {
	let redacted = text;
	for (const pattern of SECRET_PATTERNS) {
		pattern.lastIndex = 0;
		redacted = redacted.replace(pattern, (...args: unknown[]) => {
			const match = args[0] as string;
			// Assignment pattern carries the key in group 1: keep the key, redact the value.
			if (args.length > 4 && typeof args[1] === "string" && typeof args[3] === "string") {
				const keyPart = args[1] as string;
				if (/password|passwd|secret|key|token/i.test(keyPart) && match.length > keyPart.length) {
					return `${keyPart}[REDACTED]`;
				}
			}
			if (/^Bearer\s+/i.test(match)) {
				const prefix = /^(\bBearer\s+)/i.exec(match)?.[1] ?? "Bearer ";
				return `${prefix}[REDACTED]`;
			}
			return "[REDACTED]";
		});
	}
	return redacted;
}

export interface DeliveryBinding {
	projectId: string;
	milestoneId: string;
	acceptedRevision: number;
	candidateDigest: string;
	criteria: DeliveryCriterionBinding[];
	/**
	 * Bundle content (11.2 decision): limitations are part of the bound
	 * content, so different limitations yield different receipts and require
	 * their own scope approval. Omitted or empty binds identically to 11.1
	 * rows, keeping pre-existing receipts stable.
	 */
	limitations?: string[];
}

function canonicalBinding(binding: DeliveryBinding): string {
	const sortedCriteria = [...binding.criteria]
		.map((c) => ({ id: c.id.trim(), version: c.version }))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version));
	// Redacted form: the binding covers what the bundle actually contains,
	// so raw secrets never perturb receipts or approval digests.
	const limitations = [...(binding.limitations ?? [])]
		.map((l) => redactSecretsText(l.trim()))
		.filter((l) => l.length > 0)
		.sort();
	return canonicalJsonStringify({
		projectId: binding.projectId.trim(),
		milestoneId: binding.milestoneId.trim(),
		acceptedRevision: binding.acceptedRevision,
		candidateDigest: binding.candidateDigest.trim(),
		criteria: sortedCriteria,
		...(limitations.length > 0 ? { limitations } : {}),
	});
}

/**
 * Deterministic receipt for a delivery request: the same content binding
 * always yields the same receipt, across retries and across reopen.
 */
export function computeDeliveryReceipt(binding: DeliveryBinding): string {
	return createHash("sha256")
		.update(`delivery-receipt-v1:${canonicalBinding(binding)}`)
		.digest("hex");
}

/**
 * Content digest bound by the durable scope approval. Record an approval
 * for operation `delivery.export` with this digest (and the accepted plan
 * revision) before exporting; it is rechecked at export time.
 */
export function computeDeliveryOperationDigest(binding: DeliveryBinding): string {
	return createHash("sha256")
		.update(`delivery-export-v1:${canonicalBinding(binding)}`)
		.digest("hex");
}

/**
 * Hash over the bundle content files (path + sha256 pairs). Covers exactly
 * the files listed in manifest.files; manifest.json and review-decision.json
 * are metadata about the bundle, not bundle content.
 */
export function computeBundleHash(files: Array<{ path: string; sha256: string }>): string {
	const sorted = [...files]
		.map((f) => ({ path: f.path, sha256: f.sha256 }))
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return createHash("sha256")
		.update(`delivery-bundle-v1:${canonicalJsonStringify(sorted)}`)
		.digest("hex");
}

function sha256Hex(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

const MAX_DIFF_FILE_BYTES = 256 * 1024;

function runGit(dir: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	} catch {
		return null;
	}
}

function inventoryCandidate(dir: string): string {
	const lines = ["# candidate inventory (workspace is not a git checkout: redacted contents below)"];
	const walk = (current: string): void => {
		let names: string[];
		try {
			names = readdirSync(current).sort();
		} catch {
			return;
		}
		for (const name of names) {
			if (name === ".git") continue;
			const full = join(current, name);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(full);
			} catch {
				continue;
			}
			if (stat.isDirectory()) {
				walk(full);
			} else if (stat.isFile()) {
				const rel = relative(dir, full);
				try {
					const bytes = readFileSync(full);
					const text = bytes.toString("utf8");
					if (stat.size <= MAX_DIFF_FILE_BYTES && text.indexOf(String.fromCharCode(0)) === -1) {
						lines.push(`--- file: ${rel} (sha256: ${sha256Hex(bytes)})`);
						lines.push(text);
					} else {
						lines.push(
							`--- file: ${rel} (sha256: ${sha256Hex(bytes)}; contents omitted: binary or larger than 256KiB)`,
						);
					}
				} catch {
					lines.push(`--- file: ${rel} (unreadable: omitted)`);
				}
			}
		}
	};
	walk(dir);
	return `${lines.join("\n")}\n`;
}

/**
 * Captures the candidate diff from actual workspace state: committed HEAD
 * plus uncommitted tracked changes and redacted untracked file contents.
 * Falls back to a hash inventory when the workspace is not a git checkout.
 */
export function captureCandidateDiff(dir: string): { baseRevision: string; content: string } {
	const head = runGit(dir, ["rev-parse", "HEAD"]);
	if (head === null) {
		return { baseRevision: "non-git-workspace", content: `${inventoryCandidate(dir)}\n` };
	}
	const parts = [`# candidate diff against base revision ${head}`];
	const diff = runGit(dir, ["diff", "HEAD", "--binary", "--src-prefix=a/", "--dst-prefix=b/"]);
	parts.push(diff && diff.length > 0 ? diff : "# no uncommitted tracked changes");
	const status = runGit(dir, ["status", "--porcelain"]) ?? "";
	const untracked = status
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("?? "))
		.map((line) => line.slice(3).trim())
		.filter(Boolean);
	if (untracked.length > 0) {
		parts.push("# untracked candidate files (redacted contents)");
		for (const rel of untracked) {
			const full = join(dir, rel);
			try {
				const stat = statSync(full);
				if (!stat.isFile()) continue;
				if (stat.size > MAX_DIFF_FILE_BYTES) {
					parts.push(`--- untracked: ${rel} (omitted: larger than 256KiB)`);
					continue;
				}
				parts.push(`--- untracked: ${rel}`);
				parts.push(readFileSync(full, "utf8"));
			} catch {
				parts.push(`--- untracked: ${rel} (unreadable: omitted)`);
			}
		}
	}
	return { baseRevision: head, content: `${parts.join("\n")}\n` };
}

function requireEnvelope(input: { commandId?: unknown; actor?: unknown }): { commandId: string; actor: string } {
	if (!input || typeof input !== "object") throw new ValidationError("request is required and must be an object");
	if (typeof input.commandId !== "string" || !input.commandId.trim()) {
		throw new ValidationError("commandId is required and must be a non-empty string");
	}
	if (typeof input.actor !== "string" || !input.actor.trim()) {
		throw new ValidationError("actor is required and must be a non-empty string");
	}
	return { commandId: input.commandId.trim(), actor: input.actor.trim() };
}

export interface DeliveryServiceDeps {
	projectStore: ProjectStore;
	exportRoot: string;
}

interface BundleFile {
	path: string;
	content: string;
}

export class DeliveryService {
	private readonly projectStore: ProjectStore;
	private readonly exportRoot: string;

	constructor(deps: DeliveryServiceDeps) {
		if (!deps || typeof deps !== "object") throw new ValidationError("delivery service deps are required");
		if (!deps.projectStore || typeof deps.projectStore !== "object") {
			throw new ValidationError("projectStore is required");
		}
		if (typeof deps.exportRoot !== "string" || !deps.exportRoot.trim()) {
			throw new ValidationError("exportRoot is required and must be a non-empty string");
		}
		this.projectStore = deps.projectStore;
		this.exportRoot = deps.exportRoot.trim();
	}

	/**
	 * Exports a local review bundle + manifest for a milestone. Refuses
	 * (never silently omits) when evidence is missing/stale/unsatisfied or
	 * when no bound scope approval authorizes the export. Idempotent: the
	 * same request returns the same receipt; replaying a commandId with the
	 * identical payload returns the original result.
	 */
	async prepareLocalDelivery(input: PrepareLocalDeliveryInput): Promise<LocalDeliveryResult> {
		const { commandId, actor } = requireEnvelope(input);
		if (typeof input.projectId !== "string" || !input.projectId.trim()) {
			throw new ValidationError("projectId is required and must be a non-empty string");
		}
		if (typeof input.milestoneId !== "string" || !input.milestoneId.trim()) {
			throw new ValidationError("milestoneId is required and must be a non-empty string");
		}
		if (!input.artifactStore || typeof input.artifactStore !== "object") {
			throw new ValidationError("artifactStore is required");
		}
		const projectId = input.projectId.trim();
		const milestoneId = input.milestoneId.trim();
		const limitations = Array.isArray(input.limitations) ? input.limitations : [];
		for (const limitation of limitations) {
			if (typeof limitation !== "string" || !limitation.trim()) {
				throw new ValidationError("limitations must contain only non-empty strings if provided");
			}
		}
		const candidateWorkspaceDir =
			typeof input.candidateWorkspaceDir === "string" && input.candidateWorkspaceDir.trim()
				? input.candidateWorkspaceDir.trim()
				: undefined;
		const explicitDigest =
			typeof input.candidateTreeDigest === "string" && input.candidateTreeDigest.trim()
				? input.candidateTreeDigest.trim()
				: undefined;

		const idempotencyInput = {
			projectId,
			milestoneId,
			candidateWorkspaceDir,
			candidateTreeDigest: explicitDigest,
			limitations,
			exportRoot: this.exportRoot,
		};
		const existingCommand = this.projectStore.getCommandResult<LocalDeliveryResult>(commandId);
		if (existingCommand) {
			if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
				return structuredClone(existingCommand.result);
			}
			throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
		}

		const project = this.projectStore.getProject(projectId);
		if (!project) throw new ValidationError(`Project '${projectId}' not found`);
		const milestone = project.milestones[milestoneId];
		if (!milestone) {
			throw new ValidationError(`Milestone '${milestoneId}' not found in project '${projectId}'`);
		}
		if (milestone.criteria.length === 0) {
			throw new MissingEvidenceError(
				`Refusing delivery of milestone '${milestoneId}': the milestone defines no acceptance criteria, ` +
					`so there is no evidence bar to satisfy. Add criteria through a reviewed revision via ` +
					`propose/accept, then verify and re-export.`,
			);
		}
		const acceptedRevision = project.acceptedPlanRevision;

		// Content hash recheck: recompute from the workspace when a directory
		// is given; an explicit digest that disagrees is digest drift.
		let candidateDigest = explicitDigest;
		if (candidateWorkspaceDir !== undefined) {
			if (!existsSync(candidateWorkspaceDir)) {
				throw new ValidationError(`candidateWorkspaceDir '${candidateWorkspaceDir}' does not exist`);
			}
			const recomputed = computeWorkspaceTreeDigest(candidateWorkspaceDir);
			if (candidateDigest !== undefined && candidateDigest !== recomputed) {
				throw new StaleEvidenceError(
					`Refusing delivery of milestone '${milestoneId}': the explicit candidate digest ` +
						`'${candidateDigest}' does not match the recomputed workspace digest '${recomputed}'. ` +
						`The candidate changed after the digest was recorded: re-verify the current workspace, ` +
						`then re-export with the fresh digest.`,
					"digest-drifted",
				);
			}
			candidateDigest = recomputed;
		}
		if (candidateDigest === undefined) {
			throw new ValidationError("candidateWorkspaceDir or candidateTreeDigest is required");
		}

		// Refusal oracle: the 07 assessment binding over the exact current
		// revision, criterion versions, and candidate digest.
		const runs = this.projectStore.getVerificationRuns(projectId, milestoneId);
		const assessment: MilestoneAssessment = assessMilestone({
			projectId,
			milestoneId,
			acceptedPlanRevision: acceptedRevision,
			candidateTreeDigest: candidateDigest,
			criteria: milestone.criteria,
			runs,
			artifactStore: input.artifactStore,
		});
		this.refuseUnlessSatisfied(projectId, milestoneId, milestone.criteria, runs, assessment);

		const criteriaBinding: DeliveryCriterionBinding[] = milestone.criteria.map((c) => ({
			id: c.id,
			version: c.version,
		}));
		// Limitations are bundle content: redact first, then bind the redacted
		// form into the receipt and the scope-approval digest.
		const redactedLimitations = limitations.map((l) => redactSecretsText(l.trim()));
		const binding: DeliveryBinding = {
			projectId,
			milestoneId,
			acceptedRevision,
			candidateDigest,
			criteria: criteriaBinding,
			...(redactedLimitations.length > 0 ? { limitations: redactedLimitations } : {}),
		};
		const operationDigest = computeDeliveryOperationDigest(binding);

		// Scope approval recheck before sending: exact operation, payload
		// digest, plan revision, and exporting actor.
		const approvals = this.projectStore.getApprovals(projectId);
		const evaluation = evaluateProjectApproval(approvals, {
			operation: DELIVERY_EXPORT_OPERATION,
			operationDigest,
			planRevision: acceptedRevision,
			actor,
		});
		if (!evaluation.approved) {
			throw new ScopeApprovalError(
				`Refusing delivery of milestone '${milestoneId}': ${evaluation.reason}. ` +
					`Record a bound durable approval for operation '${DELIVERY_EXPORT_OPERATION}' with payload ` +
					`digest '${operationDigest}' at plan revision ${acceptedRevision} for actor '${actor}', ` +
					`then re-export. Scope acceptance never implies delivery: the approval must bind this exact content.`,
			);
		}

		const receipt = computeDeliveryReceipt(binding);
		const bundlePath = join(this.exportRoot, receipt);

		// Bundle content from actual artifacts only: milestone-scoped
		// evidence logs, the real candidate diff, and the assessment.
		const files: BundleFile[] = [];
		for (const c of milestone.criteria) {
			const assessed = assessment.criteria[c.id]!;
			const run = assessed.evidenceRunId ? runs.find((r) => r.runId === assessed.evidenceRunId) : undefined;
			files.push({
				path: `logs/${c.id}.stdout.log`,
				content: this.evidenceLogText(input.artifactStore, run, "stdout"),
			});
			files.push({
				path: `logs/${c.id}.stderr.log`,
				content: this.evidenceLogText(input.artifactStore, run, "stderr"),
			});
		}
		const diffSource =
			candidateWorkspaceDir !== undefined
				? captureCandidateDiff(candidateWorkspaceDir)
				: {
						baseRevision: "digest-only-export",
						content: "# no workspace directory provided: digest-only export\n",
					};
		files.push({ path: "candidate.diff", content: diffSource.content });
		files.push({
			path: "assessment.json",
			// Deterministic projection: assessedAt is wall-clock metadata
			// and must not perturb the bundle hash across repeat exports.
			content: `${JSON.stringify(
				{
					projectId: assessment.projectId,
					milestoneId: assessment.milestoneId,
					acceptedPlanRevision: assessment.acceptedPlanRevision,
					candidateTreeDigest: assessment.candidateTreeDigest,
					overallStatus: assessment.overallStatus,
					criteria: Object.fromEntries(
						Object.entries(assessment.criteria).map(([id, a]) => [
							id,
							{ criterionId: a.criterionId, version: a.version, status: a.status, reason: a.reason },
						]),
					),
				},
				null,
				2,
			)}\n`,
		});
		files.push({
			path: "limitations.txt",
			content:
				redactedLimitations.length > 0
					? `${redactedLimitations.map((l) => `- ${l}`).join("\n")}\n`
					: "No limitations recorded.\n",
		});

		const redactedFiles = files.map((f) => ({ path: f.path, content: redactSecretsText(f.content) }));
		const manifestFiles: DeliveryManifestFile[] = redactedFiles.map((f) => {
			const bytes = Buffer.from(f.content, "utf8");
			return { path: f.path, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
		});
		const bundleHash = computeBundleHash(manifestFiles);
		const manifest: DeliveryManifest = {
			version: 1,
			receipt,
			projectId,
			milestoneId,
			acceptedRevision,
			candidateDigest,
			overallStatus: assessment.overallStatus,
			criteria: milestone.criteria.map((c) => {
				const a = assessment.criteria[c.id]!;
				return {
					criterionId: a.criterionId,
					version: a.version,
					status: a.status,
					reason: a.reason,
					...(a.evidenceRunId !== undefined ? { evidenceRunId: a.evidenceRunId } : {}),
				};
			}),
			files: manifestFiles,
			bundleHash,
			limitations: redactedLimitations,
			scopeApproval: {
				operation: DELIVERY_EXPORT_OPERATION,
				operationDigest,
				planRevision: acceptedRevision,
				actor,
			},
			acceptance: null,
			createdAt: new Date().toISOString(),
		};

		const existingRow = this.projectStore.getDeliveryRow(receipt);
		if (existingRow) {
			const stored = JSON.parse(existingRow.preparationJson) as DeliveryPackage;
			if (stored.bundleHash !== bundleHash) {
				throw new ValidationError(
					`Delivery receipt '${receipt}' already exists with a different bundle hash: ` +
						`the stored preparation needs-reconciliation and will not be overwritten. ` +
						`Inspect the stored bundle at '${stored.bundlePath}' before proceeding.`,
				);
			}
		} else {
			const createdAt = new Date().toISOString();
			const preparation: DeliveryPreparationRecord = {
				receipt,
				commandId,
				actor,
				projectId,
				milestoneId,
				acceptedRevision,
				candidateDigest,
				bundlePath,
				bundleHash,
				createdAt,
			};
			const storedPackage: DeliveryPackage = {
				receipt,
				projectId,
				milestoneId,
				acceptedRevision,
				candidateDigest,
				status: "prepared",
				destination: "local",
				bundlePath,
				bundleHash,
				manifest,
				limitations: redactedLimitations,
				reviewDecision: null,
				preparation,
				createdAt,
				updatedAt: createdAt,
			};
			this.projectStore.insertDeliveryPreparation({
				receipt,
				commandId,
				projectId,
				milestoneId,
				actor,
				preparationJson: JSON.stringify(storedPackage),
				createdAt,
			});
		}

		this.writeBundleFiles(bundlePath, redactedFiles, manifest);
		const prepared = this.assemblePackage(receipt);
		const result: LocalDeliveryResult = {
			receipt,
			bundlePath,
			manifest: prepared.manifest,
			package: prepared,
		};
		this.projectStore.recordCommandResult({
			commandId,
			projectId,
			revision: project.aggregateRevision,
			eventIds: [],
			input: idempotencyInput,
			result,
			createdAt: new Date().toISOString(),
		});
		return structuredClone(result);
	}

	/**
	 * Records the owner's review decision on a prepared delivery as a
	 * separate acceptance record. Preparation is never rewritten; the
	 * bundle hash still matches the manifest afterwards (review-decision
	 * material is acceptance metadata, not preparation content). A rejected
	 * review maps the package status to failed (terminal owner refusal);
	 * an approved review leaves the prepared status intact.
	 */
	async recordDeliveryAcceptance(input: RecordDeliveryAcceptanceInput): Promise<DeliveryPackage> {
		const { commandId, actor } = requireEnvelope(input);
		if (typeof input.receipt !== "string" || !input.receipt.trim()) {
			throw new ValidationError("receipt is required and must be a non-empty string");
		}
		if (typeof input.reviewer !== "string" || !input.reviewer.trim()) {
			throw new ValidationError("reviewer is required and must be a non-empty string");
		}
		if (input.decision !== "approved" && input.decision !== "rejected") {
			throw new ValidationError("decision must be 'approved' or 'rejected'");
		}
		const receipt = input.receipt.trim();
		const reviewer = input.reviewer.trim();
		const notes =
			typeof input.notes === "string" && input.notes.trim() ? redactSecretsText(input.notes.trim()) : undefined;

		const idempotencyInput = { receipt, reviewer, decision: input.decision, notes, actor };
		const existingCommand = this.projectStore.getCommandResult<DeliveryPackage>(commandId);
		if (existingCommand) {
			if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
				return structuredClone(existingCommand.result);
			}
			throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
		}

		const row = this.projectStore.getDeliveryRow(receipt);
		if (!row) {
			throw new ValidationError(
				`No delivery preparation found for receipt '${receipt}': acceptance requires a prepared ` +
					`local export first. Export the review bundle, then record acceptance against its receipt.`,
			);
		}
		const stored = JSON.parse(row.preparationJson) as DeliveryPackage;
		const recordedAt = new Date().toISOString();
		const acceptance: DeliveryAcceptanceRecord = {
			receipt,
			commandId,
			actor,
			reviewer,
			decision: input.decision,
			...(notes !== undefined ? { notes } : {}),
			recordedAt,
		};
		this.projectStore.updateDeliveryAcceptance(receipt, JSON.stringify(acceptance), recordedAt);

		// Convenience copies inside the bundle directory; bundleHash is
		// unaffected (it covers preparation content files only).
		try {
			writeFileSync(
				join(stored.bundlePath, "review-decision.json"),
				`${JSON.stringify({ reviewer, decision: input.decision, ...(notes !== undefined ? { notes } : {}), recordedAt, actor }, null, 2)}\n`,
				"utf8",
			);
			const manifestPath = join(stored.bundlePath, "manifest.json");
			if (existsSync(manifestPath)) {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DeliveryManifest;
				manifest.acceptance = {
					reviewer,
					decision: input.decision,
					...(notes !== undefined ? { notes } : {}),
					recordedAt,
				};
				writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
			}
		} catch {
			// The durable acceptance row is authoritative; a missing bundle
			// directory never fails acceptance recording.
		}

		const result = this.assemblePackage(receipt);
		this.projectStore.recordCommandResult({
			commandId,
			projectId: stored.projectId,
			revision: this.projectStore.getProject(stored.projectId)?.aggregateRevision ?? 0,
			eventIds: [],
			input: idempotencyInput,
			result,
			createdAt: recordedAt,
		});
		return structuredClone(result);
	}

	/** Reads a prepared (and possibly accepted) delivery by receipt. Durable across reopen. */
	async getDelivery(receipt: string): Promise<DeliveryPackage | undefined> {
		if (typeof receipt !== "string" || !receipt.trim()) {
			throw new ValidationError("receipt is required and must be a non-empty string");
		}
		const row = this.projectStore.getDeliveryRow(receipt.trim());
		if (!row) return undefined;
		return this.assemblePackage(receipt.trim());
	}

	private assemblePackage(receipt: string): DeliveryPackage {
		const row = this.projectStore.getDeliveryRow(receipt);
		if (!row) throw new ValidationError(`No delivery preparation found for receipt '${receipt}'`);
		const stored = JSON.parse(row.preparationJson) as DeliveryPackage;
		if (!row.acceptanceJson) {
			return { ...stored, updatedAt: row.updatedAt };
		}
		const acceptance = JSON.parse(row.acceptanceJson) as DeliveryAcceptanceRecord;
		const reviewDecision: DeliveryReviewDecision = {
			reviewer: acceptance.reviewer,
			decision: acceptance.decision,
			...(acceptance.notes !== undefined ? { notes: acceptance.notes } : {}),
			recordedAt: acceptance.recordedAt,
			actor: acceptance.actor,
		};
		return {
			...stored,
			// Rejected acceptance is a terminal owner refusal: the package
			// maps to failed. needs-reconciliation stays reserved for
			// uncertain remote effects (11.2 outbox), never for reviews.
			status: acceptance.decision === "rejected" ? "failed" : stored.status,
			reviewDecision,
			manifest: {
				...stored.manifest,
				acceptance: {
					reviewer: acceptance.reviewer,
					decision: acceptance.decision,
					...(acceptance.notes !== undefined ? { notes: acceptance.notes } : {}),
					recordedAt: acceptance.recordedAt,
				},
			},
			updatedAt: row.updatedAt,
		};
	}

	private evidenceLogText(
		artifactStore: ArtifactStore,
		run: VerificationRun | undefined,
		stream: "stdout" | "stderr",
	): string {
		if (!run) return "(no bound evidence run)\n";
		const hash = stream === "stdout" ? run.stdoutArtifactHash : run.stderrArtifactHash;
		if (run.producerIdentity === "human-reviewer") {
			const [reviewer, decision] = run.request.args;
			return `human review by ${reviewer ?? "unknown"}: ${decision ?? "unknown"}\n`;
		}
		if (!hash) return "(no recorded output artifact for this stream)\n";
		try {
			return artifactStore.getText(hash);
		} catch {
			return `(referenced ${stream} artifact '${hash}' is unavailable)\n`;
		}
	}

	private refuseUnlessSatisfied(
		projectId: string,
		milestoneId: string,
		criteria: Array<{ id: string; version: number }>,
		runs: VerificationRun[],
		assessment: MilestoneAssessment,
	): void {
		if (assessment.overallStatus === "satisfied") return;
		const stale: Array<{ id: string; kind: DeliveryStaleKind; detail: string }> = [];
		const missing: string[] = [];
		const unsatisfied: Array<{ id: string; status: string; reason: string }> = [];
		for (const c of criteria) {
			const assessed = assessment.criteria[c.id];
			if (!assessed || assessed.status === "missing") {
				missing.push(c.id);
				continue;
			}
			if (assessed.status === "stale") {
				const run = assessed.evidenceRunId ? runs.find((r) => r.runId === assessed.evidenceRunId) : undefined;
				let kind: DeliveryStaleKind = "digest-drifted";
				let detail = assessed.reason;
				if (run) {
					if (run.request.acceptedPlanRevision !== assessment.acceptedPlanRevision) {
						kind = "revision-advanced";
						detail =
							`evidence bound to accepted plan revision ${run.request.acceptedPlanRevision} ` +
							`but the project is at revision ${assessment.acceptedPlanRevision}`;
					} else if (run.request.criterionVersion !== c.version) {
						kind = "criterion-changed";
						detail =
							`evidence bound to criterion version ${run.request.criterionVersion} ` +
							`but the criterion is at version ${c.version}`;
					} else {
						detail =
							`evidence bound to candidate digest '${run.request.candidateTreeDigest}' ` +
							`but the current candidate digest is '${assessment.candidateTreeDigest}'`;
					}
				}
				stale.push({ id: c.id, kind, detail });
				continue;
			}
			if (assessed.status !== "satisfied") {
				unsatisfied.push({ id: c.id, status: assessed.status, reason: assessed.reason });
			}
		}
		const verifyHint =
			`Re-verify the exact candidate through the 07 gate ` +
			`(project verify ${projectId} --milestone ${milestoneId}), record a human review for ` +
			`inspection criteria (project review ${projectId} --milestone ${milestoneId} --criterion <id> ` +
			`--reviewer <name>), then re-export.`;
		if (stale.length > 0) {
			const first = stale[0]!;
			const listed = stale.map((s) => `'${s.id}' (${s.detail})`).join("; ");
			throw new StaleEvidenceError(
				`Refusing delivery of milestone '${milestoneId}': stale evidence for ${listed}. ${verifyHint}`,
				first.kind,
			);
		}
		if (missing.length > 0) {
			throw new MissingEvidenceError(
				`Refusing delivery of milestone '${milestoneId}': no verification evidence for ` +
					`criterion '${missing.join("', '")}'. ${verifyHint}`,
			);
		}
		const first = unsatisfied[0]!;
		throw new UnsatisfiedEvidenceError(
			`Refusing delivery of milestone '${milestoneId}': criterion '${first.id}' is '${first.status}' ` +
				`(${first.reason}). Fix the candidate and re-verify, or change scope only through a reviewed ` +
				`revision via propose/accept; scope is never weakened to pass.`,
		);
	}

	private writeBundleFiles(
		bundlePath: string,
		files: Array<{ path: string; content: string }>,
		manifest: DeliveryManifest,
	): void {
		mkdirSync(bundlePath, { recursive: true });
		for (const file of files) {
			const full = join(bundlePath, file.path);
			mkdirSync(join(bundlePath, file.path.split("/").slice(0, -1).join("/")), { recursive: true });
			writeFileSync(full, file.content, "utf8");
		}
		const manifestPath = join(bundlePath, "manifest.json");
		if (!existsSync(manifestPath)) {
			writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		}
	}

	// ------------------------------------------------------------------
	// Plan 11 (slice 11.2): durable external delivery (GitHub PR outbox).
	//
	// A prepared local delivery can be requested as a GitHub pull request
	// behind explicit configuration (repository + base/head branches) and a
	// standing or one-off SCOPED durable approval for operation
	// `delivery.github-pr` bound to the exact receipt, target, and candidate
	// digest. The outbox entry is persisted BEFORE any remote work starts;
	// every uncertain effect (timeout, transport failure, server error)
	// lands in needs-reconciliation and is resolved by querying the remote
	// for the delivery marker — never by blind retry (attempts from
	// needs-reconciliation/paused are refused until reconcile runs).
	//
	// Remote outcomes are returned as durable entry states, not throws:
	// requested (PR opened or adopted), confirmed (independently observed),
	// queued/paused (rate-limit bounds with Retry-After), failed (terminal:
	// revoked permission, missing target, validation, or exhausted attempts
	// with no remote record). Local refusals (no approval, bad target,
	// stale digest, missing credential) throw before any state change.
	// ------------------------------------------------------------------

	/**
	 * Persists a remote-delivery request for a prepared local delivery.
	 * The outbox row lands BEFORE any remote work; the returned entry is
	 * queued with zero attempts. Refuses rejected (failed) preparations,
	 * stale candidate digests, and missing scoped authorization.
	 */
	async enqueueRemoteDelivery(input: EnqueueRemoteDeliveryInput): Promise<DeliveryOutboxEntry> {
		const { commandId, actor } = requireEnvelope(input);
		if (typeof input.receipt !== "string" || !input.receipt.trim()) {
			throw new ValidationError("receipt is required and must be a non-empty string");
		}
		const receipt = input.receipt.trim();
		const target = validateGitHubPrTarget({
			repository: input.repository,
			baseBranch: input.baseBranch,
			headBranch: input.headBranch,
		});
		if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim())) {
			throw new ValidationError("title must be a non-empty string if provided");
		}
		const candidateWorkspaceDir =
			typeof input.candidateWorkspaceDir === "string" && input.candidateWorkspaceDir.trim()
				? input.candidateWorkspaceDir.trim()
				: undefined;
		const explicitDigest =
			typeof input.candidateTreeDigest === "string" && input.candidateTreeDigest.trim()
				? input.candidateTreeDigest.trim()
				: undefined;

		const idempotencyInput = {
			receipt,
			repository: target.repository,
			baseBranch: target.baseBranch,
			headBranch: target.headBranch,
			candidateWorkspaceDir,
			candidateTreeDigest: explicitDigest,
			title: typeof input.title === "string" ? input.title.trim() : undefined,
			actor,
		};
		const existingCommand = this.projectStore.getCommandResult<DeliveryOutboxEntry>(commandId);
		if (existingCommand) {
			if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
				return structuredClone(existingCommand.result);
			}
			throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
		}

		const row = this.projectStore.getDeliveryRow(receipt);
		if (!row) {
			throw new ValidationError(
				`No delivery preparation found for receipt '${receipt}': remote delivery requires a prepared ` +
					`local export first. Export the review bundle, then request remote delivery against its receipt.`,
			);
		}
		const prepared = this.assemblePackage(receipt);
		if (prepared.status === "failed") {
			throw new ValidationError(
				`Refusing remote delivery for receipt '${receipt}': the owner review rejected this bundle ` +
					`(package status 'failed'). Rejected content is never shipped: rework the candidate, ` +
					`re-verify, and export a new preparation instead.`,
			);
		}

		// Current-candidate-digest enforcement: an explicit digest or a
		// workspace recomputation must agree with the prepared digest.
		let candidateDigest = explicitDigest;
		if (candidateWorkspaceDir !== undefined) {
			if (!existsSync(candidateWorkspaceDir)) {
				throw new ValidationError(`candidateWorkspaceDir '${candidateWorkspaceDir}' does not exist`);
			}
			const recomputed = computeWorkspaceTreeDigest(candidateWorkspaceDir);
			if (candidateDigest !== undefined && candidateDigest !== recomputed) {
				throw new StaleEvidenceError(
					`Refusing remote delivery for receipt '${receipt}': the explicit candidate digest ` +
						`'${candidateDigest}' does not match the recomputed workspace digest '${recomputed}'. ` +
						`The candidate changed after the digest was recorded: re-verify the current workspace, ` +
						`then re-export and re-request.`,
					"digest-drifted",
				);
			}
			candidateDigest = recomputed;
		}
		if (candidateDigest === undefined) {
			candidateDigest = prepared.candidateDigest;
		}
		if (candidateDigest !== prepared.candidateDigest) {
			throw new StaleEvidenceError(
				`Refusing remote delivery for receipt '${receipt}': the requested candidate digest ` +
					`'${candidateDigest}' does not match the prepared digest '${prepared.candidateDigest}'. ` +
					`The candidate moved after the review bundle was prepared: re-verify, re-export, ` +
					`then request remote delivery against the fresh receipt.`,
				"digest-drifted",
			);
		}

		// Scoped-authorization gate: a standing (no expiry) or one-off
		// (expiresAt) durable approval for delivery.github-pr bound to the
		// exact receipt, target, and candidate digest. Unauthorized → refused.
		const approvals = this.projectStore.getApprovals(prepared.projectId);
		const operationDigest = computeGitHubPrOperationDigest({
			projectId: prepared.projectId,
			receipt,
			repository: target.repository,
			baseBranch: target.baseBranch,
			headBranch: target.headBranch,
			candidateDigest,
		});
		const evaluation = evaluateProjectApproval(approvals, {
			operation: GITHUB_PR_DELIVERY_OPERATION,
			operationDigest,
			planRevision: prepared.acceptedRevision,
			actor,
		});
		if (!evaluation.approved) {
			throw new ScopeApprovalError(
				`Refusing remote delivery for receipt '${receipt}': ${evaluation.reason}. ` +
					`Record a bound durable approval for operation '${GITHUB_PR_DELIVERY_OPERATION}' with payload ` +
					`digest '${operationDigest}' at plan revision ${prepared.acceptedRevision} for actor '${actor}' ` +
					`(standing, or one-off with expiresAt), then re-request.`,
			);
		}

		const outboxId = randomUUID();
		const createdAt = new Date().toISOString();
		const entry: DeliveryOutboxEntry = {
			outboxId,
			commandId,
			actor,
			receipt,
			kind: "github-pr",
			repository: target.repository,
			baseBranch: target.baseBranch,
			headBranch: target.headBranch,
			candidateDigest,
			title:
				typeof input.title === "string"
					? input.title.trim()
					: buildGitHubPrTitle({
							projectId: prepared.projectId,
							milestoneId: prepared.milestoneId,
							receipt,
						}),
			status: "queued",
			attempts: 0,
			createdAt,
			updatedAt: createdAt,
		};
		this.projectStore.insertOutboxEntry({
			outboxId,
			commandId,
			projectId: prepared.projectId,
			receipt,
			actor,
			status: entry.status,
			entryJson: JSON.stringify(entry),
			createdAt,
		});
		const project = this.projectStore.getProject(prepared.projectId);
		this.projectStore.recordCommandResult({
			commandId,
			projectId: prepared.projectId,
			revision: project?.aggregateRevision ?? 0,
			eventIds: [],
			input: idempotencyInput,
			result: entry,
			createdAt,
		});
		return structuredClone(entry);
	}

	/**
	 * Attempts one remote send for a queued/sending outbox entry via the
	 * injected transport (mock HTTP in tests; the CLI adapter's fetch
	 * transport in production). The scoped approval is rechecked, the entry
	 * is marked sending with an incremented attempt BEFORE the transport
	 * call, and the outcome is persisted as the new durable state.
	 * Uncertain outcomes (timeout, transport failure, server error) land in
	 * needs-reconciliation; attempts from needs-reconciliation/paused are
	 * refused until reconcile resolves the uncertainty (never blind retry).
	 */
	async attemptRemoteDelivery(input: AttemptRemoteDeliveryInput): Promise<DeliveryOutboxEntry> {
		const { commandId, actor } = requireEnvelope(input);
		if (typeof input.outboxId !== "string" || !input.outboxId.trim()) {
			throw new ValidationError("outboxId is required and must be a non-empty string");
		}
		if (!input.transport || typeof input.transport !== "object") {
			throw new ValidationError("transport is required");
		}
		if (typeof input.transport.createPullRequest !== "function") {
			throw new ValidationError("transport.createPullRequest is required");
		}
		if (typeof input.transport.findPullRequestByMarker !== "function") {
			throw new ValidationError("transport.findPullRequestByMarker is required");
		}
		if (typeof input.authToken !== "string" || !input.authToken.trim()) {
			throw new ValidationError(
				`Missing credential for outbox entry '${input.outboxId}': resolve a token from the authorized ` +
					`credential adapter and pass it as authToken. Delivery pauses here with no remote effect ` +
					`and no attempt consumed — this is not completion.`,
			);
		}
		const outboxId = input.outboxId.trim();

		const idempotencyInput = { outboxId, actor };
		const existingCommand = this.projectStore.getCommandResult<DeliveryOutboxEntry>(commandId);
		if (existingCommand) {
			if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
				return structuredClone(existingCommand.result);
			}
			throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
		}

		const row = this.projectStore.getOutboxEntry(outboxId);
		if (!row) {
			throw new ValidationError(`No delivery outbox entry found for '${outboxId}'`);
		}
		const entry = JSON.parse(row.entryJson) as DeliveryOutboxEntry;
		if (entry.status === "requested" || entry.status === "confirmed") {
			return structuredClone(entry);
		}
		if (entry.status === "failed") {
			throw new ValidationError(
				`Outbox entry '${outboxId}' is terminal ('failed': ${entry.lastError ?? "no detail"}). ` +
					`Start a new request instead of retrying a terminal entry.`,
			);
		}
		if (entry.status === "needs-reconciliation" || entry.status === "paused") {
			throw new ValidationError(
				`Outbox entry '${outboxId}' is '${entry.status}' and must be reconciled before any further ` +
					`send: reconcile queries the remote for the delivery marker and either adopts the existing ` +
					`pull request or re-arms the entry. Blind retry is never allowed after an uncertain effect.`,
			);
		}

		const prepared = this.assemblePackage(entry.receipt);
		const approvals = this.projectStore.getApprovals(prepared.projectId);
		const evaluation = evaluateProjectApproval(approvals, {
			operation: GITHUB_PR_DELIVERY_OPERATION,
			operationDigest: computeGitHubPrOperationDigest({
				projectId: prepared.projectId,
				receipt: entry.receipt,
				repository: entry.repository,
				baseBranch: entry.baseBranch,
				headBranch: entry.headBranch,
				candidateDigest: entry.candidateDigest,
			}),
			planRevision: prepared.acceptedRevision,
			actor,
		});
		if (!evaluation.approved) {
			throw new ScopeApprovalError(
				`Refusing remote send for outbox entry '${outboxId}': ${evaluation.reason}. ` +
					`Re-authorize operation '${GITHUB_PR_DELIVERY_OPERATION}' for actor '${actor}', then retry.`,
			);
		}

		// Persist sending + incremented attempt BEFORE the transport call so
		// an interrupted send leaves an honest uncertain record.
		entry.status = "sending";
		entry.attempts += 1;
		entry.updatedAt = new Date().toISOString();
		this.projectStore.updateOutboxEntry(outboxId, JSON.stringify(entry), entry.status, entry.updatedAt);

		const body = buildGitHubPrBody({
			receipt: entry.receipt,
			projectId: prepared.projectId,
			milestoneId: prepared.milestoneId,
			acceptedRevision: prepared.acceptedRevision,
			candidateDigest: entry.candidateDigest,
			bundleHash: prepared.bundleHash,
			limitations: prepared.limitations,
			repository: entry.repository,
			baseBranch: entry.baseBranch,
			headBranch: entry.headBranch,
			outboxId: entry.outboxId,
		});
		let outcome: CreatePrTransportOutcome;
		try {
			outcome = await input.transport.createPullRequest({
				repository: entry.repository,
				baseBranch: entry.baseBranch,
				headBranch: entry.headBranch,
				title: entry.title,
				body,
				authToken: input.authToken,
			});
		} catch (error: unknown) {
			// No response is the canonical uncertain effect: the bytes may
			// have reached the remote, so reconcile by querying.
			outcome = {
				outcome: "timeout",
				message: error instanceof Error ? error.message : String(error),
			};
		}
		this.applyCreateOutcome(entry, outcome);

		this.projectStore.updateOutboxEntry(outboxId, JSON.stringify(entry), entry.status, entry.updatedAt);
		this.projectStore.recordCommandResult({
			commandId,
			projectId: prepared.projectId,
			revision: this.projectStore.getProject(prepared.projectId)?.aggregateRevision ?? 0,
			eventIds: [],
			input: idempotencyInput,
			result: entry,
			createdAt: entry.updatedAt,
		});
		return structuredClone(entry);
	}

	/**
	 * Resolves an outbox entry awaiting recovery (sending after an interrupt,
	 * needs-reconciliation, or paused) by querying the remote for the
	 * delivery marker. An existing pull request is adopted (confirmed);
	 * absence re-arms the entry (for paused, or while attempts remain), or
	 * fails it once the retry bound is exhausted with no remote record.
	 */
	async reconcileRemoteDelivery(input: ReconcileRemoteDeliveryInput): Promise<DeliveryOutboxEntry> {
		const { commandId, actor } = requireEnvelope(input);
		if (typeof input.outboxId !== "string" || !input.outboxId.trim()) {
			throw new ValidationError("outboxId is required and must be a non-empty string");
		}
		if (!input.transport || typeof input.transport !== "object") {
			throw new ValidationError("transport is required");
		}
		if (typeof input.transport.findPullRequestByMarker !== "function") {
			throw new ValidationError("transport.findPullRequestByMarker is required");
		}
		const outboxId = input.outboxId.trim();

		const idempotencyInput = { outboxId, actor };
		const existingCommand = this.projectStore.getCommandResult<DeliveryOutboxEntry>(commandId);
		if (existingCommand) {
			if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
				return structuredClone(existingCommand.result);
			}
			throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
		}

		const row = this.projectStore.getOutboxEntry(outboxId);
		if (!row) {
			throw new ValidationError(`No delivery outbox entry found for '${outboxId}'`);
		}
		const entry = JSON.parse(row.entryJson) as DeliveryOutboxEntry;
		if (entry.status === "failed") {
			throw new ValidationError(
				`Outbox entry '${outboxId}' is terminal ('failed': ${entry.lastError ?? "no detail"}). ` +
					`Reconciliation cannot revive a terminal entry.`,
			);
		}
		if (entry.status === "queued" || entry.status === "requested" || entry.status === "confirmed") {
			return structuredClone(entry);
		}

		let found: RemotePrIdentity | undefined;
		try {
			found = await input.transport.findPullRequestByMarker({
				repository: entry.repository,
				headBranch: entry.headBranch,
				marker: buildGitHubPrMarker(entry.receipt, entry.outboxId),
			});
		} catch (error: unknown) {
			// The query itself learned nothing: keep the uncertain state and
			// record why, without regressing attempts or status.
			entry.lastError = truncateActionable(
				`Reconciliation query failed with no new information: ${error instanceof Error ? error.message : String(error)}. ` +
					`Entry stays '${entry.status}'; retry reconciliation.`,
			);
			entry.updatedAt = new Date().toISOString();
			this.projectStore.updateOutboxEntry(outboxId, JSON.stringify(entry), entry.status, entry.updatedAt);
			return structuredClone(entry);
		}
		entry.updatedAt = new Date().toISOString();
		if (found) {
			entry.status = "confirmed";
			entry.remoteIdentity = found;
			entry.lastError = undefined;
			entry.nextRetryAt = undefined;
		} else if (entry.status === "paused" || entry.attempts < MAX_REMOTE_DELIVERY_ATTEMPTS) {
			// Paused means the remote definitively said "slow down": nothing
			// is uncertain, so verifying absence re-arms the entry (the
			// operator paces the next send). For uncertain states the retry
			// bound applies: absence with attempts left re-arms, exhaustion
			// fails (the remote provably has no record).
			const wasPaused = entry.status === "paused";
			entry.status = "queued";
			entry.nextRetryAt = undefined;
			entry.lastError = wasPaused
				? `Quota pause reconciled: no remote pull request carries this delivery marker, so the entry ` +
					`is re-armed for another send once quota returns.`
				: `Reconciliation found no remote pull request carrying this delivery marker after ` +
					`${entry.attempts} attempt(s): nothing was written, so the entry is re-armed for another send.`;
		} else {
			entry.status = "failed";
			entry.nextRetryAt = undefined;
			entry.lastError =
				`Reconciliation found no remote pull request carrying this delivery marker after ` +
				`${entry.attempts} attempt(s): the retry bound is exhausted and the remote provably has no ` +
				`record. Start a new request instead.`;
		}
		this.projectStore.updateOutboxEntry(outboxId, JSON.stringify(entry), entry.status, entry.updatedAt);
		const prepared = this.assemblePackage(entry.receipt);
		this.projectStore.recordCommandResult({
			commandId,
			projectId: prepared.projectId,
			revision: this.projectStore.getProject(prepared.projectId)?.aggregateRevision ?? 0,
			eventIds: [],
			input: idempotencyInput,
			result: entry,
			createdAt: entry.updatedAt,
		});
		return structuredClone(entry);
	}

	/** Reads a durable outbox entry by ID. Stable across service reopen. */
	async getRemoteDelivery(outboxId: string): Promise<DeliveryOutboxEntry | undefined> {
		if (typeof outboxId !== "string" || !outboxId.trim()) {
			throw new ValidationError("outboxId is required and must be a non-empty string");
		}
		const row = this.projectStore.getOutboxEntry(outboxId.trim());
		if (!row) return undefined;
		return JSON.parse(row.entryJson) as DeliveryOutboxEntry;
	}

	/** Lists durable outbox entries for a local preparation receipt, oldest first. */
	async listRemoteDeliveries(receipt: string): Promise<DeliveryOutboxEntry[]> {
		if (typeof receipt !== "string" || !receipt.trim()) {
			throw new ValidationError("receipt is required and must be a non-empty string");
		}
		return this.projectStore
			.listOutboxEntriesByReceipt(receipt.trim())
			.map((row) => JSON.parse(row.entryJson) as DeliveryOutboxEntry);
	}

	private applyCreateOutcome(entry: DeliveryOutboxEntry, outcome: CreatePrTransportOutcome): void {
		entry.updatedAt = new Date().toISOString();
		switch (outcome.outcome) {
			case "created":
			case "already-exists": {
				entry.status = "requested";
				entry.remoteIdentity = outcome.identity;
				entry.lastError = undefined;
				entry.nextRetryAt = undefined;
				return;
			}
			case "rate-limited": {
				const waitMs = clampRetryAfterMs(outcome.retryAfterMs);
				entry.nextRetryAt = new Date(Date.now() + waitMs).toISOString();
				if (entry.attempts >= MAX_REMOTE_DELIVERY_ATTEMPTS) {
					entry.status = "paused";
					entry.lastError = truncateActionable(
						`Quota pause after ${entry.attempts} attempt(s): the remote rate limit refused this send ` +
							`(retry after ${entry.nextRetryAt}; ${redactSecretsText(outcome.message)}). ` +
							`This is not completion: reconcile once quota returns, then send again.`,
					);
				} else {
					entry.status = "queued";
					entry.lastError = truncateActionable(
						`Rate-limited on attempt ${entry.attempts} (retry after ${entry.nextRetryAt}; ` +
							`${redactSecretsText(outcome.message)}). Re-armed automatically within the retry bound.`,
					);
				}
				return;
			}
			case "auth-error":
			case "not-found":
			case "validation-error": {
				entry.status = "failed";
				entry.nextRetryAt = undefined;
				entry.lastError = truncateActionable(
					outcome.outcome === "auth-error"
						? `Remote permission refused on attempt ${entry.attempts}: ${redactSecretsText(outcome.message)}. ` +
								`The credential is revoked, expired, or lacks scope: re-authorize, then start a new request.`
						: outcome.outcome === "not-found"
							? `Remote target missing on attempt ${entry.attempts}: ${redactSecretsText(outcome.message)}. ` +
								`Check the repository and branch names, then start a new request.`
							: `Remote validation refused on attempt ${entry.attempts}: ${redactSecretsText(outcome.message)}. ` +
								`Fix the request, then start a new one.`,
				);
				return;
			}
			case "server-error":
			case "timeout": {
				// Uncertain effect: the write may have happened, so the entry
				// must be reconciled by querying before any further send.
				entry.status = "needs-reconciliation";
				entry.nextRetryAt = undefined;
				entry.lastError = truncateActionable(
					outcome.outcome === "timeout"
						? `Attempt ${entry.attempts} ended without a remote response: ${redactSecretsText(outcome.message)}. ` +
								`The pull request may have been created: reconcile to adopt it instead of sending blindly.`
						: `Attempt ${entry.attempts} drew a remote server error: ${redactSecretsText(outcome.message)}. ` +
								`The pull request may have been created: reconcile to adopt it instead of sending blindly.`,
				);
				return;
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Plan 11 (slice 11.2) module-level remote-delivery contracts.
// ---------------------------------------------------------------------------

/** Operation bound by the durable scope approval rechecked before remote GitHub PR work. */
export const GITHUB_PR_DELIVERY_OPERATION = "delivery.github-pr";

/** Hard bound on transport attempts per outbox entry (persist-before-send + reconcile, never blind retry). */
export const MAX_REMOTE_DELIVERY_ATTEMPTS = 5;

/** Retry-After values from the remote are honored up to this cap. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** Advisory wait recorded when the remote gives no Retry-After. */
export const DEFAULT_RETRY_AFTER_MS = 30_000;

/** Remote delivery channel. 11.2 implements GitHub PR only. */
export type RemoteDeliveryKind = "github-pr";

/**
 * Outbox lifecycle: queued (persisted, unsent) → sending (attempt in
 * flight) → requested (PR opened or adopted) → confirmed (independently
 * observed via reconcile query). needs-reconciliation marks an uncertain
 * effect that must be resolved by querying; paused marks quota exhaustion
 * (actionable, not completion); failed is terminal.
 */
export type DeliveryOutboxStatus =
	| "queued"
	| "sending"
	| "requested"
	| "confirmed"
	| "failed"
	| "needs-reconciliation"
	| "paused";

export interface GitHubPrTarget {
	repository: string;
	baseBranch: string;
	headBranch: string;
}

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Validates explicit remote configuration: a well-formed owner/name
 * repository, explicit non-empty base/head branches, and a head branch
 * that differs from base (a PR never targets its own branch).
 */
export function validateGitHubPrTarget(input: {
	repository?: unknown;
	baseBranch?: unknown;
	headBranch?: unknown;
}): GitHubPrTarget {
	if (typeof input.repository !== "string" || !input.repository.trim()) {
		throw new ValidationError(
			"repository is required and must be explicit (owner/name): remote delivery never infers a target.",
		);
	}
	const repository = input.repository.trim();
	if (!REPOSITORY_PATTERN.test(repository)) {
		throw new ValidationError(
			`repository '${repository}' is malformed: expected explicit 'owner/name' (letters, digits, '.', '_' , '-' only).`,
		);
	}
	if (typeof input.baseBranch !== "string" || !input.baseBranch.trim()) {
		throw new ValidationError("baseBranch is required and must be an explicit non-empty branch name.");
	}
	if (typeof input.headBranch !== "string" || !input.headBranch.trim()) {
		throw new ValidationError("headBranch is required and must be an explicit non-empty branch name.");
	}
	const baseBranch = input.baseBranch.trim();
	const headBranch = input.headBranch.trim();
	if (headBranch === baseBranch) {
		throw new ValidationError(
			`headBranch '${headBranch}' must differ from baseBranch '${baseBranch}': a pull request never targets its own branch.`,
		);
	}
	return { repository, baseBranch, headBranch };
}

export interface RemotePrIdentity {
	prNumber: number;
	prUrl: string;
	headSha?: string;
}

export interface GitHubPrAuthorization {
	projectId: string;
	receipt: string;
	repository: string;
	baseBranch: string;
	headBranch: string;
	candidateDigest: string;
}

/**
 * Scope-approval payload digest for a GitHub PR send. Binds the exact
 * receipt, target, and candidate digest: a standing (no expiry) or one-off
 * (expiresAt) durable approval for operation `delivery.github-pr` with this
 * digest gates every remote send.
 */
export function computeGitHubPrOperationDigest(auth: GitHubPrAuthorization): string {
	return createHash("sha256")
		.update(
			`delivery-github-pr-v1:${canonicalJsonStringify({
				projectId: auth.projectId.trim(),
				receipt: auth.receipt.trim(),
				repository: auth.repository.trim(),
				baseBranch: auth.baseBranch.trim(),
				headBranch: auth.headBranch.trim(),
				candidateDigest: auth.candidateDigest.trim(),
			})}`,
		)
		.digest("hex");
}

/**
 * Idempotency marker embedded in the pull request body and used by
 * reconciliation to adopt an existing PR instead of opening a second one.
 */
export function buildGitHubPrMarker(receipt: string, outboxId: string): string {
	return `<!-- engineering-runtime-delivery receipt:${receipt.trim()} outbox:${outboxId.trim()} -->`;
}

/**
 * Builds the pull request title for a delivery. Evidence-linked (project,
 * milestone, receipt prefix), never bare text.
 */
export function buildGitHubPrTitle(input: { projectId: string; milestoneId: string; receipt: string }): string {
	return `Delivery ${input.milestoneId} for ${input.projectId} (receipt ${input.receipt.slice(0, 12)})`;
}

/**
 * Builds the pull request body from the durable preparation (never from
 * ambient context): receipt, revision, digests, limitations, and the
 * reconciliation marker. Takes no credential: tokens travel in the
 * Authorization header only and can never leak into PR content.
 */
export function buildGitHubPrBody(input: {
	receipt: string;
	projectId: string;
	milestoneId: string;
	acceptedRevision: number;
	candidateDigest: string;
	bundleHash: string;
	limitations: string[];
	repository: string;
	baseBranch: string;
	headBranch: string;
	outboxId: string;
}): string {
	const limitations =
		input.limitations.length > 0 ? input.limitations.map((l) => `- ${l}`).join("\n") : "No limitations recorded.";
	const lines = [
		"## Engineering Runtime delivery",
		"",
		`Project: \`${input.projectId}\` — milestone \`${input.milestoneId}\` (accepted revision ${input.acceptedRevision}).`,
		`Target: \`${input.repository}\` (${input.headBranch} into ${input.baseBranch}).`,
		`Candidate digest: \`${input.candidateDigest}\``,
		`Bundle hash: \`${input.bundleHash}\``,
		`Local receipt: \`${input.receipt}\``,
		"",
		"### Limitations",
		limitations,
		"",
		"Evidence: the local review bundle + manifest recorded under the receipt above. " +
			"Verify the receipt, revision, and digests against the local ledger before human review. " +
			"This pull request was opened by automation for review and is never completed automatically.",
		"",
		buildGitHubPrMarker(input.receipt, input.outboxId),
		"",
	];
	return lines.join("\n");
}

export type CreatePrTransportOutcome =
	| { outcome: "created"; identity: RemotePrIdentity }
	| { outcome: "already-exists"; identity: RemotePrIdentity }
	| { outcome: "rate-limited"; retryAfterMs?: number; message: string }
	| { outcome: "auth-error"; message: string }
	| { outcome: "not-found"; message: string }
	| { outcome: "validation-error"; message: string }
	| { outcome: "server-error"; message: string }
	| { outcome: "timeout"; message: string };

export interface CreatePrTransportInput {
	repository: string;
	baseBranch: string;
	headBranch: string;
	title: string;
	body: string;
	/** Resolved at send time from the authorized credential adapter; in-memory only, never persisted. */
	authToken: string;
}

export interface FindPrTransportInput {
	repository: string;
	headBranch: string;
	marker: string;
}

/**
 * Remote transport for GitHub pull requests. Implemented by the CLI
 * adapter over HTTP (mock HTTP in tests); the runtime owns the outbox
 * state machine and never performs I/O itself.
 */
export interface GitHubPrTransport {
	createPullRequest(input: CreatePrTransportInput): Promise<CreatePrTransportOutcome>;
	findPullRequestByMarker(input: FindPrTransportInput): Promise<RemotePrIdentity | undefined>;
}

export interface DeliveryOutboxEntry {
	outboxId: string;
	commandId: string;
	actor: string;
	receipt: string;
	kind: RemoteDeliveryKind;
	repository: string;
	baseBranch: string;
	headBranch: string;
	candidateDigest: string;
	title: string;
	status: DeliveryOutboxStatus;
	attempts: number;
	nextRetryAt?: string;
	lastError?: string;
	remoteIdentity?: RemotePrIdentity;
	createdAt: string;
	updatedAt: string;
}

export interface EnqueueRemoteDeliveryInput {
	commandId: string;
	actor: string;
	receipt: string;
	repository: string;
	baseBranch: string;
	headBranch: string;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	title?: string;
}

export interface AttemptRemoteDeliveryInput {
	commandId: string;
	actor: string;
	outboxId: string;
	authToken: string;
	transport: GitHubPrTransport;
}

export interface ReconcileRemoteDeliveryInput {
	commandId: string;
	actor: string;
	outboxId: string;
	transport: GitHubPrTransport;
}

function clampRetryAfterMs(retryAfterMs: number | undefined): number {
	if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
		return DEFAULT_RETRY_AFTER_MS;
	}
	return Math.min(Math.floor(retryAfterMs), MAX_RETRY_AFTER_MS);
}

const MAX_ACTIONABLE_ERROR_CHARS = 2000;

function truncateActionable(message: string): string {
	const redacted = redactSecretsText(message);
	if (redacted.length <= MAX_ACTIONABLE_ERROR_CHARS) return redacted;
	return `${redacted.slice(0, MAX_ACTIONABLE_ERROR_CHARS)}…[truncated]`;
}
