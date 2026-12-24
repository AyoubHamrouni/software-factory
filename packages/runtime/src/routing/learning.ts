import { randomUUID } from "node:crypto";
import type { AttemptOutcomeLedgerEntry, CohortType, LearningProposal, TaskClass } from "./types.ts";

export interface CreateProposalInput {
	type: LearningProposal["type"];
	title: string;
	rationale: string;
	sourceEvidenceIds: string[];
	targetCohort: CohortType;
	targetTaskClass?: TaskClass;
	expectedImpact: string;
	rollbackPlan: {
		strategy: "immediate-revert" | "disable-feature";
		reason?: string;
	};
	proposedBy: string;
	state?: "draft" | "submitted";
}

export class GovernedLearningManager {
	private proposals = new Map<string, LearningProposal>();

	public createProposal(input: CreateProposalInput): LearningProposal {
		if (!input.sourceEvidenceIds || input.sourceEvidenceIds.length === 0) {
			throw new Error(
				"Learning proposals must be grounded in source evidence IDs from observed ledger data. Model suggestions carry zero authority.",
			);
		}

		const now = new Date().toISOString();
		const proposal: LearningProposal = {
			id: randomUUID(),
			type: input.type,
			title: input.title,
			rationale: input.rationale,
			sourceEvidenceIds: [...input.sourceEvidenceIds],
			state: input.state ?? "draft",
			targetCohort: input.targetCohort,
			targetTaskClass: input.targetTaskClass,
			expectedImpact: input.expectedImpact,
			rollbackPlan: { ...input.rollbackPlan },
			proposedBy: input.proposedBy,
			createdAt: now,
			updatedAt: now,
		};

		this.proposals.set(proposal.id, proposal);
		return { ...proposal };
	}

	public submitProposal(proposalId: string): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "draft") {
			throw new Error(`Cannot submit proposal '${proposalId}' from state '${proposal.state}'. Must be 'draft'.`);
		}
		proposal.state = "submitted";
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public approveProposal(proposalId: string, approvedBy: string): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "submitted") {
			throw new Error(
				`Cannot approve proposal '${proposalId}' from state '${proposal.state}'. Must be 'submitted'.`,
			);
		}
		proposal.state = "approved";
		proposal.approvedBy = approvedBy;
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public rejectProposal(proposalId: string, reason: string): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "draft" && proposal.state !== "submitted") {
			throw new Error(
				`Cannot reject proposal '${proposalId}' from state '${proposal.state}'. Must be 'draft' or 'submitted'.`,
			);
		}
		proposal.state = "rejected";
		proposal.rollbackPlan.reason = reason;
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public deployCanary(proposalId: string, canaryPercent = 10, targetTaskClass?: TaskClass): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "approved") {
			throw new Error(
				`Cannot deploy canary for proposal '${proposalId}' from state '${proposal.state}'. Must be 'approved'.`,
			);
		}
		proposal.state = "canary";
		proposal.canaryPercent = canaryPercent;
		if (targetTaskClass) {
			proposal.targetTaskClass = targetTaskClass;
		}
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public recordCanaryAttempt(
		proposalId: string,
		attempt: AttemptOutcomeLedgerEntry,
	): { rollbackTriggered: boolean; proposal: LearningProposal } {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "canary") {
			return { rollbackTriggered: false, proposal: { ...proposal } };
		}

		// Security/authority regressions trigger immediate rollback regardless of productivity
		if (attempt.policyViolations > 0) {
			const rolledBack = this.rollbackProposal(
				proposalId,
				`Immediate rollback: policy violation detected (${attempt.policyViolations} violation(s)) on attempt '${attempt.attemptId}'`,
			);
			return { rollbackTriggered: true, proposal: rolledBack };
		}

		return { rollbackTriggered: false, proposal: { ...proposal } };
	}

	public promoteProposal(proposalId: string): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "canary") {
			throw new Error(`Cannot promote proposal '${proposalId}' from state '${proposal.state}'. Must be 'canary'.`);
		}
		proposal.state = "promoted";
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public rollbackProposal(proposalId: string, reason: string): LearningProposal {
		const proposal = this.getRequiredProposal(proposalId);
		if (proposal.state !== "canary" && proposal.state !== "promoted" && proposal.state !== "approved") {
			throw new Error(
				`Cannot rollback proposal '${proposalId}' from state '${proposal.state}'. Must be 'approved', 'canary', or 'promoted'.`,
			);
		}
		proposal.state = "rolled-back";
		proposal.rollbackPlan.reason = reason;
		proposal.updatedAt = new Date().toISOString();
		return { ...proposal };
	}

	public getProposal(proposalId: string): LearningProposal | undefined {
		const proposal = this.proposals.get(proposalId);
		return proposal ? { ...proposal } : undefined;
	}

	public listProposals(filter?: {
		state?: LearningProposal["state"];
		type?: LearningProposal["type"];
	}): LearningProposal[] {
		return Array.from(this.proposals.values())
			.filter((p) => {
				if (filter?.state && p.state !== filter.state) return false;
				if (filter?.type && p.type !== filter.type) return false;
				return true;
			})
			.map((p) => ({ ...p }));
	}

	private getRequiredProposal(proposalId: string): LearningProposal {
		const proposal = this.proposals.get(proposalId);
		if (!proposal) {
			throw new Error(`Learning proposal with id '${proposalId}' not found`);
		}
		return proposal;
	}
}
