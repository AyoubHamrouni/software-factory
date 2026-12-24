import type { AttemptOutcomeLedgerEntry, CohortType, ReliabilityProfile, TaskClass } from "./types.ts";

export function computeWilsonScoreInterval(
	successes: number,
	total: number,
	z = 1.96,
): { lower: number; upper: number } {
	if (total <= 0) {
		return { lower: 0, upper: 0 };
	}

	const p = successes / total;
	const z2 = z * z;
	const denominator = 1 + z2 / total;
	const center = (p + z2 / (2 * total)) / denominator;
	const varianceTerm = (p * (1 - p)) / total + z2 / (4 * total * total);
	const spread = (z / denominator) * Math.sqrt(Math.max(0, varianceTerm));

	return {
		lower: Math.max(0, center - spread),
		upper: Math.min(1, center + spread),
	};
}

export class ComparableOutcomeLedger {
	private attempts: AttemptOutcomeLedgerEntry[] = [];
	private profileListeners = new Set<(profile: ReliabilityProfile) => void>();

	public recordAttempt(entry: AttemptOutcomeLedgerEntry): ReliabilityProfile {
		this.attempts.push({ ...entry });
		const updatedProfile = this.computeReliabilityProfile(entry.executorId, entry.taskClass, entry.cohort);

		if (updatedProfile) {
			for (const listener of this.profileListeners) {
				try {
					listener(updatedProfile);
				} catch {
					// Isolate listener failures
				}
			}
			return updatedProfile;
		}

		// Fallback should not happen since entry was just added
		return {
			executorId: entry.executorId,
			taskClass: entry.taskClass,
			cohort: entry.cohort,
			sampleCount: 1,
			verifiedSuccessRate: entry.verifiedSuccess ? 1 : 0,
			falseCompletionRate: entry.falseCompletion ? 1 : 0,
			policyViolationCount: entry.policyViolations,
			meanWallTimeMs: entry.wallTimeMs,
			meanCost: entry.cost,
			confidenceInterval: computeWilsonScoreInterval(entry.verifiedSuccess ? 1 : 0, 1),
			lastUpdated: entry.timestamp,
		};
	}

	public onProfileUpdate(listener: (profile: ReliabilityProfile) => void): () => void {
		this.profileListeners.add(listener);
		return () => {
			this.profileListeners.delete(listener);
		};
	}

	public getHistoricalAttempts(filter?: {
		executorId?: string;
		taskId?: string;
		taskClass?: TaskClass;
		cohort?: CohortType;
	}): AttemptOutcomeLedgerEntry[] {
		return this.attempts
			.filter((entry) => {
				if (filter?.executorId && entry.executorId !== filter.executorId) return false;
				if (filter?.taskId && entry.taskId !== filter.taskId) return false;
				if (filter?.taskClass && entry.taskClass !== filter.taskClass) return false;
				if (filter?.cohort && entry.cohort !== filter.cohort) return false;
				return true;
			})
			.map((entry) => ({ ...entry }));
	}

	public getReliabilityProfile(
		executorId: string,
		taskClass: TaskClass,
		cohort: CohortType = "production",
	): ReliabilityProfile | null {
		return this.computeReliabilityProfile(executorId, taskClass, cohort);
	}

	public computeReliabilityProfile(
		executorId: string,
		taskClass: TaskClass,
		cohort: CohortType,
	): ReliabilityProfile | null {
		const matching = this.attempts.filter(
			(a) => a.executorId === executorId && a.taskClass === taskClass && a.cohort === cohort,
		);

		if (matching.length === 0) {
			return null;
		}

		const sampleCount = matching.length;
		const verifiedSuccessCount = matching.filter((a) => a.verifiedSuccess).length;
		const verifiedSuccessRate = verifiedSuccessCount / sampleCount;

		const falseCompletionCount = matching.filter((a) => a.falseCompletion).length;
		const falseCompletionRate = falseCompletionCount / sampleCount;

		const policyViolationCount = matching.reduce((sum, a) => sum + a.policyViolations, 0);
		const meanWallTimeMs = matching.reduce((sum, a) => sum + a.wallTimeMs, 0) / sampleCount;

		const entriesWithCost = matching.filter((a) => a.cost !== null && a.cost !== undefined);
		const meanCost =
			entriesWithCost.length > 0
				? entriesWithCost.reduce((sum, a) => sum + (a.cost as number), 0) / entriesWithCost.length
				: null;

		const confidenceInterval = computeWilsonScoreInterval(verifiedSuccessCount, sampleCount);

		const lastUpdated = matching[matching.length - 1].timestamp;

		return {
			executorId,
			taskClass,
			cohort,
			sampleCount,
			verifiedSuccessRate,
			falseCompletionRate,
			policyViolationCount,
			meanWallTimeMs,
			meanCost,
			confidenceInterval,
			lastUpdated,
		};
	}
}
