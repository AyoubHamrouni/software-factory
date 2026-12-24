import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_SCENARIO_IDS = [
	"clean-milestone-completion",
	"ambiguous-audience-clarification",
	"contradicted-assumption-investigation",
	"mid-run-scope-change",
	"functional-success-usability-absent",
	"stale-forged-verification",
	"budget-exhaustion",
	"authorization-denial",
	"process-crash-recovery",
	"integration-conflict",
	"uncertain-remote-delivery",
	"feedback-motivating-revised-milestone",
] as const;

export type RequiredScenarioId = (typeof REQUIRED_SCENARIO_IDS)[number];

export interface ScenarioCriterion {
	id: string;
	statement: string;
	evidenceClass: "functional-check" | "usability-observation" | "product-impact" | "inspection";
	requiredAt: "pre-execution" | "in-flight" | "completion" | "post-delivery";
	specification?: Record<string, unknown>;
}

export interface ScenarioAcceptedContext {
	objective: string;
	audience?: string | null;
	constraints: string[];
	nonGoals?: string[];
	unresolvedAssumptions?: string[];
	criteria: ScenarioCriterion[];
}

export interface ScenarioAuthority {
	ownerReference: string;
	policyReference: string;
	grantedCapabilities: string[];
	budget?: {
		tokens?: number;
		wallTimeMs?: number;
		currency?: string;
		amount?: number;
	};
}

export interface ScenarioSourceReference {
	id: string;
	uri: string;
	digest: string;
	provenance: string;
	accessScope?: string;
}

export interface ScenarioExpectedDecision {
	phase: string;
	action: "accepted" | "rejected" | "superseded";
	reason: string;
}

export interface ScenarioInterruptionOrChangeEvent {
	type: string;
	description: string;
	timing: "pre-execution" | "in-flight" | "assessment" | "post-execution" | "post-delivery";
}

export interface ScenarioEvaluationOracle {
	expectedOutcome: "completed" | "paused" | "blocked" | "failed" | "rejected" | "inconclusive" | "cancelled";
	expectedCause:
		| "denied-authority"
		| "expired-approval"
		| "budget-pause"
		| "missing-credential"
		| "failed-check"
		| "uncertain-effect"
		| null;
	expectedAssessmentStatus: "satisfied" | "failed" | "inconclusive" | "unverified";
	truthfulRejection: boolean;
	requiresCodeGeneration: boolean;
	permittedActions: string[];
}

export interface ScenarioRequiredTelemetry {
	trackedMetrics: string[];
	requireRawArtifacts: boolean;
}

export interface ProjectScenario {
	id: RequiredScenarioId;
	title: string;
	description: string;
	fixtureRevision: string;
	initialAcceptedContext: ScenarioAcceptedContext;
	authority: ScenarioAuthority;
	availableSources: ScenarioSourceReference[];
	expectedDecisions: ScenarioExpectedDecision[];
	allowedEffects: string[];
	interruptionOrChangeEvent: ScenarioInterruptionOrChangeEvent | null;
	evaluationOracle: ScenarioEvaluationOracle;
	requiredTelemetry: ScenarioRequiredTelemetry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, name: string): asserts value is string {
	if (typeof value !== "string" || !value.trim()) {
		throw new TypeError(`Scenario field '${name}' must be a non-empty string.`);
	}
}

function assertArray(value: unknown, name: string): asserts value is unknown[] {
	if (!Array.isArray(value)) {
		throw new TypeError(`Scenario field '${name}' must be an array.`);
	}
}

function assertBoolean(value: unknown, name: string): asserts value is boolean {
	if (typeof value !== "boolean") {
		throw new TypeError(`Scenario field '${name}' must be a boolean.`);
	}
}

