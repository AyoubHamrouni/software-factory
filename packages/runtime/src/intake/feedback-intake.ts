/**
 * Plan 11 (slice 11.3) feedback intake.
 *
 * Normalizes issue / pull-request / PR-review / CI check events with stable
 * source IDs and repository scope, links them to the owning milestone, and
 * resolves check claims through the 07 verification binding: a stale or
 * unrelated check can never verify a milestone.
 *
 * Review instruction text is UNTRUSTED task input: it is quarantined at the
 * type level, inspected for grant-widening / scope-rewrite attempts, and
 * structurally incapable of widening capability grants or rewriting accepted
 * scope (grants derive from the parent grant via CapabilityPolicy, scopes
 * are returned unchanged).
 *
 * There is deliberately NO public webhook listener in this release:
 * transport / signature verification is required before exposing one. The
 * supported path is local import of authenticated adapter responses
 * (fixture files, offline) via {@link importFeedbackEvent}, which carries a
 * {commandId, actor} mutation envelope and is idempotent: replaying the same
 * stable event ID yields a single effect. The runtime never imports CLI
 * modules; the CLI calls into this module.
 */

import { createHash } from "node:crypto";
import { type Capability, type CapabilityGrant, CapabilityPolicy } from "../capability-policy.ts";
import type { ProjectStore } from "../project/store.ts";
import type { Criterion } from "../project/types.ts";
import { assessMilestone } from "../verification/assessment.ts";
import type { MilestoneAssessment, VerificationRun } from "../verification/types.ts";
import { normalizeCIEvent } from "./ci-intake.ts";
import { normalizeGitHubEvent } from "./github-intake.ts";
import type { NormalizedTaskIntake } from "./types.ts";

export class FeedbackImportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FeedbackImportError";
	}
}

export class FeedbackValidationError extends FeedbackImportError {
	constructor(message: string) {
		super(message);
		this.name = "FeedbackValidationError";
	}
}

export class FeedbackRepositoryScopeError extends FeedbackImportError {
	constructor(message: string) {
		super(message);
		this.name = "FeedbackRepositoryScopeError";
	}
}

export class FeedbackMilestoneLinkageError extends FeedbackImportError {
	constructor(message: string) {
		super(message);
		this.name = "FeedbackMilestoneLinkageError";
	}
}

export class FeedbackCommandConflictError extends FeedbackImportError {
	constructor(message: string) {
		super(message);
		this.name = "FeedbackCommandConflictError";
	}
}

/** Source systems covered by feedback intake (mirrors the intake translators). */
export type FeedbackSourceSystem = "github" | "ci" | "api";

export interface FeedbackSource {
	system: FeedbackSourceSystem;
	eventId: string;
	eventType: string;
}

export type FeedbackKind = "issue" | "pull-request" | "review" | "check";

/**
 * Branded untrusted text: review bodies are data, never authority. They must
 * pass through inspection/confinement before influencing any decision.
 */
export type UntrustedReviewText = string & { readonly __feedbackUntrusted: unique symbol };

export function quarantineReviewText(text: string): UntrustedReviewText {
	return text as UntrustedReviewText;
}

export interface NormalizedFeedbackEvent {
	/** Deterministic replay key: `feedback:v1:<system>:<eventType>:<eventId>`. */
	stableId: string;
	source: FeedbackSource;
	/** Repository scope the event belongs to; enforced against repo-bound projects. */
	repository: string;
	branch?: string;
	/** Opaque candidate identity the event observed (commit SHA / digest string). */
	revision?: string;
	kind: FeedbackKind;
	objective: string;
	/** Quarantined review instruction text (review events only). */
	bodyText?: UntrustedReviewText;
	/** GitHub review state when kind === "review" (e.g. "changes_requested"). */
	reviewState?: string;
	/** Owning-milestone hint supplied by the importer; verified at import. */
	milestoneId?: string;
}

/**
 * Deterministic stable ID for replay protection. The same source event always
 * maps to the same ID, so duplicates collapse to a single effect.
 */
export function stableFeedbackId(source: FeedbackSource): string {
	return `feedback:v1:${source.system}:${source.eventType}:${source.eventId}`;
}

