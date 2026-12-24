import { uuidv7 } from "@engineering-runtime/providers";
import {
	type Capability,
	compilePlanningRequest,
	DeterministicPlannerDouble,
	executePlanning,
	type InvestigationTaskSuggestion,
	type MilestoneBudget,
	type PlanEstimatesSummary,
	type Planner,
	type PlanProposal,
	ProjectNotFoundError,
	type ProjectSnapshot,
	type StructuredPlanProposalDelta,
	ValidationError,
} from "@engineering-runtime/runtime";
import { openProjectService, type ProjectCommandResult, resolveLocalActor } from "./project-sdk.ts";

export interface PlanProjectOptions {
	planner?: Planner;
	purpose?: string;
	budgetTokens?: number;
	budgetWallTimeMs?: number;
	budgetAmount?: number;
	allowedCapabilities?: Capability[];
	propose?: boolean;
	expectedRevision?: number;
	commandId?: string;
	actor?: string;
	databasePath?: string;
	agentDir?: string;
}

export interface ProposedVsAcceptedAnalysis {
	proposedOutcome?: string;
	acceptedOutcome?: string;
	proposedMilestonesCount: number;
	acceptedMilestonesCount: number;
	newMilestoneTitles: string[];
	modifiedMilestoneTitles: string[];
	removedMilestoneIds: string[];
}

export interface PlanningReport {
	projectId: string;
	currentRevision: number;
	objective: string;
	proposal: PlanProposal;
	proposedVsAccepted: ProposedVsAcceptedAnalysis;
	investigationTasks: InvestigationTaskSuggestion[];
	alternatives: string[];
	assumptions: string[];
	estimates?: PlanEstimatesSummary;
	commandResult?: ProjectCommandResult<PlanProposal>;
}

/**
 * Derives a structured comparison between proposed facts and currently accepted project state.
 */
function analyzeProposedVsAccepted(
	delta: StructuredPlanProposalDelta,
	project: ProjectSnapshot,
): ProposedVsAcceptedAnalysis {
	const acceptedOutcome = project.brief?.desiredOutcome;
	const proposedOutcome = delta.brief?.desiredOutcome;

	const existingMilestones = project.milestones;
	const proposedMilestones = delta.milestones ?? [];

	const newMilestoneTitles: string[] = [];
	const modifiedMilestoneTitles: string[] = [];

	for (const m of proposedMilestones) {
		if (existingMilestones[m.id]) {
			modifiedMilestoneTitles.push(`${m.title} (${m.id})`);
		} else {
			newMilestoneTitles.push(`${m.title} (${m.id})`);
		}
	}

	return {
		proposedOutcome,
		acceptedOutcome,
		proposedMilestonesCount: proposedMilestones.length,
		acceptedMilestonesCount: Object.keys(existingMilestones).length,
		newMilestoneTitles,
		modifiedMilestoneTitles,
		removedMilestoneIds: delta.removedMilestoneIds ?? [],
	};
}

/**
 * Plans a project proposal given registered sources, constraints, and intent.
 * Purely read-only planning against workspace: does not touch files or commit code.
 * If options.propose is true, atomically submits the verified proposal via CAS.
 */
export async function planProject(projectId: string, options: PlanProjectOptions = {}): Promise<PlanningReport> {
	if (!projectId || !projectId.trim()) {
		throw new ValidationError("projectId is required and must be a non-empty string");
	}

	const service = await openProjectService(options);
	try {
		const project = await service.getProject(projectId.trim());
		if (!project) {
			throw new ProjectNotFoundError(`Project '${projectId.trim()}' not found`);
		}

		let milestoneBudget: MilestoneBudget | undefined;
		if (
			options.budgetTokens !== undefined ||
			options.budgetWallTimeMs !== undefined ||
			options.budgetAmount !== undefined
		) {
			milestoneBudget = {
				tokens: options.budgetTokens,
				wallTimeMs: options.budgetWallTimeMs,
				amount: options.budgetAmount,
			};
		}

		const planningRequest = compilePlanningRequest(project, {
			purpose: options.purpose,
			milestoneBudget,
			allowedCapabilities: options.allowedCapabilities,
		});

		const planner = options.planner ?? new DeterministicPlannerDouble();
		const planResult = await executePlanning(planner, planningRequest, {
			proposer: options.actor ?? resolveLocalActor(),
		});

		if (!planResult.success) {
			throw new ValidationError(`Planning failed validation: ${planResult.errors.join("; ")}`);
		}

		const proposal = planResult.proposal;
		const delta = proposal.proposedDelta as StructuredPlanProposalDelta;

		const proposedVsAccepted = analyzeProposedVsAccepted(delta, project);
		const investigationTasks = delta.investigationTasks ?? [];
		const alternatives = delta.alternatives ?? [];
		const assumptions = delta.assumptions ?? [];
		const estimates = proposal.estimates as PlanEstimatesSummary | undefined;

		let commandResult: ProjectCommandResult<PlanProposal> | undefined;

		if (options.propose) {
			const expectedRev = options.expectedRevision ?? project.aggregateRevision;
			const commandId = options.commandId?.trim() || uuidv7();
			const actor = options.actor?.trim() || resolveLocalActor();

			commandResult = await service.proposeRevision({
				commandId,
				expectedRevision: expectedRev,
				actor,
				projectId: project.id,
				input: {
					id: proposal.id,
					basedOnRevision: proposal.basedOnRevision,
					basedOnAcceptedPlanRevision: proposal.basedOnAcceptedPlanRevision,
					rationale: proposal.rationale,
					proposedDelta: proposal.proposedDelta,
					estimates: proposal.estimates,
				},
			});
		}

		return {
			projectId: project.id,
			currentRevision: project.aggregateRevision,
			objective: project.objective,
			proposal,
			proposedVsAccepted,
			investigationTasks,
			alternatives,
			assumptions,
			estimates,
			commandResult,
		};
	} finally {
		service.close();
	}
}