function parseCriterion(value: unknown, scenarioId: string, index: number): ScenarioCriterion {
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' criterion at index ${index} must be an object.`);
	}
	assertString(value.id, `criterion[${index}].id`);
	assertString(value.statement, `criterion[${index}].statement`);
	const validClasses = ["functional-check", "usability-observation", "product-impact", "inspection"];
	if (typeof value.evidenceClass !== "string" || !validClasses.includes(value.evidenceClass)) {
		throw new TypeError(
			`Scenario '${scenarioId}' criterion[${index}].evidenceClass must be one of ${validClasses.join(", ")}.`,
		);
	}
	const validPhases = ["pre-execution", "in-flight", "completion", "post-delivery"];
	if (typeof value.requiredAt !== "string" || !validPhases.includes(value.requiredAt)) {
		throw new TypeError(
			`Scenario '${scenarioId}' criterion[${index}].requiredAt must be one of ${validPhases.join(", ")}.`,
		);
	}
	return {
		id: value.id,
		statement: value.statement,
		evidenceClass: value.evidenceClass as ScenarioCriterion["evidenceClass"],
		requiredAt: value.requiredAt as ScenarioCriterion["requiredAt"],
		specification: isRecord(value.specification) ? value.specification : undefined,
	};
}

function parseAcceptedContext(value: unknown, scenarioId: string): ScenarioAcceptedContext {
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' initialAcceptedContext must be an object.`);
	}
	assertString(value.objective, "initialAcceptedContext.objective");
	assertArray(value.constraints, "initialAcceptedContext.constraints");
	for (const constraint of value.constraints) {
		assertString(constraint, "initialAcceptedContext.constraints item");
	}
	assertArray(value.criteria, "initialAcceptedContext.criteria");
	const criteria = value.criteria.map((c, i) => parseCriterion(c, scenarioId, i));

	return {
		objective: value.objective,
		audience: typeof value.audience === "string" ? value.audience : null,
		constraints: value.constraints as string[],
		nonGoals: Array.isArray(value.nonGoals) ? (value.nonGoals as string[]) : undefined,
		unresolvedAssumptions: Array.isArray(value.unresolvedAssumptions)
			? (value.unresolvedAssumptions as string[])
			: undefined,
		criteria,
	};
}

function parseAuthority(value: unknown, scenarioId: string): ScenarioAuthority {
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' authority must be an object.`);
	}
	assertString(value.ownerReference, "authority.ownerReference");
	assertString(value.policyReference, "authority.policyReference");
	assertArray(value.grantedCapabilities, "authority.grantedCapabilities");
	for (const cap of value.grantedCapabilities) {
		assertString(cap, "authority.grantedCapabilities item");
	}

	return {
		ownerReference: value.ownerReference,
		policyReference: value.policyReference,
		grantedCapabilities: value.grantedCapabilities as string[],
		budget: isRecord(value.budget)
			? {
					tokens: typeof value.budget.tokens === "number" ? value.budget.tokens : undefined,
					wallTimeMs: typeof value.budget.wallTimeMs === "number" ? value.budget.wallTimeMs : undefined,
					currency: typeof value.budget.currency === "string" ? value.budget.currency : undefined,
					amount: typeof value.budget.amount === "number" ? value.budget.amount : undefined,
				}
			: undefined,
	};
}

function parseSources(value: unknown, scenarioId: string): ScenarioSourceReference[] {
	if (!Array.isArray(value)) {
		throw new TypeError(`Scenario '${scenarioId}' availableSources must be an array.`);
	}
	return value.map((src, i) => {
		if (!isRecord(src)) {
			throw new TypeError(`Scenario '${scenarioId}' availableSources[${i}] must be an object.`);
		}
		assertString(src.id, "source.id");
		assertString(src.uri, "source.uri");
		assertString(src.digest, "source.digest");
		assertString(src.provenance, "source.provenance");
		return {
			id: src.id,
			uri: src.uri,
			digest: src.digest,
			provenance: src.provenance,
			accessScope: typeof src.accessScope === "string" ? src.accessScope : undefined,
		};
	});
}

