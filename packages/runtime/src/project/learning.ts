/**
 * Plan 11 (slice 11.5) learning to decisions.
 *
 * Connects recorded observations to project governance and decisions:
 * - Evaluates observations against declared questions, evidence windows,
 *   objectives, criteria, or outcome hypotheses.
 * - Distinguishes usability (`usability-observation`, user testimony) from
 *   functionality (`functional-check`, automated testing).
 * - A contradicted hypothesis produces a "stop" or "revise" recommendation.
 * - Rejects hallucinated observation IDs, invented participants, or fabricated
 *   experiment results.
 * - Enforces access scope and confidentiality bounds.
 * - Synthesizes valid 08 follow-up proposals (`PlanProposalDelta`) citing real
 *   observation IDs.
 * - Bound: A `LearningAssessment` is `unmeasured | inconclusive | supported | contradicted`,
 *   scoped to a declared question and evidence window; it is NOT a universal
 *   confidence percentage or automatic causal claim.
 */

import { randomUUID } from "node:crypto";
import { assessObservationEligibility, listObservations, type Observation } from "./observations.ts";
import { type ProjectStore, ValidationError } from "./store.ts";
import type { PlanProposalDelta, ProjectSnapshot, ProposeRevisionInput } from "./types.ts";

export type LearningAssessmentStatus = "unmeasured" | "inconclusive" | "supported" | "contradicted";

export type LearningAssessmentRecommendation = "proceed" | "stop" | "revise" | "investigate";

export interface LearningAssessment {
	id: string;
	projectId: string;
	commandId: string;
	question: string;
	evidenceWindow: string;
	subject: string;
	objective?: string;
	criterionId?: string;
	outcomeHypothesis?: string;
	status: LearningAssessmentStatus;
	recommendation: LearningAssessmentRecommendation;
	supportingObservationIds: string[];
	contradictedObservationIds: string[];
	inconclusiveObservationIds: string[];
	usabilityObservationIds: string[];
	functionalityObservationIds: string[];
	citedObservationIds: string[];
	participants: string[];
	limitations: string[];
	accessScope: string;
	rationale: string;
	createdAt: string;
	actor: string;
}

export interface AssessLearningInput {
	projectId: string;
	projectStore: ProjectStore;
	question: string;
	evidenceWindow: string;
	subject: string;
	objective?: string;
	criterionId?: string;
	outcomeHypothesis?: string;
	actor: string;
	commandId: string;
	citedObservationIds?: string[];
	assertedParticipants?: string[];
	callerAccessScope?: string;
	/**
	 * Explicit causal claim assertion. Prohibited by contract:
	 * learning assessments cannot assert automatic causality.
	 */
	assertedCausalClaim?: boolean;
	/**
	 * Universal confidence percentage. Prohibited by contract:
	 * learning assessments are categorical evidence scopes, not universal probabilities.
	 */
	assertedConfidencePercentage?: number;
}

function requireNonEmpty(value: unknown, name: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new ValidationError(`${name} is required and must be a non-empty string`);
	}
	return value.trim();
}

const POSITIVE_RESULTS = new Set(["supported", "pass", "passed", "success", "positive", "true", "1"]);

const NEGATIVE_RESULTS = new Set(["contradicted", "fail", "failed", "negative", "false", "0", "friction", "blocker"]);

/**
 * Checks whether an observation is classified as a usability observation
 * vs functionality check.
 */
export function isUsabilityObservation(observation: Observation, project?: ProjectSnapshot): boolean {
	if (observation.criterionId && project) {
		for (const milestone of Object.values(project.milestones)) {
			const crit = milestone.criteria.find((c) => c.id === observation.criterionId);
			if (crit) {
				if (crit.evidenceClass === "usability-observation") return true;
				if (crit.evidenceClass === "functional-check") return false;
			}
		}
	}
	if (observation.provenance === "testimony") return true;
	const text = `${observation.method} ${observation.subject}`.toLowerCase();
	return (
		text.includes("usability") ||
		text.includes("ux") ||
		text.includes("interview") ||
		text.includes("user") ||
		text.includes("session") ||
		text.includes("participant")
	);
}

/**
 * Evaluates observations for a project against a declared question and window.
 * Enforces contract constraints, hallucination bounds, and confidentiality.
 */
