import { randomUUID } from "node:crypto";
import type { Capability } from "../capability-policy.ts";
import { computeProposalPayloadDigest, ValidationError } from "./service.ts";
import type { Criterion, Milestone, PlanProposal, PlanProposalDelta, ProjectSnapshot } from "./types.ts";

export class PlanningValidationError extends ValidationError {
	readonly errors: string[];

	constructor(message: string, errors: string[] = [message]) {
		super(message);
		this.name = "PlanningValidationError";
		this.errors = errors;
	}
}

export interface SourceRefSummary {
	id: string;
	uri: string;
	digest: string;
	accessScope: string;
}

export interface MilestoneBudget {
	currency?: string;
	amount?: number;
	tokens?: number;
	wallTimeMs?: number;
}

export interface PlanningRequest {
	projectId: string;
	currentRevision: number;
	objective: string;
	purpose?: string;
	constraints: string[];
	nonGoals: string[];
	sourceReferences: SourceRefSummary[];
	unresolvedAssumptions: string[];
	milestoneBudget?: MilestoneBudget;
	allowedCapabilities?: Capability[];
	acceptedDecisions?: Array<{ id: string; action: string; reason: string }>;
	existingMilestones?: Record<string, Milestone>;
}

export interface CompilePlanningRequestOptions {
	purpose?: string;
	milestoneBudget?: MilestoneBudget;
	allowedCapabilities?: Capability[];
}

export interface PlanEstimate {
	milestoneId?: string;
	basis: string;
	uncertainty: "low" | "medium" | "high";
	tokens?: number;
	wallTimeMs?: number;
	cost?: number;
}

export interface InvestigationTaskSuggestion {
	id: string;
	objective: string;
	reason: string;
	relatedAssumption: string;
}

export interface StructuredPlanProposalDelta extends PlanProposalDelta {
	assumptions?: string[];
	alternatives?: string[];
	investigationTasks?: InvestigationTaskSuggestion[];
	sourceReferences?: string[];
	requiredCapabilities?: Capability[];
}

export interface PlanEstimatesSummary {
	items: PlanEstimate[];
	totalTokens?: number;
	totalWallTimeMs?: number;
	totalCost?: number;
}

export interface StructuredPlanProposal {
	id?: string;
	rationale: string;
	proposedDelta: StructuredPlanProposalDelta;
	estimates?: PlanEstimatesSummary;
}

export type ProposalValidationResult = { valid: true; errors: [] } | { valid: false; errors: string[] };

/**
 * Validates a structured plan proposal against runtime types, boundary rules, and constraints.
 * Rejection conditions:
 * - Empty criteria on milestones
 * - Invented source references not in PlanningRequest
 * - Cyclic work in milestone dependencies
 * - Capability expansion beyond allowedCapabilities
 * - Unbounded estimates (missing basis, invalid uncertainty, exceeding milestoneBudget)
 */