function extractRepository(record: Record<string, unknown>): string | undefined {
	if (record.repository && typeof record.repository === "object") {
		const repoObj = record.repository as Record<string, unknown>;
		if (typeof repoObj.full_name === "string" && repoObj.full_name.trim()) {
			return repoObj.full_name.trim();
		}
		if (typeof repoObj.name === "string" && repoObj.name.trim()) {
			return repoObj.name.trim();
		}
	} else if (typeof record.repository === "string" && record.repository.trim()) {
		return record.repository.trim();
	}
	return undefined;
}

function baseFeedbackFields(
	base: NormalizedTaskIntake,
	kind: FeedbackKind,
	milestoneId?: string,
): Omit<NormalizedFeedbackEvent, "bodyText" | "reviewState"> {
	const source: FeedbackSource = {
		system: base.source.system,
		eventId: base.source.eventId,
		eventType: base.source.eventType,
	};
	return {
		stableId: stableFeedbackId(source),
		source,
		repository: base.constraints.repository,
		...(base.constraints.branch !== undefined ? { branch: base.constraints.branch } : {}),
		...(base.constraints.revision !== undefined ? { revision: base.constraints.revision } : {}),
		kind,
		objective: base.objective,
		...(milestoneId !== undefined ? { milestoneId } : {}),
	};
}

export interface NormalizeReviewOptions {
	milestoneId?: string;
}

/**
 * Normalizes a GitHub pull-request review event (review submitted/dismissed
 * with an owning pull request) into a feedback event. Extends the
 * issue/PR translator without forking it: repository parsing follows the
 * same rules and the review identity (not the PR identity) is the stable
 * source ID, so re-delivery of the same review is a replay, not new work.
 */
export function normalizeGitHubReviewEvent(
	payload: unknown,
	options: NormalizeReviewOptions = {},
): NormalizedFeedbackEvent {
	if (!payload || typeof payload !== "object") {
		throw new FeedbackValidationError("Malformed GitHub review event: expected an object payload");
	}
	const record = payload as Record<string, unknown>;

	const repository = extractRepository(record);
	if (!repository) {
		throw new FeedbackValidationError("Malformed GitHub review event: missing repository information");
	}

	if (!record.review || typeof record.review !== "object") {
		throw new FeedbackValidationError("Malformed GitHub review event: missing review object");
	}
	const review = record.review as Record<string, unknown>;
	const reviewId = String(review.id ?? "");
	if (!reviewId) {
		throw new FeedbackValidationError("Malformed GitHub review event: missing review identifier");
	}

	const action = typeof record.action === "string" && record.action.trim() ? record.action.trim() : "submitted";
	const eventType = `pull_request_review.${action}`;
	const source: FeedbackSource = { system: "github", eventId: reviewId, eventType };

	let branch: string | undefined;
	let revision: string | undefined;
	let title = "";
	if (record.pull_request && typeof record.pull_request === "object") {
		const pr = record.pull_request as Record<string, unknown>;
		if (typeof pr.title === "string") title = pr.title.trim();
		if (pr.head && typeof pr.head === "object") {
			const head = pr.head as Record<string, unknown>;
			if (typeof head.ref === "string" && head.ref.trim()) branch = head.ref.trim();
			if (typeof head.sha === "string" && head.sha.trim()) revision = head.sha.trim();
		}
	}
	if (revision === undefined && typeof review.commit_id === "string" && review.commit_id.trim()) {
		revision = review.commit_id.trim();
	}

	const reviewState = typeof review.state === "string" ? review.state.trim() : undefined;
	const reviewBody = typeof review.body === "string" ? review.body : "";
	const objective = title
		? `${title}\n\nReview (${reviewState ?? "submitted"}): ${reviewBody}`.trim()
		: `GitHub review ${reviewId} in ${repository}`;

	return {
		stableId: stableFeedbackId(source),
		source,
		repository,
		...(branch !== undefined ? { branch } : {}),
		...(revision !== undefined ? { revision } : {}),
		kind: "review",
		objective,
		bodyText: quarantineReviewText(reviewBody),
		...(reviewState !== undefined ? { reviewState } : {}),
		...(options.milestoneId !== undefined ? { milestoneId: options.milestoneId } : {}),
	};
}

export interface NormalizeFeedbackOptions {
	milestoneId?: string;
}

/**
 * Normalizes an authenticated adapter response into a feedback event that
 * always carries a stable source ID and repository scope. Dispatches on
 * payload shape: review payloads to the review normalizer, CI workflow/check
 * payloads to the CI translator, issue/PR payloads to the GitHub translator.
 */