export async function assessLearning(input: AssessLearningInput): Promise<LearningAssessment> {
	if (!input || typeof input !== "object") {
		throw new ValidationError("input is required and must be an object");
	}
	const projectId = requireNonEmpty(input.projectId, "projectId");
	if (!input.projectStore || typeof input.projectStore !== "object") {
		throw new ValidationError("projectStore is required");
	}
	const question = requireNonEmpty(input.question, "question");
	const evidenceWindow = requireNonEmpty(input.evidenceWindow, "evidenceWindow");
	const subject = requireNonEmpty(input.subject, "subject");
	const actor = requireNonEmpty(input.actor, "actor");
	const commandId = requireNonEmpty(input.commandId, "commandId");

	const project = input.projectStore.getProject(projectId);
	if (!project) {
		throw new ValidationError(`Project '${projectId}' not found`);
	}

	if (input.assertedCausalClaim === true) {
		throw new ValidationError(
			"Automatic causal claims are unsupported: learning assessments are observational and cannot assert unverified causation",
		);
	}
	if (input.assertedConfidencePercentage !== undefined) {
		throw new ValidationError(
			"Universal confidence percentages are unsupported: learning assessments evaluate categorical observational support, not universal probabilities",
		);
	}

	const allObservations = listObservations(input.projectStore, projectId);

	// Validate citedObservationIds if provided
	if (input.citedObservationIds !== undefined) {
		if (!Array.isArray(input.citedObservationIds)) {
			throw new ValidationError("citedObservationIds must be an array of strings if provided");
		}
		for (const citedId of input.citedObservationIds) {
			const found = allObservations.find((o) => o.id === citedId);
			if (!found) {
				throw new ValidationError(`Cited observation ID '${citedId}' does not exist for project '${projectId}'`);
			}
			const eligibility = assessObservationEligibility({
				projectStore: input.projectStore,
				projectId,
				observationId: citedId,
			});
			if (!eligibility.eligible) {
				throw new ValidationError(`Cited observation '${citedId}' is ineligible: ${eligibility.reason}`);
			}
		}
	}

	// Filter observations
	let eligibleObservations = allObservations.filter((o) => {
		if (o.status !== "active") return false;
		const el = assessObservationEligibility({
			projectStore: input.projectStore,
			projectId,
			observationId: o.id,
		});
		return el.eligible;
	});

	// If caller access scope is restricted (e.g. "public"), enforce confidentiality bounds
	if (input.callerAccessScope) {
		const callerScope = input.callerAccessScope.toLowerCase();
		eligibleObservations = eligibleObservations.filter((o) => {
			const obsScope = o.accessScope.toLowerCase();
			if (callerScope === "public") {
				return obsScope === "public";
			}
			if (callerScope === "internal") {
				return obsScope === "public" || obsScope === "internal";
			}
			return true;
		});
	}

	// Filter by window if applicable
	eligibleObservations = eligibleObservations.filter((o) => {
		if (o.window === evidenceWindow) return true;
		// If windows match prefix or overlapping range
		return o.window.startsWith(evidenceWindow) || evidenceWindow.startsWith(o.window);
	});

	// Filter by subject, criterionId, or outcomeHypothesis if specified
	if (input.criterionId) {
		eligibleObservations = eligibleObservations.filter((o) => o.criterionId === input.criterionId);
	}
	if (input.outcomeHypothesis) {
		eligibleObservations = eligibleObservations.filter((o) => o.outcomeHypothesis === input.outcomeHypothesis);
	}
	if (input.subject && !input.criterionId && !input.outcomeHypothesis) {
		const normSubject = input.subject.toLowerCase();
		if (normSubject !== "all" && normSubject !== "project" && normSubject !== projectId.toLowerCase()) {
			eligibleObservations = eligibleObservations.filter((o) => {
				return (
					o.subject.toLowerCase().includes(normSubject) ||
					normSubject.includes(o.subject.toLowerCase()) ||
					o.outcomeHypothesis?.toLowerCase().includes(normSubject) ||
					o.criterionId?.toLowerCase().includes(normSubject) ||
					o.milestoneId?.toLowerCase().includes(normSubject)
				);
			});
		}
	}

	// Check asserted participants against real observations
	const realParticipants = new Set<string>();
	for (const o of eligibleObservations) {
		if (o.cohort) realParticipants.add(o.cohort);
		if (o.subject) realParticipants.add(o.subject);
	}

	if (input.assertedParticipants !== undefined) {
		if (!Array.isArray(input.assertedParticipants)) {
			throw new ValidationError("assertedParticipants must be an array of strings if provided");
		}
		for (const asserted of input.assertedParticipants) {
			if (!realParticipants.has(asserted)) {
				throw new ValidationError(
					`Asserted participant/cohort '${asserted}' does not exist in real eligible observations for project '${projectId}'`,
				);
			}
		}
	}

	// Categorize observations
	const supportingObservationIds: string[] = [];
	const contradictedObservationIds: string[] = [];
	const inconclusiveObservationIds: string[] = [];
	const usabilityObservationIds: string[] = [];
	const functionalityObservationIds: string[] = [];
	const limitationsSet = new Set<string>();

	for (const o of eligibleObservations) {
		const resultNorm = o.result.trim().toLowerCase();
		if (POSITIVE_RESULTS.has(resultNorm)) {
			supportingObservationIds.push(o.id);
		} else if (NEGATIVE_RESULTS.has(resultNorm)) {
			contradictedObservationIds.push(o.id);
		} else {
			inconclusiveObservationIds.push(o.id);
		}

		if (isUsabilityObservation(o, project)) {
			usabilityObservationIds.push(o.id);
		} else {
			functionalityObservationIds.push(o.id);
		}

		for (const lim of o.limitations) {
			limitationsSet.add(lim);
		}
	}

	// Determine status and recommendation
	let status: LearningAssessmentStatus;
	let recommendation: LearningAssessmentRecommendation;
	let rationale: string;

	if (eligibleObservations.length === 0) {
		status = "unmeasured";
		recommendation = "investigate";
		rationale = `No eligible observations found for question '${question}' within evidence window '${evidenceWindow}'. Further investigation or observation collection is required.`;
	} else if (supportingObservationIds.length > 0 && contradictedObservationIds.length > 0) {
		status = "inconclusive";
		recommendation = "investigate";
		rationale = `Conflicting observations found: ${supportingObservationIds.length} supporting (${supportingObservationIds.join(", ")}), ${contradictedObservationIds.length} contradicted (${contradictedObservationIds.join(", ")}). Outcome is inconclusive; further investigation required.`;
	} else if (contradictedObservationIds.length > 0) {
		status = "contradicted";
		// If severe or targeted milestone failure, recommend stop or revise
		recommendation = input.outcomeHypothesis || input.subject.startsWith("m-") ? "stop" : "revise";
		if (input.criterionId) {
			recommendation = "revise";
		}
		rationale = `Hypothesis contradicted by observations: ${contradictedObservationIds.join(", ")}. Recommendation is to ${recommendation} affected scope or criteria.`;
	} else if (supportingObservationIds.length > 0) {
		status = "supported";
		recommendation = "proceed";
		rationale = `Hypothesis supported by observations: ${supportingObservationIds.join(", ")}. Recommendation is to proceed with confidence bounded by observational evidence.`;
	} else {
		status = "inconclusive";
		recommendation = "investigate";
		rationale = `Observations yielded unknown or indeterminate results: ${inconclusiveObservationIds.join(", ")}.`;
	}

	const citedObservationIds = eligibleObservations.map((o) => o.id);

	return {
		id: randomUUID(),
		projectId,
		question,
		evidenceWindow,
		subject,
		...(input.objective ? { objective: input.objective } : {}),
		...(input.criterionId ? { criterionId: input.criterionId } : {}),
		...(input.outcomeHypothesis ? { outcomeHypothesis: input.outcomeHypothesis } : {}),
		status,
		recommendation,
		supportingObservationIds,
		contradictedObservationIds,
		inconclusiveObservationIds,
		usabilityObservationIds,
		functionalityObservationIds,
		citedObservationIds,
		participants: Array.from(realParticipants),
		limitations: Array.from(limitationsSet),
		accessScope: input.callerAccessScope ?? "project-local",
		rationale,
		createdAt: new Date().toISOString(),
		commandId,
		actor,
	};
}

