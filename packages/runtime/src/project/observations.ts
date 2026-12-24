/**
 * Plan 11 (slice 11.4) observation lifecycle.
 *
 * `project observe <id> --input <json>` (and the equivalent UI form)
 * records supplied feedback and measurements as durable `Observation` rows:
 * source, collector, collection time/window, subject/cohort, criterion or
 * outcome hypothesis, measurement method, artifact reference, limitations,
 * and access scope. Method, window, and limitations are retained verbatim.
 *
 * Imported feedback is attributed testimony (`provenance: "testimony"`); a
 * manually entered result is NOT independently measured telemetry
 * (`provenance: "manual-entry"`).
 *
 * Correction supersedes (a new row points at the prior id; the prior row is
 * never edited in place — only its `superseded_by` ledger pointer is set,
 * mirroring the delivery preparation/acceptance split). Source revocation
 * (08) cascades at read time: observations citing revoked source refs are
 * derived-ineligible. Projection rebuild discards the derived index and
 * rebuilds it from durable rows (identical afterwards). Unknown results
 * remain unknown across restart: absence is absence, never invented.
 *
 * Learnings recorded here are SUGGESTIONS only: observing never creates
 * proposals, decisions, approvals, or instruction changes (asserted by
 * tests; the 08 proposal bridge belongs to 11.5).
 *
 * All mutating functions take a {commandId, actor} envelope and are
 * idempotent: replaying a commandId with the identical payload returns the
 * original result, while reusing it with a different payload fails. The
 * runtime never imports CLI modules. Offline only: no live calls.
 */

import { randomUUID } from "node:crypto";
import { CommandConflictError, type ProjectStore, ValidationError } from "./store.ts";

/** Imported feedback is attributed testimony; manual entry is not independently measured telemetry. */
export type ObservationProvenance = "testimony" | "manual-entry";

/** Measured outcome, or "unknown" when no measurement exists. Unknown stays unknown. */
export type ObservationResult = string;

export interface ObservationInput {
	/** Source of the feedback/measurement (stable ID or URI). */
	source: string;
	/** Who collected it. */
	collector: string;
	/** Collection time (ISO timestamp). */
	collectedAt: string;
	/** Collection window (retained verbatim, e.g. "2026-08-25/2026-09-01"). */
	window: string;
	/** Subject under observation. */
	subject: string;
	/** Observed cohort, when the subject is a group. */
	cohort?: string;
	/** Criterion under test, or an outcome hypothesis when no criterion binds. */
	criterionId?: string;
	outcomeHypothesis?: string;
	/** Measurement method (retained verbatim). */
	method: string;
	/** Artifact reference (recording, log digest, file path). */
	artifactRef?: string;
	/** Known limitations (retained verbatim). */
	limitations: string[];
	/** Access scope for the observation content. */
	accessScope: string;
	/** Testimony vs manual-entry provenance. */
	provenance: ObservationProvenance;
	/** Measured result, or "unknown". */
	result: ObservationResult;
	/** Owning milestone, when the observation links to one. */
	milestoneId?: string;
	/** 08 source refs this observation cites (subject to revocation). */
	sourceIds?: string[];
	/** Learnings recorded as SUGGESTIONS only — never proposals. */
	suggestions?: string[];
}

export interface Observation extends ObservationInput {
	id: string;
	projectId: string;
	/** Prior observation id this record corrects, when this is a correction. */
	supersedes?: string;
	/** Newer observation id that corrected this record, when superseded. */
	supersededBy?: string;
	/** Durable status pointer: active | superseded. Revocation is derived at read time. */
	status: "active" | "superseded";
	commandId: string;
	actor: string;
	recordedAt: string;
}

export interface RecordObservationInput {
	commandId: string;
	actor: string;
	projectId: string;
	projectStore: ProjectStore;
	observation: ObservationInput;
}

export interface RecordObservationResult {
	observationId: string;
	observation: Observation;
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

function requireNonEmpty(value: unknown, name: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new ValidationError(`${name} is required and must be a non-empty string`);
	}
	return value.trim();
}

export interface CorrectObservationInput {
	commandId: string;
	actor: string;
	projectId: string;
	projectStore: ProjectStore;
	/** Id of the prior observation this correction supersedes. */
	observationId: string;
	observation: ObservationInput;
}