export function validatePlanProposal(
	proposal: StructuredPlanProposal,
	request: PlanningRequest,
): ProposalValidationResult {
	const errors: string[] = [];

	if (!proposal || typeof proposal !== "object") {
		return { valid: false, errors: ["Proposal must be a valid object"] };
	}

	if (!proposal.rationale || typeof proposal.rationale !== "string" || !proposal.rationale.trim()) {
		errors.push("Proposal rationale is required and must be a non-empty string");
	}

	if (!proposal.proposedDelta || typeof proposal.proposedDelta !== "object") {
		errors.push("Proposal proposedDelta is required and must be an object");
		return { valid: false, errors };
	}

	const delta = proposal.proposedDelta;

	// 1. Validate milestones and criteria
	const milestoneMap = new Map<string, Milestone>();
	if (request.existingMilestones) {
		for (const [id, m] of Object.entries(request.existingMilestones)) {
			milestoneMap.set(id, m);
		}
	}

	if (delta.milestones !== undefined) {
		if (!Array.isArray(delta.milestones)) {
			errors.push("proposedDelta.milestones must be an array if provided");
		} else {
			for (const m of delta.milestones) {
				if (!m || typeof m !== "object") {
					errors.push("Milestone must be an object");
					continue;
				}
				if (!m.id || typeof m.id !== "string" || !m.id.trim()) {
					errors.push("Milestone must have a valid non-empty id");
					continue;
				}
				const mId = m.id.trim();

				// Empty Criteria Check: each milestone must define at least one valid criterion
				if (!Array.isArray(m.criteria) || m.criteria.length === 0) {
					errors.push(
						`Milestone '${mId}' has empty criteria; every proposed milestone must define at least one verifiable criterion`,
					);
				} else {
					for (const c of m.criteria) {
						if (!c.id || typeof c.id !== "string" || !c.id.trim()) {
							errors.push(`Milestone '${mId}' contains a criterion missing an id`);
						}
						if (!c.statement || typeof c.statement !== "string" || !c.statement.trim()) {
							errors.push(`Criterion '${c.id || "unknown"}' in milestone '${mId}' has an empty statement`);
						}
						if (!c.evidenceClass || typeof c.evidenceClass !== "string") {
							errors.push(`Criterion '${c.id || "unknown"}' in milestone '${mId}' lacks an evidenceClass`);
						} else if (c.evidenceClass === "security-verification") {
							const secReq = c.securityRequirement ?? (c.specification?.securityRequirement as unknown);
							if (!secReq || typeof secReq !== "object") {
								errors.push(
									`Criterion '${c.id || "unknown"}' in milestone '${mId}' requires a securityRequirement object`,
								);
							}
						}
					}
				}

				milestoneMap.set(mId, m);
			}
		}
	}

	// 2. Invented Source References Check
	const validSourceIds = new Set(request.sourceReferences.map((s) => s.id));
	if (delta.sourceReferences !== undefined) {
		if (!Array.isArray(delta.sourceReferences)) {
			errors.push("proposedDelta.sourceReferences must be an array of source IDs");
		} else {
			for (const refId of delta.sourceReferences) {
				if (!validSourceIds.has(refId)) {
					errors.push(
						`Invented source reference '${refId}': reference was not registered in project source context`,
					);
				}
			}
		}
	}

	// Check any source references in milestone criteria specs
	if (delta.milestones) {
		for (const m of delta.milestones) {
			if (Array.isArray(m.criteria)) {
				for (const c of m.criteria) {
					const spec = c.specification;
					if (spec && typeof spec === "object" && "sourceId" in spec) {
						const sId = String(spec.sourceId);
						if (!validSourceIds.has(sId)) {
							errors.push(
								`Invented source reference '${sId}' referenced in criterion '${c.id}': reference was not registered in project source context`,
							);
						}
					}
				}
			}
		}
	}

	// 3. Cyclic Work Detection (Milestone dependencies)
	const adjList = new Map<string, string[]>();
	for (const [id, m] of milestoneMap.entries()) {
		adjList.set(id, m.dependencies ?? []);
	}

	// Verify all dependencies exist and check for cycles
	for (const [id, deps] of adjList.entries()) {
		for (const dep of deps) {
			if (!adjList.has(dep)) {
				errors.push(`Milestone '${id}' depends on non-existent milestone '${dep}'`);
			}
		}
	}

	const visited = new Set<string>();
	const inStack = new Set<string>();
	const cycleNodes: string[] = [];

	function detectCycle(node: string, path: string[]): boolean {
		visited.add(node);
		inStack.add(node);
		const deps = adjList.get(node) ?? [];

		for (const dep of deps) {
			if (!visited.has(dep)) {
				if (detectCycle(dep, [...path, dep])) {
					return true;
				}
			} else if (inStack.has(dep)) {
				cycleNodes.push(...path, dep);
				return true;
			}
		}

		inStack.delete(node);
		return false;
	}

	for (const id of adjList.keys()) {
		if (!visited.has(id)) {
			if (detectCycle(id, [id])) {
				errors.push(`Cyclic work detected in milestone dependencies: ${cycleNodes.join(" -> ")}`);
				break;
			}
		}
	}

	// 4. Capability Expansion Check
	if (request.allowedCapabilities !== undefined && delta.requiredCapabilities !== undefined) {
		const allowed = new Set(request.allowedCapabilities);
		for (const cap of delta.requiredCapabilities) {
			if (!allowed.has(cap)) {
				errors.push(`Capability expansion requested: '${cap}' is not granted by project capability policy`);
			}
		}
	}

	// 5. Unbounded Estimates Check
	if (proposal.estimates !== undefined) {
		if (typeof proposal.estimates !== "object") {
			errors.push("estimates must be an object if provided");
		} else {
			const { items, totalTokens, totalWallTimeMs, totalCost } = proposal.estimates;
			if (items !== undefined) {
				if (!Array.isArray(items)) {
					errors.push("estimates.items must be an array");
				} else {
					for (const item of items) {
						if (!item.basis || typeof item.basis !== "string" || !item.basis.trim()) {
							errors.push(`Estimate for milestone '${item.milestoneId ?? "global"}' lacks an explicit basis`);
						}
						if (!["low", "medium", "high"].includes(item.uncertainty)) {
							errors.push(
								`Estimate for milestone '${item.milestoneId ?? "global"}' has invalid uncertainty '${item.uncertainty}'; must be 'low', 'medium', or 'high'`,
							);
						}
					}
				}
			}

			// Check against milestone budget
			if (request.milestoneBudget) {
				const budget = request.milestoneBudget;
				if (budget.tokens !== undefined && totalTokens !== undefined && totalTokens > budget.tokens) {
					errors.push(`Estimated tokens (${totalTokens}) exceeds milestone budget tokens (${budget.tokens})`);
				}
				if (
					budget.wallTimeMs !== undefined &&
					totalWallTimeMs !== undefined &&
					totalWallTimeMs > budget.wallTimeMs
				) {
					errors.push(
						`Estimated wall time (${totalWallTimeMs}ms) exceeds milestone budget (${budget.wallTimeMs}ms)`,
					);
				}
				if (budget.amount !== undefined && totalCost !== undefined && totalCost > budget.amount) {
					errors.push(`Estimated cost (${totalCost}) exceeds milestone budget amount (${budget.amount})`);
				}
			}
		}
	}

	if (errors.length > 0) {
		return { valid: false, errors };
	}

	return { valid: true, errors: [] };
}