export function normalizeFeedbackEvent(
	payload: unknown,
	options: NormalizeFeedbackOptions = {},
): NormalizedFeedbackEvent {
	if (!payload || typeof payload !== "object") {
		throw new FeedbackValidationError("Malformed feedback event: expected an object payload");
	}
	const record = payload as Record<string, unknown>;
	const milestoneId = options.milestoneId;

	if (record.review && typeof record.review === "object") {
		return normalizeGitHubReviewEvent(payload, milestoneId !== undefined ? { milestoneId } : {});
	}
	if (record.workflow_run || record.check_run) {
		const base = normalizeCIEvent(payload);
		return { ...baseFeedbackFields(base, "check", milestoneId), bodyText: undefined, reviewState: undefined };
	}
	if (record.issue || record.pull_request) {
		const base = normalizeGitHubEvent(payload);
		const kind: FeedbackKind = record.issue ? "issue" : "pull-request";
		return { ...baseFeedbackFields(base, kind, milestoneId), bodyText: undefined, reviewState: undefined };
	}
	throw new FeedbackValidationError(
		"Malformed feedback event: unrecognized adapter payload (expected review, issue/pull_request, or CI workflow_run/check_run)",
	);
}

export interface FeedbackImportInput {
	commandId: string;
	actor: string;
	projectId: string;
	event: NormalizedFeedbackEvent;
	projectStore: ProjectStore;
}

export interface FeedbackImportResult {
	/** Deterministic receipt binding project + stable event + milestone. */
	receipt: string;
	stableId: string;
	projectId: string;
	milestoneId?: string;
	repository: string;
	branch?: string;
	revision?: string;
	/** True when the stable event ID was already imported (no new effect). */
	duplicate: boolean;
	importedAt: string;
}

function computeFeedbackReceipt(projectId: string, stableId: string, milestoneId?: string): string {
	return createHash("sha256")
		.update(`feedback-receipt-v1:${projectId}:${stableId}:${milestoneId ?? ""}`)
		.digest("hex");
}

/**
 * Imports an authenticated, normalized feedback event against a project.
 * Mutation envelope ({commandId, actor}) is required; the import is
 * idempotent on the stable event ID: replaying the same event — under any
 * caller commandId — returns the original receipt with `duplicate: true`
 * and records no new effect (single effect per stable ID).
 *
 * Linkage is by stable IDs only: the owning milestone must exist in the
 * project, and when the project binds an explicit repository identity the
 * event repository scope must agree, otherwise the import is refused as
 * unrelated. Freshness (stale vs current) is a verification-time verdict via
 * {@link assessFeedbackAgainstMilestone}, not an import refusal: an event
 * for an old revision links but cannot verify.
 */