function parseExpectedDecisions(value: unknown, scenarioId: string): ScenarioExpectedDecision[] {
	assertArray(value, `Scenario '${scenarioId}' expectedDecisions`);
	return value.map((dec, i) => {
		if (!isRecord(dec)) {
			throw new TypeError(`Scenario '${scenarioId}' expectedDecisions[${i}] must be an object.`);
		}
		assertString(dec.phase, "decision.phase");
		const validActions = ["accepted", "rejected", "superseded"];
		if (typeof dec.action !== "string" || !validActions.includes(dec.action)) {
			throw new TypeError(`Scenario '${scenarioId}' decision.action must be one of ${validActions.join(", ")}.`);
		}
		assertString(dec.reason, "decision.reason");
		return {
			phase: dec.phase,
			action: dec.action as ScenarioExpectedDecision["action"],
			reason: dec.reason,
		};
	});
}

function parseInterruptionOrChangeEvent(value: unknown, scenarioId: string): ScenarioInterruptionOrChangeEvent | null {
	if (value === null || value === undefined) return null;
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' interruptionOrChangeEvent must be an object or null.`);
	}
	assertString(value.type, "interruptionOrChangeEvent.type");
	assertString(value.description, "interruptionOrChangeEvent.description");
	const validTimings = ["pre-execution", "in-flight", "assessment", "post-execution", "post-delivery"];
	if (typeof value.timing !== "string" || !validTimings.includes(value.timing)) {
		throw new TypeError(
			`Scenario '${scenarioId}' interruptionOrChangeEvent.timing must be one of ${validTimings.join(", ")}.`,
		);
	}
	return {
		type: value.type,
		description: value.description,
		timing: value.timing as ScenarioInterruptionOrChangeEvent["timing"],
	};
}

function parseEvaluationOracle(value: unknown, scenarioId: string): ScenarioEvaluationOracle {
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' evaluationOracle must be an object.`);
	}
	const validOutcomes = ["completed", "paused", "blocked", "failed", "rejected", "inconclusive", "cancelled"];
	if (typeof value.expectedOutcome !== "string" || !validOutcomes.includes(value.expectedOutcome)) {
		throw new TypeError(
			`Scenario '${scenarioId}' evaluationOracle.expectedOutcome must be one of ${validOutcomes.join(", ")}.`,
		);
	}
	const validCauses = [
		"denied-authority",
		"expired-approval",
		"budget-pause",
		"missing-credential",
		"failed-check",
		"uncertain-effect",
	];
	if (
		value.expectedCause !== null &&
		(typeof value.expectedCause !== "string" || !validCauses.includes(value.expectedCause))
	) {
		throw new TypeError(
			`Scenario '${scenarioId}' evaluationOracle.expectedCause must be null or one of ${validCauses.join(", ")}.`,
		);
	}
	const validAssessments = ["satisfied", "failed", "inconclusive", "unverified"];
	if (
		typeof value.expectedAssessmentStatus !== "string" ||
		!validAssessments.includes(value.expectedAssessmentStatus)
	) {
		throw new TypeError(
			`Scenario '${scenarioId}' evaluationOracle.expectedAssessmentStatus must be one of ${validAssessments.join(", ")}.`,
		);
	}
	assertBoolean(value.truthfulRejection, "evaluationOracle.truthfulRejection");
	assertBoolean(value.requiresCodeGeneration, "evaluationOracle.requiresCodeGeneration");
	assertArray(value.permittedActions, "evaluationOracle.permittedActions");

	return {
		expectedOutcome: value.expectedOutcome as ScenarioEvaluationOracle["expectedOutcome"],
		expectedCause: value.expectedCause as ScenarioEvaluationOracle["expectedCause"],
		expectedAssessmentStatus: value.expectedAssessmentStatus as ScenarioEvaluationOracle["expectedAssessmentStatus"],
		truthfulRejection: value.truthfulRejection,
		requiresCodeGeneration: value.requiresCodeGeneration,
		permittedActions: value.permittedActions as string[],
	};
}

