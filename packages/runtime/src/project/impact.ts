import type { VerificationRun } from "../verification/types.ts";
import { collectCitedSourceIds } from "./proposal-digest.ts";
import { ValidationError } from "./service.ts";
import type { Criterion, Milestone, ProjectSnapshot } from "./types.ts";

export interface MilestoneWorkDiff {
	added: Milestone[];
	kept: Milestone[];
	modified: Array<{
		id: string;
		title: string;
		changes: string[];
	}>;
	dropped: Array<{
		id: string;
		title: string;
		disposition: "dropped" | "cancelled";
	}>;
}

export interface CriterionDiffItem {
	id: string;
	oldVersion?: number;
	newVersion?: number;
	statementChanged: boolean;
	evidenceClassChanged: boolean;
	oldStatement?: string;
	newStatement?: string;
}

export interface CriteriaDiff {
	added: Criterion[];
	modified: CriterionDiffItem[];
	removed: Criterion[];
	unmodified: Criterion[];
}

export interface EvidenceInvalidation {
	criterionId: string;
	milestoneId?: string;
	reason: string;
	affectedPriorRuns: number;
}

export interface BudgetDiff {
	currentTokens?: number;
	proposedTokens?: number;
	tokensDelta?: number;
	currentWallTimeMs?: number;
	proposedWallTimeMs?: number;
	wallTimeDelta?: number;
	currentCost?: number;
	proposedCost?: number;
	costDelta?: number;
}

export interface TaskImpact {
	taskId: string;
	milestoneId?: string;
	disposition: "kept" | "dropped" | "superseded";
	reason: string;
}

export interface RevisionImpactPreview {
	proposalId: string;
	projectId: string;
	basedOnRevision: number;
	currentRevision: number;
	proposalPayloadDigest: string;
	proposalEligible: boolean;
	revokedSourceIds: string[];
	workDiff: MilestoneWorkDiff;
	criteriaDiff: CriteriaDiff;
	evidenceInvalidations: EvidenceInvalidation[];
	taskImpacts: TaskImpact[];
	coverageWarnings: string[];
	budgetDiff: BudgetDiff;
	deterministicImpact: string[];
	uncertainImpact: string[];
}

export interface PreviewRevisionOptions {
	verificationRuns?: VerificationRun[];
}

/**
 * Derives added/changed/removed work, affected criteria, task dispositions,
 * evidence invalidations, and budget implications for a proposal.
 * Pure deterministic relationship traversal.
 */