/**
 * Compiles a PlanningRequest from durable project state.
 */
export function compilePlanningRequest(
	project: ProjectSnapshot,
	options: CompilePlanningRequestOptions = {},
): PlanningRequest {
	const activeSources = Object.values(project.sources)
		.filter((s) => !s.revoked)
		.map((s) => ({
			id: s.id,
			uri: s.uri,
			digest: s.digest,
			accessScope: s.accessScope,
		}));

	const acceptedDecisions = Object.values(project.decisions)
		.filter((d) => d.action === "accepted")
		.map((d) => ({
			id: d.id,
			action: d.action,
			reason: d.reason,
		}));

	return {
		projectId: project.id,
		currentRevision: project.aggregateRevision,
		objective: project.objective,
		purpose: options.purpose,
		constraints: project.brief?.constraints ? [...project.brief.constraints] : [],
		nonGoals: project.brief?.nonGoals ? [...project.brief.nonGoals] : [],
		sourceReferences: activeSources,
		unresolvedAssumptions: project.brief?.unresolvedAssumptions ? [...project.brief.unresolvedAssumptions] : [],
		milestoneBudget: options.milestoneBudget,
		allowedCapabilities: options.allowedCapabilities,
		acceptedDecisions,
		existingMilestones: project.milestones,
	};
}

/**
 * Transforms and seals a validated StructuredPlanProposal into an immutable PlanProposal.
 */