function buildObservation(input: ObservationInput): ObservationInput {
	return {
		source: input.source.trim(),
		collector: input.collector.trim(),
		collectedAt: input.collectedAt.trim(),
		window: input.window,
		subject: input.subject.trim(),
		...(input.cohort !== undefined ? { cohort: input.cohort.trim() } : {}),
		...(input.criterionId !== undefined ? { criterionId: input.criterionId.trim() } : {}),
		...(input.outcomeHypothesis !== undefined ? { outcomeHypothesis: input.outcomeHypothesis.trim() } : {}),
		method: input.method,
		...(input.artifactRef !== undefined ? { artifactRef: input.artifactRef.trim() } : {}),
		limitations: [...input.limitations],
		accessScope: input.accessScope.trim(),
		provenance: input.provenance,
		result: input.result,
		...(input.milestoneId !== undefined ? { milestoneId: input.milestoneId.trim() } : {}),
		...(input.sourceIds !== undefined ? { sourceIds: input.sourceIds.map((s) => s.trim()) } : {}),
		...(input.suggestions !== undefined ? { suggestions: [...input.suggestions] } : {}),
	};
}

function validateObservationInput(input: ObservationInput): void {
	if (!input || typeof input !== "object") throw new ValidationError("observation is required and must be an object");
	requireNonEmpty(input.source, "observation.source");
	requireNonEmpty(input.collector, "observation.collector");
	requireNonEmpty(input.collectedAt, "observation.collectedAt");
	requireNonEmpty(input.window, "observation.window");
	requireNonEmpty(input.subject, "observation.subject");
	requireNonEmpty(input.method, "observation.method");
	requireNonEmpty(input.accessScope, "observation.accessScope");
	requireNonEmpty(input.result, "observation.result");
	if (input.provenance !== "testimony" && input.provenance !== "manual-entry") {
		throw new ValidationError('observation.provenance must be "testimony" or "manual-entry"');
	}
	if (!Array.isArray(input.limitations)) {
		throw new ValidationError("observation.limitations is required and must be an array of strings");
	}
	for (const limitation of input.limitations) {
		if (typeof limitation !== "string" || !limitation.trim()) {
			throw new ValidationError("observation.limitations must contain only non-empty strings");
		}
	}
	if (input.cohort !== undefined && (typeof input.cohort !== "string" || !input.cohort.trim())) {
		throw new ValidationError("observation.cohort must be a non-empty string if provided");
	}
	if (input.criterionId !== undefined && (typeof input.criterionId !== "string" || !input.criterionId.trim())) {
		throw new ValidationError("observation.criterionId must be a non-empty string if provided");
	}
	if (
		input.outcomeHypothesis !== undefined &&
		(typeof input.outcomeHypothesis !== "string" || !input.outcomeHypothesis.trim())
	) {
		throw new ValidationError("observation.outcomeHypothesis must be a non-empty string if provided");
	}
	if (input.artifactRef !== undefined && (typeof input.artifactRef !== "string" || !input.artifactRef.trim())) {
		throw new ValidationError("observation.artifactRef must be a non-empty string if provided");
	}
	if (input.milestoneId !== undefined && (typeof input.milestoneId !== "string" || !input.milestoneId.trim())) {
		throw new ValidationError("observation.milestoneId must be a non-empty string if provided");
	}
	if (input.sourceIds !== undefined) {
		if (!Array.isArray(input.sourceIds)) {
			throw new ValidationError("observation.sourceIds must be an array of strings if provided");
		}
		for (const sourceId of input.sourceIds) {
			if (typeof sourceId !== "string" || !sourceId.trim()) {
				throw new ValidationError("observation.sourceIds must contain only non-empty strings");
			}
		}
	}
	if (input.suggestions !== undefined) {
		if (!Array.isArray(input.suggestions)) {
			throw new ValidationError("observation.suggestions must be an array of strings if provided");
		}
		for (const suggestion of input.suggestions) {
			if (typeof suggestion !== "string" || !suggestion.trim()) {
				throw new ValidationError("observation.suggestions must contain only non-empty strings");
			}
		}
	}
}

/**
 * Records a supplied-feedback/measurement observation against a project.
 * The full contract shape is stored verbatim (method/window/limitations
 * byte-identical); the observation starts `active` with result as given
 * ("unknown" stays "unknown"). Idempotent on the command envelope.
 */