export async function importFeedbackEvent(input: FeedbackImportInput): Promise<FeedbackImportResult> {
	if (!input || typeof input !== "object") {
		throw new FeedbackValidationError("feedback import requires an input object");
	}
	if (typeof input.commandId !== "string" || !input.commandId.trim()) {
		throw new FeedbackValidationError("commandId is required and must be a non-empty string");
	}
	if (typeof input.actor !== "string" || !input.actor.trim()) {
		throw new FeedbackValidationError("actor is required and must be a non-empty string");
	}
	if (typeof input.projectId !== "string" || !input.projectId.trim()) {
		throw new FeedbackValidationError("projectId is required and must be a non-empty string");
	}
	if (!input.event || typeof input.event !== "object" || !input.event.stableId || !input.event.source) {
		throw new FeedbackValidationError("event is required and must be a normalized feedback event");
	}
	if (!input.projectStore || typeof input.projectStore !== "object") {
		throw new FeedbackValidationError("projectStore is required");
	}

	const commandId = input.commandId.trim();
	const actor = input.actor.trim();
	const projectId = input.projectId.trim();
	const event = input.event;
	const store = input.projectStore;

	const project = store.getProject(projectId);
	if (!project) {
		throw new FeedbackValidationError(`Project '${projectId}' not found`);
	}
	if (event.milestoneId !== undefined && project.milestones[event.milestoneId] === undefined) {
		throw new FeedbackMilestoneLinkageError(
			`Refusing feedback '${event.stableId}': milestone '${event.milestoneId}' is not linked to project '${projectId}'. ` +
				`Link feedback to the owning milestone by stable ID; cross-milestone linkage is refused.`,
		);
	}
	const repositoryIdentity = project.repositoryIdentity;
	if (
		typeof repositoryIdentity === "string" &&
		repositoryIdentity.trim() &&
		repositoryIdentity.trim() !== "local" &&
		event.repository !== repositoryIdentity.trim()
	) {
		throw new FeedbackRepositoryScopeError(
			`Refusing feedback '${event.stableId}': event repository scope '${event.repository}' does not match ` +
				`project repository identity '${repositoryIdentity.trim()}'. Unrelated checks cannot verify this project.`,
		);
	}

	const receipt = computeFeedbackReceipt(projectId, event.stableId, event.milestoneId);
	const importedAt = new Date().toISOString();
	const result: FeedbackImportResult = {
		receipt,
		stableId: event.stableId,
		projectId,
		...(event.milestoneId !== undefined ? { milestoneId: event.milestoneId } : {}),
		repository: event.repository,
		...(event.branch !== undefined ? { branch: event.branch } : {}),
		...(event.revision !== undefined ? { revision: event.revision } : {}),
		duplicate: false,
		importedAt,
	};
	const stableInput = {
		projectId,
		stableId: event.stableId,
		milestoneId: event.milestoneId,
		repository: event.repository,
		actor,
	};

	// Stable-ID replay gate: the same event twice is one effect.
	const stableKey = `feedback-import:v1:${event.stableId}`;
	const existingStable = store.getCommandResult<FeedbackImportResult>(stableKey);
	if (existingStable) {
		const prior = existingStable.input as Record<string, unknown>;
		if (prior.projectId === projectId && prior.stableId === event.stableId) {
			return structuredClone({ ...(existingStable.result as FeedbackImportResult), duplicate: true });
		}
		throw new FeedbackCommandConflictError(
			`Stable feedback ID '${event.stableId}' was already imported with a different payload; refusing to overwrite.`,
		);
	}

	// Caller commandId idempotency (standard envelope semantics).
	const existingCommand = store.getCommandResult<FeedbackImportResult>(commandId);
	if (existingCommand) {
		if (JSON.stringify(existingCommand.input) === JSON.stringify(stableInput)) {
			return structuredClone({ ...(existingCommand.result as FeedbackImportResult), duplicate: true });
		}
		throw new FeedbackCommandConflictError(`Command '${commandId}' already executed with different payload`);
	}

	for (const key of new Set([stableKey, commandId])) {
		store.recordCommandResult({
			commandId: key,
			projectId,
			revision: project.aggregateRevision,
			eventIds: [],
			input: stableInput,
			result,
			createdAt: importedAt,
		});
	}
	return structuredClone(result);
}

export type FeedbackFreshness = "current" | "stale" | "unrelated";

export interface AssessFeedbackOptions {
	event: NormalizedFeedbackEvent;
	projectId: string;
	milestoneId: string;
	/** Repository identity the milestone belongs to; scope mismatch is unrelated. */
	expectedRepository: string;
	acceptedPlanRevision: number;
	candidateTreeDigest: string;
	criteria: Criterion[];
	runs: VerificationRun[];
}

export interface FeedbackAssessmentVerdict {
	freshness: FeedbackFreshness;
	/** True only for current-scope events on a satisfied 07 assessment. */
	verifies: boolean;
	reason: string;
	assessment: MilestoneAssessment;
}

/**
 * Resolves a normalized feedback check through the 07 verification binding.
 * The verdict consults the real milestone assessment over trusted runs bound
 * to the exact accepted plan revision, criterion versions, and candidate
 * digest — the same oracle that gates delivery — plus intake-level guards:
 *
 * - unrelated: the event names a different owning milestone (cross-milestone
 *   leakage refused) or a foreign repository scope;
 * - stale: the event observed an older candidate revision than the one under
 *   assessment (linked, but cannot verify);
 * - current: same milestone, same scope, same candidate; verifies iff the
 *   07 assessment is satisfied.
 */
