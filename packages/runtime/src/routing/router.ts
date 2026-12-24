import { createHash, randomUUID } from "node:crypto";
import type { ComparableOutcomeLedger } from "./ledger.ts";
import type { ExecutorCapabilityRegistry } from "./taxonomy.ts";
import type { CohortType, RoutingDecision, RoutingOptions, ScoredExecutorOption, TaskRequirements } from "./types.ts";

export class MeasuredRouter {
	private registry: ExecutorCapabilityRegistry;
	private ledger: ComparableOutcomeLedger;

	constructor(registry: ExecutorCapabilityRegistry, ledger: ComparableOutcomeLedger) {
		this.registry = registry;
		this.ledger = ledger;
	}

	public route(
		task: {
			taskId: string;
			requirements: TaskRequirements;
			cohort?: CohortType;
		},
		options?: RoutingOptions,
	): RoutingDecision {
		const rawMode = options?.mode ?? "recommendation";
		const normalizedMode: "recommendation" | "automatic" =
			rawMode === "automatic" || rawMode === "automatic-with-policy" ? "automatic" : "recommendation";

		const cohort: CohortType = options?.targetCohort ?? task.cohort ?? "production";

		// 1. Eligibility check (hard boundary)
		const { eligible, rejected } = this.registry.findEligible(task.requirements);

		// 2. Exclusions filter
		const excludedSet = new Set(options?.excludedExecutorIds ?? []);
		const activeEligible = eligible.filter((profile) => {
			if (excludedSet.has(profile.executorId)) {
				rejected.push({
					executorId: profile.executorId,
					reasons: ["Excluded by routing policy or owner override"],
				});
				return false;
			}
			return true;
		});

		// 3. Score eligible options
		const rankedOptions: ScoredExecutorOption[] = activeEligible.map((executor) => {
			const profile = this.ledger.getReliabilityProfile(executor.executorId, task.requirements.taskClass, cohort);

			if (profile && profile.sampleCount > 0) {
				const uncertainty = profile.confidenceInterval.upper - profile.confidenceInterval.lower;
				return {
					executorId: executor.executorId,
					score: profile.confidenceInterval.lower,
					rank: 0,
					reliability: profile,
					estimatedCost: profile.meanCost,
					estimatedLatencyMs: profile.meanWallTimeMs,
					recommendationReason: `Proven success rate of ${(profile.verifiedSuccessRate * 100).toFixed(1)}% (lower bound ${(profile.confidenceInterval.lower * 100).toFixed(1)}%) across ${profile.sampleCount} ${cohort} attempts`,
					uncertainty,
				};
			}

			return {
				executorId: executor.executorId,
				score: 0,
				rank: 0,
				reliability: null,
				estimatedCost: null,
				estimatedLatencyMs: 0,
				recommendationReason: `No historical ${cohort} samples for task class '${task.requirements.taskClass}' (uncalibrated candidate)`,
				uncertainty: 1.0,
			};
		});

		// 4. Rank options
		rankedOptions.sort((a, b) => {
			if (b.score !== a.score) {
				return b.score - a.score;
			}
			const samplesA = a.reliability?.sampleCount ?? 0;
			const samplesB = b.reliability?.sampleCount ?? 0;
			if (samplesB !== samplesA) {
				return samplesB - samplesA;
			}
			if (a.estimatedLatencyMs !== b.estimatedLatencyMs) {
				return a.estimatedLatencyMs - b.estimatedLatencyMs;
			}
			return a.executorId.localeCompare(b.executorId);
		});

		for (let i = 0; i < rankedOptions.length; i++) {
			rankedOptions[i].rank = i + 1;
		}

		// 5. Compute policy digest
		const policyPayload = {
			mode: normalizedMode,
			cohort,
			minSamples: options?.minSamplesForAutomatic ?? 5,
			minConfidence: options?.minConfidenceThreshold ?? 0.5,
			pinned: options?.pinnedExecutorId ?? null,
			excluded: options?.excludedExecutorIds ?? [],
			fallback: options?.fallbackExecutorId ?? null,
		};
		const policyDigest =
			options?.policyDigest ?? createHash("sha256").update(JSON.stringify(policyPayload)).digest("hex");

		// 6. Decide selectedExecutorId
		let selectedExecutorId: string | null = null;

		if (normalizedMode === "automatic") {
			if (rankedOptions.length === 0) {
				selectedExecutorId = null;
			} else if (options?.pinnedExecutorId) {
				const isPinnedEligible = rankedOptions.some((o) => o.executorId === options.pinnedExecutorId);
				if (isPinnedEligible) {
					selectedExecutorId = options.pinnedExecutorId;
				} else {
					// Pinned executor is ineligible; cannot bypass eligibility
					selectedExecutorId = null;
				}
			} else {
				const topOption = rankedOptions[0];
				const minSamples = options?.minSamplesForAutomatic ?? 5;
				const minConfidence = options?.minConfidenceThreshold ?? 0.5;

				const meetsSamples = (topOption.reliability?.sampleCount ?? 0) >= minSamples;
				const meetsConfidence = (topOption.reliability?.confidenceInterval.lower ?? 0) >= minConfidence;

				if (meetsSamples && meetsConfidence) {
					selectedExecutorId = topOption.executorId;
				} else if (
					options?.fallbackExecutorId &&
					rankedOptions.some((o) => o.executorId === options.fallbackExecutorId)
				) {
					selectedExecutorId = options.fallbackExecutorId;
				} else {
					selectedExecutorId = null;
				}
			}
		}

		return {
			decisionId: randomUUID(),
			taskId: task.taskId,
			taskClass: task.requirements.taskClass,
			mode: normalizedMode,
			selectedExecutorId,
			rankedOptions,
			rejectedExecutors: rejected,
			policyDigest,
			createdAt: new Date().toISOString(),
		};
	}
}