export function previewRevision(
	project: ProjectSnapshot,
	proposalId: string,
	options: PreviewRevisionOptions = {},
): RevisionImpactPreview {
	const proposal = project.proposals[proposalId];
	if (!proposal) {
		throw new ValidationError(`Proposal '${proposalId}' not found in project '${project.id}'`);
	}

	const delta = proposal.proposedDelta;
	const existingMilestones = project.milestones;
	const proposedMilestones = delta.milestones ?? [];
	const removedMilestoneIds = new Set(delta.removedMilestoneIds ?? []);

	// 1. Analyze Milestone Work Diff
	const addedMilestones: Milestone[] = [];
	const keptMilestones: Milestone[] = [];
	const modifiedMilestones: Array<{ id: string; title: string; changes: string[] }> = [];
	const droppedMilestones: Array<{ id: string; title: string; disposition: "dropped" | "cancelled" }> = [];

	const proposedMilestoneIds = new Set<string>();

	for (const pm of proposedMilestones) {
		proposedMilestoneIds.add(pm.id);
		const existing = existingMilestones[pm.id];
		if (!existing) {
			addedMilestones.push(pm);
		} else {
			const changes: string[] = [];
			if (existing.title !== pm.title) {
				changes.push(`Title changed: '${existing.title}' -> '${pm.title}'`);
			}
			if (JSON.stringify(existing.dependencies ?? []) !== JSON.stringify(pm.dependencies ?? [])) {
				changes.push("Dependencies modified");
			}
			if (JSON.stringify(existing.criteria) !== JSON.stringify(pm.criteria)) {
				changes.push("Criteria modified");
			}
			if (JSON.stringify(existing.budgetAllocation) !== JSON.stringify(pm.budgetAllocation)) {
				changes.push("Budget allocation modified");
			}

			if (changes.length > 0) {
				modifiedMilestones.push({ id: pm.id, title: pm.title, changes });
			} else {
				keptMilestones.push(pm);
			}
		}
	}

	for (const [emId, em] of Object.entries(existingMilestones)) {
		if (removedMilestoneIds.has(emId) || (!proposedMilestoneIds.has(emId) && proposedMilestones.length > 0)) {
			droppedMilestones.push({
				id: emId,
				title: em.title,
				disposition: "dropped",
			});
		}
	}

	// 2. Analyze Criteria Diff
	const existingCriteriaMap = new Map<string, { criterion: Criterion; milestoneId: string }>();
	for (const [mId, m] of Object.entries(existingMilestones)) {
		for (const c of m.criteria) {
			existingCriteriaMap.set(c.id, { criterion: c, milestoneId: mId });
		}
	}

	const proposedCriteriaMap = new Map<string, { criterion: Criterion; milestoneId: string }>();
	for (const m of proposedMilestones) {
		for (const c of m.criteria) {
			proposedCriteriaMap.set(c.id, { criterion: c, milestoneId: m.id });
		}
	}
	if (delta.criteria) {
		for (const c of delta.criteria) {
			if (!proposedCriteriaMap.has(c.id)) {
				proposedCriteriaMap.set(c.id, { criterion: c, milestoneId: "unassigned" });
			}
		}
	}

	const removedCriterionIds = new Set(delta.removedCriterionIds ?? []);

	const addedCriteria: Criterion[] = [];
	const modifiedCriteria: CriterionDiffItem[] = [];
	const removedCriteria: Criterion[] = [];
	const unmodifiedCriteria: Criterion[] = [];

	for (const [cId, { criterion: pc }] of proposedCriteriaMap.entries()) {
		const existingEntry = existingCriteriaMap.get(cId);
		if (!existingEntry) {
			addedCriteria.push(pc);
		} else {
			const ec = existingEntry.criterion;
			const versionChanged = ec.version !== pc.version;
			const statementChanged = ec.statement !== pc.statement;
			const evidenceClassChanged = ec.evidenceClass !== pc.evidenceClass;

			if (versionChanged || statementChanged || evidenceClassChanged) {
				modifiedCriteria.push({
					id: cId,
					oldVersion: ec.version,
					newVersion: pc.version,
					statementChanged,
					evidenceClassChanged,
					oldStatement: ec.statement,
					newStatement: pc.statement,
				});
			} else {
				unmodifiedCriteria.push(pc);
			}
		}
	}

	for (const [cId, { criterion: ec }] of existingCriteriaMap.entries()) {
		if (removedCriterionIds.has(cId) || !proposedCriteriaMap.has(cId)) {
			removedCriteria.push(ec);
		}
	}

	// 3. Determine Evidence Invalidations
	const evidenceInvalidations: EvidenceInvalidation[] = [];
	const runs = options.verificationRuns ?? [];

	for (const mod of modifiedCriteria) {
		const priorRuns = runs.filter((r) => r.request.criterionId === mod.id);
		let reason = `Criterion version changed from v${mod.oldVersion} to v${mod.newVersion}`;
		if (mod.statementChanged) {
			reason = `Criterion specification statement updated in v${mod.newVersion}`;
		}
		evidenceInvalidations.push({
			criterionId: mod.id,
			milestoneId: existingCriteriaMap.get(mod.id)?.milestoneId,
			reason,
			affectedPriorRuns: priorRuns.length,
		});
	}

	for (const rem of removedCriteria) {
		const priorRuns = runs.filter((r) => r.request.criterionId === rem.id);
		evidenceInvalidations.push({
			criterionId: rem.id,
			milestoneId: existingCriteriaMap.get(rem.id)?.milestoneId,
			reason: "Criterion removed in proposed revision",
			affectedPriorRuns: priorRuns.length,
		});
	}

	const droppedMilestoneIdSet = new Set(droppedMilestones.map((d) => d.id));
	for (const [cId, entry] of existingCriteriaMap.entries()) {
		if (droppedMilestoneIdSet.has(entry.milestoneId)) {
			if (!evidenceInvalidations.some((e) => e.criterionId === cId)) {
				const priorRuns = runs.filter((r) => r.request.criterionId === cId);
				evidenceInvalidations.push({
					criterionId: cId,
					milestoneId: entry.milestoneId,
					reason: `Parent milestone '${entry.milestoneId}' dropped from scope`,
					affectedPriorRuns: priorRuns.length,
				});
			}
		}
	}

	// 4. Determine Task Impacts (Dropping work requires explicit disposition, no task erasure)
	const taskImpacts: TaskImpact[] = [];
	for (const taskLink of Object.values(project.taskLinks)) {
		if (taskLink.milestoneId && droppedMilestoneIdSet.has(taskLink.milestoneId)) {
			taskImpacts.push({
				taskId: taskLink.taskId,
				milestoneId: taskLink.milestoneId,
				disposition: "dropped",
				reason: `Parent milestone '${taskLink.milestoneId}' dropped in revision; task retained in historical audit log`,
			});
		} else if (taskLink.milestoneId && modifiedMilestones.some((m) => m.id === taskLink.milestoneId)) {
			taskImpacts.push({
				taskId: taskLink.taskId,
				milestoneId: taskLink.milestoneId,
				disposition: "kept",
				reason: `Parent milestone '${taskLink.milestoneId}' modified; work and prior verification runs preserved`,
			});
		}
	}

	// 5. Coverage Warnings
	const coverageWarnings: string[] = [];

	// 08.5: source revocation invalidates proposal eligibility. Surface revoked
	// cited sources explicitly so reviewers and acceptRevision agree.
	const revokedIds = new Set(
		Object.values(project.sources)
			.filter((s) => s.revoked)
			.map((s) => s.id),
	);
	const revokedSourceIds = collectCitedSourceIds(delta).filter((id) => revokedIds.has(id));
	const proposalEligible = revokedSourceIds.length === 0;
	for (const revokedId of revokedSourceIds) {
		coverageWarnings.push(
			`Proposal cites revoked source '${revokedId}': proposal is ineligible for acceptance until the source is restored or the proposal is revised`,
		);
	}
	const allMilestoneIds = new Set<string>();
	for (const m of proposedMilestones) {
		allMilestoneIds.add(m.id);
	}
	for (const m of keptMilestones) {
		allMilestoneIds.add(m.id);
	}

	for (const m of proposedMilestones) {
		for (const dep of m.dependencies ?? []) {
			if (!allMilestoneIds.has(dep)) {
				coverageWarnings.push(
					`Milestone '${m.id}' has dependency on '${dep}' which is not in proposed active scope`,
				);
			}
		}
	}

	if (project.brief?.unresolvedAssumptions && project.brief.unresolvedAssumptions.length > 0) {
		const structuredDelta = delta as unknown as { assumptions?: string[]; investigationTasks?: unknown[] };
		const handledAssumptions = new Set(structuredDelta.assumptions ?? []);
		for (const assumption of project.brief.unresolvedAssumptions) {
			if (!handledAssumptions.has(assumption)) {
				coverageWarnings.push(`Unresolved assumption '${assumption}' not addressed by proposal`);
			}
		}
	}

	// 6. Budget Diff
	let currentTokens = 0;
	let currentWallTimeMs = 0;
	let currentCost = 0;
	for (const m of Object.values(existingMilestones)) {
		if (m.budgetAllocation) {
			currentTokens += m.budgetAllocation.tokens ?? 0;
			currentWallTimeMs += m.budgetAllocation.wallTimeMs ?? 0;
			currentCost += m.budgetAllocation.amount ?? 0;
		}
	}

	let proposedTokens = 0;
	let proposedWallTimeMs = 0;
	let proposedCost = 0;
	for (const m of proposedMilestones) {
		if (m.budgetAllocation) {
			proposedTokens += m.budgetAllocation.tokens ?? 0;
			proposedWallTimeMs += m.budgetAllocation.wallTimeMs ?? 0;
			proposedCost += m.budgetAllocation.amount ?? 0;
		}
	}

	const estimatesSummary = proposal.estimates as
		| {
				totalTokens?: number;
				totalWallTimeMs?: number;
				totalCost?: number;
		  }
		| undefined;
	if (estimatesSummary) {
		if (estimatesSummary.totalTokens !== undefined) proposedTokens = estimatesSummary.totalTokens;
		if (estimatesSummary.totalWallTimeMs !== undefined) proposedWallTimeMs = estimatesSummary.totalWallTimeMs;
		if (estimatesSummary.totalCost !== undefined) proposedCost = estimatesSummary.totalCost;
	}

	const budgetDiff: BudgetDiff = {
		currentTokens,
		proposedTokens,
		tokensDelta: proposedTokens - currentTokens,
		currentWallTimeMs,
		proposedWallTimeMs,
		wallTimeDelta: proposedWallTimeMs - currentWallTimeMs,
		currentCost,
		proposedCost,
		costDelta: proposedCost - currentCost,
	};

	// 7. Deterministic vs Uncertain Impacts
	const deterministicImpact: string[] = [
		`Milestones: +${addedMilestones.length}, ~${modifiedMilestones.length}, -${droppedMilestones.length}, =${keptMilestones.length}`,
		`Criteria: +${addedCriteria.length}, ~${modifiedCriteria.length}, -${removedCriteria.length}, =${unmodifiedCriteria.length}`,
		`Evidence invalidations: ${evidenceInvalidations.length} criteria requiring re-verification`,
		`Affected tasks: ${taskImpacts.length} tasks subject to scope update`,
	];

	const structuredDelta = delta as unknown as {
		alternatives?: string[];
		investigationTasks?: Array<{ objective: string }>;
	};
	const uncertainImpact: string[] = [];
	if (structuredDelta.alternatives) {
		for (const alt of structuredDelta.alternatives) {
			uncertainImpact.push(`Alternative scope: ${alt}`);
		}
	}
	if (structuredDelta.investigationTasks) {
		for (const inv of structuredDelta.investigationTasks) {
			uncertainImpact.push(`Investigation task: ${inv.objective}`);
		}
	}

	return {
		proposalId,
		projectId: project.id,
		basedOnRevision: proposal.basedOnRevision,
		currentRevision: project.aggregateRevision,
		proposalPayloadDigest: proposal.payloadDigest,
		proposalEligible,
		revokedSourceIds,
		workDiff: {
			added: addedMilestones,
			kept: keptMilestones,
			modified: modifiedMilestones,
			dropped: droppedMilestones,
		},
		criteriaDiff: {
			added: addedCriteria,
			modified: modifiedCriteria,
			removed: removedCriteria,
			unmodified: unmodifiedCriteria,
		},
		evidenceInvalidations,
		taskImpacts,
		coverageWarnings,
		budgetDiff,
		deterministicImpact,
		uncertainImpact,
	};
}