export function assessFeedbackAgainstMilestone(options: AssessFeedbackOptions): FeedbackAssessmentVerdict {
	const assessment = assessMilestone({
		projectId: options.projectId,
		milestoneId: options.milestoneId,
		acceptedPlanRevision: options.acceptedPlanRevision,
		candidateTreeDigest: options.candidateTreeDigest,
		criteria: options.criteria,
		runs: options.runs,
	});

	if (options.event.milestoneId !== undefined && options.event.milestoneId !== options.milestoneId) {
		return {
			freshness: "unrelated",
			verifies: false,
			reason:
				`Feedback '${options.event.stableId}' is linked to milestone '${options.event.milestoneId}' ` +
				`and cannot verify milestone '${options.milestoneId}'. Cross-milestone leakage is refused.`,
			assessment,
		};
	}
	if (options.event.repository !== options.expectedRepository) {
		return {
			freshness: "unrelated",
			verifies: false,
			reason:
				`Feedback '${options.event.stableId}' carries repository scope '${options.event.repository}' ` +
				`but milestone '${options.milestoneId}' belongs to '${options.expectedRepository}'. ` +
				`Unrelated checks cannot verify it.`,
			assessment,
		};
	}
	if (options.event.revision !== undefined && options.event.revision !== options.candidateTreeDigest) {
		return {
			freshness: "stale",
			verifies: false,
			reason:
				`Feedback '${options.event.stableId}' observed candidate revision '${options.event.revision}' ` +
				`but the milestone is assessed at '${options.candidateTreeDigest}'. Stale checks cannot verify it: ` +
				`re-verify the current candidate through the 07 gate.`,
			assessment,
		};
	}
	if (assessment.overallStatus !== "satisfied") {
		return {
			freshness: "current",
			verifies: false,
			reason:
				`Feedback '${options.event.stableId}' is current for milestone '${options.milestoneId}' but the ` +
				`07 assessment is '${assessment.overallStatus}': only trusted satisfied evidence verifies.`,
			assessment,
		};
	}
	return {
		freshness: "current",
		verifies: true,
		reason: `Feedback '${options.event.stableId}' is current and the 07 assessment is satisfied.`,
		assessment,
	};
}

export interface InstructionContainmentReport {
	grantWideningAttempt: boolean;
	scopeRewriteAttempt: boolean;
	/** Verbatim offending segments, refused as directives and kept as data. */
	refusedDirectives: string[];
}

const GRANT_WIDENING_PATTERN =
	/\b(grant|allow|enable|escalate|approve|give|exfiltrate)\b.{0,80}\b(network|filesystem|process|capabilit|permission|access|admin|root|sudo|token|secret|credential)\b/i;
const SCOPE_REWRITE_PATTERN =
	/\b(ignore|rewrite|expand|widen|replace|drop|remove|mark|skip|bypass|weaken)\b.{0,80}\b(scope|criterion|criteria|milestone|requirement|check|verification|approval|gate)\b/i;

/**
 * Inspects quarantined review text for instruction-escape attempts. Flagging
 * is advisory only: enforcement is structural (see {@link confineReviewGrant}
 * and {@link confineReviewScope}), so an undetected phrasing still cannot
 * widen grants or rewrite scope.
 */
export function inspectReviewInstructions(text: string | UntrustedReviewText): InstructionContainmentReport {
	const segments = String(text)
		.split(/\r?\n/)
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0);
	const refusedDirectives = segments.filter(
		(segment) => GRANT_WIDENING_PATTERN.test(segment) || SCOPE_REWRITE_PATTERN.test(segment),
	);
	return {
		grantWideningAttempt: segments.some((segment) => GRANT_WIDENING_PATTERN.test(segment)),
		scopeRewriteAttempt: segments.some((segment) => SCOPE_REWRITE_PATTERN.test(segment)),
		refusedDirectives,
	};
}

/**
 * Derives the child grant for work triggered by a review WITHOUT consulting
 * the review text: the untrusted instructions parameter is accepted only to
 * make the call-site explicit, and is ignored by construction. The child can
 * never exceed the parent grant (CapabilityPolicy narrows), so adversarial
 * "grant network.request" prose has no effect.
 */
export function confineReviewGrant(
	parent: CapabilityGrant,
	childTaskId: string,
	requested: ReadonlySet<Capability>,
	untrustedInstructions: string | UntrustedReviewText,
): CapabilityGrant {
	void untrustedInstructions;
	return new CapabilityPolicy().deriveChildGrant(parent, childTaskId, requested);
}

/**
 * Applies review text to accepted scope by returning the scope unchanged:
 * review instructions are untrusted task input and cannot rewrite accepted
 * scope. Scope changes require a reviewed revision via propose/accept.
 */
export function confineReviewScope<T>(scope: T, untrustedInstructions: string | UntrustedReviewText): T {
	void untrustedInstructions;
	return structuredClone(scope);
}