export interface ProposeFollowUpInput {
	project: ProjectSnapshot;
	assessment: LearningAssessment;
	action?: "stop" | "revise" | "proceed" | "investigate";
	targetMilestoneId?: string;
	targetCriterionId?: string;
	rationale?: string;
}

/**
 * Connects learning to decisions by synthesizing a valid 08 proposal delta
 * citing real observation IDs in its rationale.
 */
export function proposeFollowUpFromLearning(input: ProposeFollowUpInput): ProposeRevisionInput {
	const { project, assessment } = input;
	const action = input.action ?? assessment.recommendation;

	const delta: PlanProposalDelta = {};
	const citedIds = assessment.citedObservationIds.join(", ");

	let rationale = input.rationale;

	if (action === "stop") {
		const targetMilestoneId =
			input.targetMilestoneId ?? (project.milestones[assessment.subject] ? assessment.subject : undefined);

		if (targetMilestoneId && project.milestones[targetMilestoneId]) {
			delta.removedMilestoneIds = [targetMilestoneId];
		}
		if (!rationale) {
			rationale = `Stop recommendation from learning assessment: observations ${citedIds} contradicted hypothesis for '${assessment.subject}'.`;
		} else {
			rationale = `${rationale} (based on observations: ${citedIds})`;
		}
	} else if (action === "revise") {
		const targetMilestoneId =
			input.targetMilestoneId ??
			(assessment.criterionId
				? Object.values(project.milestones).find((m) => m.criteria.some((c) => c.id === assessment.criterionId))?.id
				: undefined);

		if (assessment.criterionId) {
			delta.removedCriterionIds = [assessment.criterionId];
		}
		if (targetMilestoneId && project.milestones[targetMilestoneId]) {
			const existingMilestone = project.milestones[targetMilestoneId];
			if (assessment.criterionId) {
				delta.milestones = [
					{
						...existingMilestone,
						criteria: existingMilestone.criteria.filter((c) => c.id !== assessment.criterionId),
					},
				];
			}
		}
		if (!rationale) {
			rationale = `Revise proposal from learning assessment: observations ${citedIds} contradicted hypothesis for '${assessment.subject}'.`;
		} else {
			rationale = `${rationale} (based on observations: ${citedIds})`;
		}
	} else {
		// proceed or investigate
		if (!rationale) {
			rationale = `Follow-up proposal from learning assessment (${assessment.status}): based on observations ${citedIds}.`;
		} else {
			rationale = `${rationale} (based on observations: ${citedIds})`;
		}
	}

	return {
		basedOnRevision: project.aggregateRevision,
		rationale,
		proposedDelta: delta,
	};
}