export function compilePlanProposal(
	proposal: StructuredPlanProposal,
	request: PlanningRequest,
	proposer = "planner",
): PlanProposal {
	const validation = validatePlanProposal(proposal, request);
	if (!validation.valid) {
		throw new PlanningValidationError(
			`Cannot compile invalid plan proposal: ${validation.errors.join("; ")}`,
			validation.errors,
		);
	}

	const proposalId = proposal.id?.trim() || randomUUID();
	const estimates = proposal.estimates ? (proposal.estimates as unknown as Record<string, unknown>) : undefined;

	const delta: StructuredPlanProposalDelta = {
		...proposal.proposedDelta,
	};

	const candidate: PlanProposal = {
		id: proposalId,
		basedOnRevision: request.currentRevision,
		basedOnAcceptedPlanRevision: 0,
		proposedDelta: delta,
		rationale: proposal.rationale.trim(),
		proposer: proposer.trim(),
		payloadDigest: "",
		status: "proposed",
		createdAt: new Date().toISOString(),
		estimates,
	};

	candidate.payloadDigest = computeProposalPayloadDigest(candidate);
	return candidate;
}

export interface Planner {
	plan(request: PlanningRequest, context?: { feedback?: string[] }): Promise<StructuredPlanProposal>;
}

export interface DeterministicPlannerOptions {
	faults?: {
		simulateInventedSource?: boolean;
		simulateCycle?: boolean;
		simulateEmptyCriteria?: boolean;
		simulateCapabilityExpansion?: boolean;
		simulateUnboundedEstimate?: boolean;
		failUntilAttempt?: number;
	};
	customProposal?: StructuredPlanProposal;
}

/**
 * Deterministic test double and offline reference planner.
 * Adheres strictly to offline testing requirements (zero network/live tokens).
 */
export class DeterministicPlannerDouble implements Planner {
	private attempt = 0;
	private readonly options: DeterministicPlannerOptions;

	constructor(options: DeterministicPlannerOptions = {}) {
		this.options = options;
	}

