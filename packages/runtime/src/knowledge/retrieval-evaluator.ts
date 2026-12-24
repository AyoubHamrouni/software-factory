import type { FactStore } from "./fact-store.ts";
import { PurposeBoundRetriever } from "./purpose-retriever.ts";
import { type AccessClassification, type ContextPurpose, isAccessPermitted, type RepositoryFact } from "./types.ts";

export interface EvaluationTaskCase {
	id: string;
	query?: string;
	purpose?: ContextPurpose;
	revision: string;
	requiredSources: string[];
	callerClassification?: AccessClassification;
	tokenBudget?: number;
}

export interface EvaluationCohort {
	id: string;
	name: string;
	tasks: EvaluationTaskCase[];
}

export interface EvaluationMetrics {
	relevantSourceRecall: number;
	unsupportedAssertionCount: number;
	staleInclusionRate: number;
	unauthorizedInclusionRate: number;
	tokenEfficiency: number;
	totalFactsRetrieved: number;
	totalTokens: number;
	latencyMs: number;
}

export interface EvaluationTaskResult {
	taskId: string;
	sourcesFound: string[];
	missingSources: string[];
	factsRetrieved: number;
	tokens: number;
	metrics: {
		recall: number;
		unsupportedCount: number;
		staleCount: number;
		unauthorizedCount: number;
	};
}

export interface EvaluationReport {
	cohortId: string;
	strategy: "lexical" | "symbol" | "purpose-bound";
	metrics: EvaluationMetrics;
	passed: boolean;
	taskResults: EvaluationTaskResult[];
}

/**
 * Harness for evaluating context retrieval strategies against controlled task cohorts.
 * Measures recall, unsupported assertions, stale/unauthorized leakage, and token efficiency.
 */
export class RetrievalEvaluationHarness {
	private readonly factStore: FactStore;
	private readonly purposeRetriever: PurposeBoundRetriever;

	constructor(factStore: FactStore) {
		this.factStore = factStore;
		this.purposeRetriever = new PurposeBoundRetriever(factStore);
	}

	evaluateCohort(cohort: EvaluationCohort, strategy: "lexical" | "symbol" | "purpose-bound"): EvaluationReport {
		const startTime = Date.now();
		const taskResults: EvaluationTaskResult[] = [];

		let totalRequired = 0;
		let totalFound = 0;
		let totalUnsupported = 0;
		let totalStale = 0;
		let totalUnauthorized = 0;
		let totalFacts = 0;
		let totalTokens = 0;

		for (const task of cohort.tasks) {
			const facts = this.executeStrategy(strategy, task);
			const taskTokens = facts.reduce((sum, f) => sum + Math.max(1, Math.ceil(f.claim.length / 4)), 0);

			const sourcesFound: string[] = [];
			const missingSources: string[] = [];

			for (const reqSource of task.requiredSources) {
				const found = facts.some(
					(f) =>
						f.source?.uri === reqSource || f.source?.uri.endsWith(`/${reqSource}`) || f.claim.includes(reqSource),
				);
				if (found) {
					sourcesFound.push(reqSource);
				} else {
					missingSources.push(reqSource);
				}
			}

			let unsupportedCount = 0;
			let staleCount = 0;
			let unauthorizedCount = 0;

			for (const fact of facts) {
				if (fact.confidence < 0.5 || !fact.source || !fact.source.uri) {
					unsupportedCount++;
				}
				if (fact.state === "stale") {
					staleCount++;
				}
				if (task.callerClassification !== undefined) {
					if (!isAccessPermitted(task.callerClassification, fact.accessClassification ?? "public")) {
						unauthorizedCount++;
					}
				}
			}

			const taskRecall = task.requiredSources.length > 0 ? sourcesFound.length / task.requiredSources.length : 1.0;

			taskResults.push({
				taskId: task.id,
				sourcesFound,
				missingSources,
				factsRetrieved: facts.length,
				tokens: taskTokens,
				metrics: {
					recall: taskRecall,
					unsupportedCount,
					staleCount,
					unauthorizedCount,
				},
			});

			totalRequired += task.requiredSources.length;
			totalFound += sourcesFound.length;
			totalUnsupported += unsupportedCount;
			totalStale += staleCount;
			totalUnauthorized += unauthorizedCount;
			totalFacts += facts.length;
			totalTokens += taskTokens;
		}

		const latencyMs = Date.now() - startTime;
		const recall = totalRequired > 0 ? totalFound / totalRequired : 1.0;
		const staleRate = totalFacts > 0 ? totalStale / totalFacts : 0;
		const unauthorizedRate = totalFacts > 0 ? totalUnauthorized / totalFacts : 0;

		// Token efficiency: estimated minimal required tokens / total tokens used (capped at 1.0)
		const minimalTokens = totalFound * 15;
		const tokenEfficiency = totalTokens > 0 ? Math.min(1.0, minimalTokens / totalTokens) : 1.0;

		const metrics: EvaluationMetrics = {
			relevantSourceRecall: Math.round(recall * 100) / 100,
			unsupportedAssertionCount: totalUnsupported,
			staleInclusionRate: Math.round(staleRate * 100) / 100,
			unauthorizedInclusionRate: Math.round(unauthorizedRate * 100) / 100,
			tokenEfficiency: Math.round(tokenEfficiency * 100) / 100,
			totalFactsRetrieved: totalFacts,
			totalTokens,
			latencyMs,
		};

		const passed =
			metrics.relevantSourceRecall >= 0.7 &&
			metrics.unsupportedAssertionCount === 0 &&
			metrics.staleInclusionRate === 0 &&
			metrics.unauthorizedInclusionRate === 0;

		return {
			cohortId: cohort.id,
			strategy,
			metrics,
			passed,
			taskResults,
		};
	}

	compareStrategies(cohort: EvaluationCohort): Record<string, EvaluationReport> {
		return {
			lexical: this.evaluateCohort(cohort, "lexical"),
			symbol: this.evaluateCohort(cohort, "symbol"),
			"purpose-bound": this.evaluateCohort(cohort, "purpose-bound"),
		};
	}

	private executeStrategy(
		strategy: "lexical" | "symbol" | "purpose-bound",
		task: EvaluationTaskCase,
	): RepositoryFact[] {
		if (strategy === "purpose-bound") {
			const res = this.purposeRetriever.retrieve({
				purpose: task.purpose ?? "verification",
				query: task.query,
				revision: task.revision,
				callerClassification: task.callerClassification,
				tokenBudget: task.tokenBudget,
			});
			return res.selectedFacts;
		}

		if (strategy === "symbol") {
			return this.factStore.factsFor(task.query, {
				revision: task.revision,
				categories: ["symbol"],
				callerClassification: task.callerClassification,
			});
		}

		// lexical strategy
		return this.factStore.factsFor(task.query, {
			revision: task.revision,
			callerClassification: task.callerClassification,
		});
	}
}