export async function recordObservation(input: RecordObservationInput): Promise<RecordObservationResult> {
	const { commandId, actor } = requireEnvelope(input);
	if (typeof input.projectId !== "string" || !input.projectId.trim()) {
		throw new ValidationError("projectId is required and must be a non-empty string");
	}
	if (!input.projectStore || typeof input.projectStore !== "object") {
		throw new ValidationError("projectStore is required");
	}
	validateObservationInput(input.observation);
	const projectId = input.projectId.trim();
	const store = input.projectStore;

	const project = store.getProject(projectId);
	if (!project) {
		throw new ValidationError(`Project '${projectId}' not found`);
	}

	const normalized: ObservationInput = buildObservation(input.observation);
	const idempotencyInput = { projectId, observation: normalized, actor };

	const existingCommand = store.getCommandResult<RecordObservationResult>(commandId);
	if (existingCommand) {
		if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
			return structuredClone(existingCommand.result);
		}
		throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
	}

	const recordedAt = new Date().toISOString();
	const observation: Observation = {
		...normalized,
		id: randomUUID(),
		projectId,
		status: "active",
		commandId,
		actor,
		recordedAt,
	};
	store.insertObservation({
		observationId: observation.id,
		commandId,
		projectId,
		actor,
		observationJson: JSON.stringify(observation),
		createdAt: recordedAt,
	});
	projectionCache.delete(projectId);
	const result: RecordObservationResult = { observationId: observation.id, observation: structuredClone(observation) };
	store.recordCommandResult({
		commandId,
		projectId,
		revision: project.aggregateRevision,
		eventIds: [],
		input: idempotencyInput,
		result,
		createdAt: recordedAt,
	});
	return structuredClone(result);
}

/**
 * Records an explicit correction: a NEW observation row that supersedes the
 * prior id. The prior row's JSON is never edited; only its `superseded_by`
 * ledger pointer is set. Correcting an already-superseded row is refused.
 */
export async function correctObservation(input: CorrectObservationInput): Promise<RecordObservationResult> {
	const { commandId, actor } = requireEnvelope(input);
	if (typeof input.projectId !== "string" || !input.projectId.trim()) {
		throw new ValidationError("projectId is required and must be a non-empty string");
	}
	if (typeof input.observationId !== "string" || !input.observationId.trim()) {
		throw new ValidationError("observationId is required and must be a non-empty string");
	}
	if (!input.projectStore || typeof input.projectStore !== "object") {
		throw new ValidationError("projectStore is required");
	}
	validateObservationInput(input.observation);
	const projectId = input.projectId.trim();
	const observationId = input.observationId.trim();
	const store = input.projectStore;

	const project = store.getProject(projectId);
	if (!project) {
		throw new ValidationError(`Project '${projectId}' not found`);
	}
	const normalized: ObservationInput = buildObservation(input.observation);
	const idempotencyInput = { projectId, observationId, observation: normalized, actor };
	const existingCommand = store.getCommandResult<RecordObservationResult>(commandId);
	if (existingCommand) {
		if (JSON.stringify(existingCommand.input) === JSON.stringify(idempotencyInput)) {
			return structuredClone(existingCommand.result);
		}
		throw new CommandConflictError(`Command '${commandId}' already executed with different payload`);
	}

	const priorRow = store.getObservationRow(observationId);
	if (!priorRow) {
		throw new ValidationError(`No observation found for '${observationId}'`);
	}
	if (priorRow.projectId !== projectId) {
		throw new ValidationError(
			`Observation '${observationId}' belongs to project '${priorRow.projectId}', not '${projectId}'`,
		);
	}
	if (priorRow.supersededBy !== null) {
		throw new ValidationError(
			`Observation '${observationId}' was already superseded by '${priorRow.supersededBy}': ` +
				`correct the latest record instead of rewriting history.`,
		);
	}

	const recordedAt = new Date().toISOString();
	const observation: Observation = {
		...normalized,
		id: randomUUID(),
		projectId,
		supersedes: observationId,
		status: "active",
		commandId,
		actor,
		recordedAt,
	};
	store.insertObservation({
		observationId: observation.id,
		commandId,
		projectId,
		actor,
		observationJson: JSON.stringify(observation),
		createdAt: recordedAt,
	});
	store.markObservationSuperseded(observationId, observation.id, recordedAt);
	projectionCache.delete(projectId);
	const result: RecordObservationResult = { observationId: observation.id, observation: structuredClone(observation) };
	store.recordCommandResult({
		commandId,
		projectId,
		revision: project.aggregateRevision,
		eventIds: [],
		input: idempotencyInput,
		result,
		createdAt: recordedAt,
	});
	return structuredClone(result);
}

/** Reads one observation by id, overlaying the durable superseded-by pointer. */
export function getObservation(projectStore: ProjectStore, observationId: string): Observation | undefined {
	const row = projectStore.getObservationRow(observationId);
	if (!row) return undefined;
	const stored = JSON.parse(row.observationJson) as Observation;
	return {
		...stored,
		...(row.supersededBy !== null ? { supersededBy: row.supersededBy, status: "superseded" as const } : {}),
	};
}

/** Lists every observation row for a project, oldest first, with supersede pointers overlaid. */
export function listObservations(projectStore: ProjectStore, projectId: string): Observation[] {
	return projectStore.listObservationRowsByProject(projectId).map((row) => {
		const stored = JSON.parse(row.observationJson) as Observation;
		return {
			...stored,
			...(row.supersededBy !== null ? { supersededBy: row.supersededBy, status: "superseded" as const } : {}),
		};
	});
}