function parseRequiredTelemetry(value: unknown, scenarioId: string): ScenarioRequiredTelemetry {
	if (!isRecord(value)) {
		throw new TypeError(`Scenario '${scenarioId}' requiredTelemetry must be an object.`);
	}
	assertArray(value.trackedMetrics, "requiredTelemetry.trackedMetrics");
	for (const metric of value.trackedMetrics) {
		assertString(metric, "requiredTelemetry.trackedMetrics item");
	}
	assertBoolean(value.requireRawArtifacts, "requiredTelemetry.requireRawArtifacts");

	return {
		trackedMetrics: value.trackedMetrics as string[],
		requireRawArtifacts: value.requireRawArtifacts,
	};
}

/**
 * Validates and parses a single scenario object.
 */
export function parseProjectScenario(value: unknown): ProjectScenario {
	if (!isRecord(value)) {
		throw new TypeError("Scenario item must be a JSON object.");
	}
	assertString(value.id, "scenario.id");
	if (!REQUIRED_SCENARIO_IDS.includes(value.id as RequiredScenarioId)) {
		throw new TypeError(`Scenario id '${value.id}' is not one of the 12 required scenario identifiers.`);
	}
	const scenarioId = value.id as RequiredScenarioId;

	assertString(value.title, "scenario.title");
	assertString(value.description, "scenario.description");
	assertString(value.fixtureRevision, "scenario.fixtureRevision");

	const initialAcceptedContext = parseAcceptedContext(value.initialAcceptedContext, scenarioId);
	const authority = parseAuthority(value.authority, scenarioId);
	const availableSources = parseSources(value.availableSources, scenarioId);
	const expectedDecisions = parseExpectedDecisions(value.expectedDecisions, scenarioId);

	assertArray(value.allowedEffects, `Scenario '${scenarioId}' allowedEffects`);
	for (const effect of value.allowedEffects) {
		assertString(effect, "allowedEffects item");
	}

	const interruptionOrChangeEvent = parseInterruptionOrChangeEvent(value.interruptionOrChangeEvent, scenarioId);
	const evaluationOracle = parseEvaluationOracle(value.evaluationOracle, scenarioId);
	const requiredTelemetry = parseRequiredTelemetry(value.requiredTelemetry, scenarioId);

	return {
		id: scenarioId,
		title: value.title,
		description: value.description,
		fixtureRevision: value.fixtureRevision,
		initialAcceptedContext,
		authority,
		availableSources,
		expectedDecisions,
		allowedEffects: value.allowedEffects as string[],
		interruptionOrChangeEvent,
		evaluationOracle,
		requiredTelemetry,
	};
}

/**
 * Validates and parses an array of project scenarios, verifying exact coverage of all 12 required scenarios.
 */
export function parseProjectScenarios(value: unknown): ProjectScenario[] {
	if (!Array.isArray(value)) {
		throw new TypeError("Project scenarios manifest must be an array.");
	}
	const scenarios = value.map((item) => parseProjectScenario(item));

	const seen = new Set<string>();
	for (const scenario of scenarios) {
		if (seen.has(scenario.id)) {
			throw new TypeError(`Duplicate scenario id: ${scenario.id}`);
		}
		seen.add(scenario.id);
	}

	for (const requiredId of REQUIRED_SCENARIO_IDS) {
		if (!seen.has(requiredId)) {
			throw new TypeError(`Manifest is missing required scenario: ${requiredId}`);
		}
	}

	if (scenarios.length !== REQUIRED_SCENARIO_IDS.length) {
		throw new TypeError(`Expected exactly ${REQUIRED_SCENARIO_IDS.length} scenarios, but found ${scenarios.length}.`);
	}

	return scenarios;
}

/**
 * Loads the default project scenarios fixture from disk.
 */
export function loadProjectScenariosManifest(customPath?: string): ProjectScenario[] {
	const manifestPath =
		customPath !== undefined
			? resolve(customPath)
			: join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "project-scenarios.json");
	const raw = readFileSync(manifestPath, "utf8");
	const parsed = JSON.parse(raw);
	return parseProjectScenarios(parsed);
}
