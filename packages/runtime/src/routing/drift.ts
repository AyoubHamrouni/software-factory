import { randomUUID } from "node:crypto";
import type { ComparableOutcomeLedger } from "./ledger.ts";
import type { ExecutorCapabilityRegistry } from "./taxonomy.ts";
import type { DriftAlert } from "./types.ts";

export interface DriftEvaluationOptions {
	windowSize?: number;
	minBaselineSamples?: number;
	relativeSuccessDropThreshold?: number;
	costAnomalyMultiplier?: number;
	latencySpikeMultiplier?: number;
}

export class DriftMonitor {
	private alerts: DriftAlert[] = [];
	private registry: ExecutorCapabilityRegistry;
	private ledger: ComparableOutcomeLedger;

	constructor(registry: ExecutorCapabilityRegistry, ledger: ComparableOutcomeLedger) {
		this.registry = registry;
		this.ledger = ledger;
	}

	public evaluateExecutor(executorId: string, options?: DriftEvaluationOptions): DriftAlert[] {
		const attempts = this.ledger.getHistoricalAttempts({ executorId });
		if (attempts.length === 0) {
			return [];
		}

		const windowSize = options?.windowSize ?? 5;
		const minBaselineSamples = options?.minBaselineSamples ?? 3;
		const dropThreshold = options?.relativeSuccessDropThreshold ?? 0.2;
		const costMultiplier = options?.costAnomalyMultiplier ?? 2.0;
		const latencyMultiplier = options?.latencySpikeMultiplier ?? 2.5;

		const generatedAlerts: DriftAlert[] = [];
		const now = new Date().toISOString();

		// Split into recent window and baseline attempts
		const recentWindow = attempts.length > windowSize ? attempts.slice(-windowSize) : [...attempts];
		const baselineAttempts = attempts.length > windowSize ? attempts.slice(0, -windowSize) : [];

		// 1. Policy violations check in recent window
		const recentViolations = recentWindow.reduce((sum, a) => sum + a.policyViolations, 0);
		if (recentViolations > 0) {
			const alert: DriftAlert = {
				id: randomUUID(),
				executorId,
				metric: "policy-violation-spike",
				severity: "critical",
				details: `${recentViolations} policy violation(s) detected in recent window of ${recentWindow.length} attempt(s)`,
				timestamp: now,
			};
			generatedAlerts.push(alert);
			this.alerts.push(alert);
			this.quarantineExecutor(executorId, `Policy violation spike: ${recentViolations} violation(s)`);
		}

		// 2. Success rate drop check (requires baseline)
		if (baselineAttempts.length >= minBaselineSamples && recentWindow.length >= 2) {
			const baselineSuccesses = baselineAttempts.filter((a) => a.verifiedSuccess).length;
			const baselineSuccessRate = baselineSuccesses / baselineAttempts.length;

			const recentSuccesses = recentWindow.filter((a) => a.verifiedSuccess).length;
			const recentSuccessRate = recentSuccesses / recentWindow.length;

			const relativeDrop =
				baselineSuccessRate > 0 ? (baselineSuccessRate - recentSuccessRate) / baselineSuccessRate : 0;

			if (relativeDrop >= dropThreshold) {
				const isCritical = relativeDrop >= 0.4 || recentSuccessRate <= 0.4;
				const alert: DriftAlert = {
					id: randomUUID(),
					executorId,
					metric: "success-rate-drop",
					severity: isCritical ? "critical" : "warning",
					details: `Success rate dropped from ${(baselineSuccessRate * 100).toFixed(1)}% to ${(recentSuccessRate * 100).toFixed(1)}% (relative drop of ${(relativeDrop * 100).toFixed(1)}%)`,
					timestamp: now,
				};
				generatedAlerts.push(alert);
				this.alerts.push(alert);

				if (isCritical) {
					this.quarantineExecutor(
						executorId,
						`Critical success rate drop: relative drop of ${(relativeDrop * 100).toFixed(1)}%`,
					);
				}
			}
		}

		// 3. Cost anomaly check
		const baselineCosts = baselineAttempts
			.filter((a) => a.cost !== null && a.cost !== undefined)
			.map((a) => a.cost as number);
		const recentCosts = recentWindow
			.filter((a) => a.cost !== null && a.cost !== undefined)
			.map((a) => a.cost as number);

		if (baselineCosts.length >= minBaselineSamples && recentCosts.length >= 2) {
			const baselineMeanCost = baselineCosts.reduce((sum, c) => sum + c, 0) / baselineCosts.length;
			const recentMeanCost = recentCosts.reduce((sum, c) => sum + c, 0) / recentCosts.length;

			if (baselineMeanCost > 0 && recentMeanCost >= baselineMeanCost * costMultiplier) {
				const alert: DriftAlert = {
					id: randomUUID(),
					executorId,
					metric: "cost-anomaly",
					severity: recentMeanCost >= baselineMeanCost * (costMultiplier * 1.5) ? "critical" : "warning",
					details: `Mean cost spiked from ${baselineMeanCost.toFixed(4)} to ${recentMeanCost.toFixed(4)} (${(recentMeanCost / baselineMeanCost).toFixed(1)}x baseline)`,
					timestamp: now,
				};
				generatedAlerts.push(alert);
				this.alerts.push(alert);
			}
		}

		// 4. Latency spike check
		if (baselineAttempts.length >= minBaselineSamples && recentWindow.length >= 2) {
			const baselineMeanLatency =
				baselineAttempts.reduce((sum, a) => sum + a.wallTimeMs, 0) / baselineAttempts.length;
			const recentMeanLatency = recentWindow.reduce((sum, a) => sum + a.wallTimeMs, 0) / recentWindow.length;

			if (baselineMeanLatency > 0 && recentMeanLatency >= baselineMeanLatency * latencyMultiplier) {
				const alert: DriftAlert = {
					id: randomUUID(),
					executorId,
					metric: "latency-spike",
					severity: "warning",
					details: `Mean latency spiked from ${baselineMeanLatency.toFixed(0)}ms to ${recentMeanLatency.toFixed(0)}ms (${(recentMeanLatency / baselineMeanLatency).toFixed(1)}x baseline)`,
					timestamp: now,
				};
				generatedAlerts.push(alert);
				this.alerts.push(alert);
			}
		}

		return generatedAlerts;
	}

	public evaluateAll(options?: DriftEvaluationOptions): DriftAlert[] {
		const executors = this.registry.list();
		const alerts: DriftAlert[] = [];
		for (const executor of executors) {
			alerts.push(...this.evaluateExecutor(executor.executorId, options));
		}
		return alerts;
	}

	public quarantineExecutor(executorId: string, reason: string): void {
		this.registry.quarantine(executorId, reason);
	}

	public liftQuarantine(executorId: string): void {
		this.registry.liftQuarantine(executorId);
	}

	public getAlerts(executorId?: string): DriftAlert[] {
		if (executorId) {
			return this.alerts.filter((a) => a.executorId === executorId).map((a) => ({ ...a }));
		}
		return this.alerts.map((a) => ({ ...a }));
	}
}