export interface ObservationEligibility {
	observationId: string;
	/** False when superseded or when a cited 08 source ref is revoked. */
	eligible: boolean;
	superseded: boolean;
	revokedSourceIds: string[];
	reason: string;
}

/**
 * Derives observation eligibility at read time (never stored): superseded
 * records are ineligible, and 08 source revocation cascades — an
 * observation citing a revoked source ref is derived-ineligible while its
 * row is preserved untouched.
 */
export function assessObservationEligibility(input: {
	projectStore: ProjectStore;
	projectId: string;
	observationId: string;
}): ObservationEligibility {
	const observationId = requireNonEmpty(input.observationId, "observationId");
	const observation = getObservation(input.projectStore, observationId);
	if (!observation) {
		throw new ValidationError(`No observation found for '${observationId}'`);
	}
	if (observation.projectId !== input.projectId) {
		throw new ValidationError(
			`Observation '${observationId}' belongs to project '${observation.projectId}', not '${input.projectId}'`,
		);
	}
	if (observation.status === "superseded") {
		return {
			observationId,
			eligible: false,
			superseded: true,
			revokedSourceIds: [],
			reason: `Observation '${observationId}' was superseded and is no longer eligible; the correction carries current state.`,
		};
	}
	const revokedSourceIds: string[] = [];
	const cited = observation.sourceIds ?? [];
	if (cited.length > 0) {
		const project = input.projectStore.getProject(input.projectId);
		for (const sourceId of cited) {
			if (project?.sources[sourceId]?.revoked) {
				revokedSourceIds.push(sourceId);
			}
		}
	}
	if (revokedSourceIds.length > 0) {
		return {
			observationId,
			eligible: false,
			superseded: false,
			revokedSourceIds,
			reason:
				`Observation '${observationId}' cites revoked source ref(s) ${revokedSourceIds.map((s) => `'${s}'`).join(", ")}: ` +
				`derived-ineligible until re-sourced. The observation row itself is preserved.`,
		};
	}
	return {
		observationId,
		eligible: true,
		superseded: false,
		revokedSourceIds: [],
		reason: `Observation '${observationId}' is active with no revoked source refs.`,
	};
}

export interface ObservationProjection {
	projectId: string;
	/** Current (non-superseded) observations, oldest first. */
	active: Observation[];
	/** Eligible current observations (revocation cascaded out). */
	eligible: Observation[];
	/** Learnings carried as SUGGESTIONS only — never proposals. */
	suggestions: string[];
	builtAt: string;
}

/** Derived-index cache for observation reads. The durable rows are authoritative; rebuild drops this cache. */
const projectionCache = new Map<string, ObservationProjection>();

/**
 * Drops the cached observation projection for a project. Called by writers
 * whose mutations change derived eligibility without touching observation
 * rows — notably 08 `revokeSourceReference`, which flips a cited source to
 * revoked while the observation rows stay untouched.
 */
export function invalidateObservationProjection(projectId: string): void {
	projectionCache.delete(projectId.trim());
}

/**
 * Builds the derived observation projection from durable rows: current
 * records, revocation-cascaded eligibility, and suggestion learnings.
 * Unknown results stay unknown; absent projects project to empty (never
 * invented entries).
 */
export function buildObservationProjection(input: {
	projectStore: ProjectStore;
	projectId: string;
}): ObservationProjection {
	const projectId = requireNonEmpty(input.projectId, "projectId");
	const cached = projectionCache.get(projectId);
	if (cached) return structuredClone(cached);
	const all = listObservations(input.projectStore, projectId);
	const active = all.filter((o) => o.status === "active");
	const eligible = active.filter(
		(o) =>
			assessObservationEligibility({ projectStore: input.projectStore, projectId, observationId: o.id }).eligible,
	);
	const suggestions = active.flatMap((o) => o.suggestions ?? []);
	const projection: ObservationProjection = {
		projectId,
		active,
		eligible,
		suggestions,
		builtAt: new Date().toISOString(),
	};
	projectionCache.set(projectId, structuredClone(projection));
	return structuredClone(projection);
}

/**
 * Discards the derived observation index and rebuilds it from durable
 * rows. The rebuild is identical (same rows, same derivation) — dropping
 * the cache can never invent or lose observations.
 */
export function rebuildObservationProjections(input: {
	projectStore: ProjectStore;
	projectId: string;
}): ObservationProjection {
	const projectId = requireNonEmpty(input.projectId, "projectId");
	projectionCache.delete(projectId);
	return buildObservationProjection({ projectStore: input.projectStore, projectId });
}