	async plan(request: PlanningRequest, _context?: { feedback?: string[] }): Promise<StructuredPlanProposal> {
		this.attempt++;
		const faults = this.options.faults ?? {};

		if (faults.failUntilAttempt !== undefined && this.attempt < faults.failUntilAttempt) {
			return {
				rationale: "Failing attempt simulating transient planner fault",
				proposedDelta: {
					milestones: [
						{
							id: "m-fault",
							title: "Fault Milestone",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [], // Empty criteria will trigger validation failure
						},
					],
				},
			};
		}

		if (this.options.customProposal) {
			return this.options.customProposal;
		}

		// Check for simulated faults
		if (faults.simulateEmptyCriteria) {
			return {
				rationale: "Milestone with empty criteria",
				proposedDelta: {
					milestones: [
						{
							id: "m-empty",
							title: "Milestone with no criteria",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [],
						},
					],
				},
			};
		}

		if (faults.simulateInventedSource) {
			return {
				rationale: "Proposal citing invented source",
				proposedDelta: {
					sourceReferences: ["invented-source-999"],
					milestones: [
						{
							id: "m-invented",
							title: "Milestone using invented source",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-inv",
									version: 1,
									statement: "Verified with invented source",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			};
		}

		if (faults.simulateCycle) {
			return {
				rationale: "Proposal with cyclic dependencies",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: ["m2"],
							criteria: [
								{
									id: "c1",
									version: 1,
									statement: "Criterion 1",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
						{
							id: "m2",
							title: "Milestone 2",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: ["m1"],
							criteria: [
								{
									id: "c2",
									version: 1,
									statement: "Criterion 2",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			};
		}

		if (faults.simulateCapabilityExpansion) {
			return {
				rationale: "Proposal requesting ungranted network capability",
				proposedDelta: {
					requiredCapabilities: ["network.request"],
					milestones: [
						{
							id: "m-exp",
							title: "Milestone requesting network",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-exp",
									version: 1,
									statement: "Check network access",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
			};
		}

		if (faults.simulateUnboundedEstimate) {
			return {
				rationale: "Proposal with unbounded estimate",
				proposedDelta: {
					milestones: [
						{
							id: "m-unbounded",
							title: "Milestone with huge estimate",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [
								{
									id: "c-unb",
									version: 1,
									statement: "Verify unbounded work",
									evidenceClass: "functional-check",
									requiredAt: "completion",
								},
							],
						},
					],
				},
				estimates: {
					items: [
						{
							milestoneId: "m-unbounded",
							basis: "guessed without measurement",
							uncertainty: "high",
							tokens: 99999999,
						},
					],
					totalTokens: 99999999,
				},
			};
		}

		// Generate sound, rule-based compliant plan
		const citedSources = request.sourceReferences.map((s) => s.id);
		const investigationTasks: InvestigationTaskSuggestion[] = [];

		for (let i = 0; i < request.unresolvedAssumptions.length; i++) {
			const assumption = request.unresolvedAssumptions[i];
			investigationTasks.push({
				id: `inv-task-${i + 1}`,
				objective: `Investigate assumption: ${assumption}`,
				reason: "Unresolved assumption requires evidence before final implementation",
				relatedAssumption: assumption,
			});
		}

		const criteria: Criterion[] = [
			{
				id: "crit-impl-1",
				version: 1,
				statement: `Deliver core objective: ${request.objective}`,
				evidenceClass: "functional-check",
				requiredAt: "completion",
			},
		];

		const milestones: Milestone[] = [
			{
				id: "m-delivery",
				title: `Milestone: ${request.objective}`,
				acceptedScopeRevision: 0,
				lifecycle: "draft",
				dependencies: [],
				criteria,
			},
		];

		const estimates: PlanEstimatesSummary = {
			items: [
				{
					milestoneId: "m-delivery",
					basis: "historical deterministic baseline",
					uncertainty: "low",
					tokens: request.milestoneBudget?.tokens ? Math.floor(request.milestoneBudget.tokens / 2) : 1000,
					wallTimeMs: request.milestoneBudget?.wallTimeMs
						? Math.floor(request.milestoneBudget.wallTimeMs / 2)
						: 5000,
				},
			],
			totalTokens: request.milestoneBudget?.tokens ? Math.floor(request.milestoneBudget.tokens / 2) : 1000,
			totalWallTimeMs: request.milestoneBudget?.wallTimeMs
				? Math.floor(request.milestoneBudget.wallTimeMs / 2)
				: 5000,
		};

		return {
			rationale: `Plan derived from ${request.sourceReferences.length} sources and ${request.constraints.length} constraints.`,
			proposedDelta: {
				brief: {
					desiredOutcome: `Successfully verified: ${request.objective}`,
				},
				milestones,
				sourceReferences: citedSources,
				investigationTasks,
				assumptions: [...request.unresolvedAssumptions],
			},
			estimates,
		};
	}
}

export type PlanningExecutionResult =
	| { success: true; proposal: PlanProposal; attempts: number }
	| { success: false; errors: string[]; draft?: StructuredPlanProposal; attempts: number };

export interface ExecutePlanningOptions {
	maxRetries?: number;
	proposer?: string;
}

/**
 * Executes the planning loop with bounded retry policy.
 * Bounded retry: if the planner output fails validation, errors are fed back to retry.
 * If retries are exhausted, an editable draft and error list are returned.
 * In accordance with Plan 08 specification:
 * Schema failure produces an editable draft/error, NEVER an acceptance or state mutation.
 */
export async function executePlanning(
	planner: Planner,
	request: PlanningRequest,
	options: ExecutePlanningOptions = {},
): Promise<PlanningExecutionResult> {
	const maxRetries = options.maxRetries ?? 2;
	let lastDraft: StructuredPlanProposal | undefined;
	let lastErrors: string[] = [];
	let attempts = 0;

	while (attempts <= maxRetries) {
		attempts++;
		const draft = await planner.plan(request, {
			feedback: lastErrors.length > 0 ? lastErrors : undefined,
		});
		lastDraft = draft;

		const validation = validatePlanProposal(draft, request);
		if (validation.valid) {
			const proposal = compilePlanProposal(draft, request, options.proposer);
			return {
				success: true,
				proposal,
				attempts,
			};
		}

		lastErrors = validation.errors;
	}

	return {
		success: false,
		errors: lastErrors,
		draft: lastDraft,
		attempts,
	};
}