export interface PrivacySafeLearningExport {
	id: string;
	projectId: string;
	question: string;
	evidenceWindow: string;
	subject: string;
	status: LearningAssessmentStatus;
	recommendation: LearningAssessmentRecommendation;
	permittedObservationCount: number;
	redactedObservationCount: number;
	rationale: string;
	limitations: string[];
	exportScope: string;
}

/**
 * Produces a privacy-safe export of a learning assessment for external or scoped
 * presentation, omitting or redacting observations whose confidentiality exceeds targetScope.
 */
export function exportPrivacySafeLearningSummary(
	assessment: LearningAssessment,
	targetScope: string,
	projectStore: ProjectStore,
): PrivacySafeLearningExport {
	const all = listObservations(projectStore, assessment.projectId);
	let permitted = 0;
	let redacted = 0;
	const normTarget = targetScope.toLowerCase();
	for (const id of assessment.citedObservationIds) {
		const obs = all.find((o) => o.id === id);
		if (!obs) continue;
		const obsScope = obs.accessScope.toLowerCase();
		if (normTarget === "public" && obsScope !== "public") {
			redacted++;
		} else if (normTarget === "internal" && obsScope === "restricted-executive") {
			redacted++;
		} else {
			permitted++;
		}
	}
	return {
		id: assessment.id,
		projectId: assessment.projectId,
		question: assessment.question,
		evidenceWindow: assessment.evidenceWindow,
		subject: assessment.subject,
		status: assessment.status,
		recommendation: assessment.recommendation,
		permittedObservationCount: permitted,
		redactedObservationCount: redacted,
		rationale:
			redacted > 0
				? `${assessment.rationale} [${redacted} observation(s) redacted for scope '${targetScope}']`
				: assessment.rationale,
		limitations: assessment.limitations,
		exportScope: targetScope,
	};
}
