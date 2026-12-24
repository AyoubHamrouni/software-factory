import { randomUUID } from "node:crypto";
import type { ExternalEffectRecord, ExternalEffectState } from "./types.ts";

export interface PrepareEffectOptions {
	targetRepository: string;
	action: "pr-comment" | "commit-status" | "branch-update" | string;
	attemptDigest: string;
	payload: Record<string, unknown>;
}

export interface SendEffectOptions {
	timeoutMs?: number;
}

export class DeliveryReconciler {
	private readonly effects = new Map<string, ExternalEffectRecord>();

	/**
	 * Computes the deterministic idempotent effect key: `${repoId}:${action}:${attemptDigest}`.
	 */
	computeEffectKey(repoId: string, action: string, attemptDigest: string): string {
		return `${repoId}:${action}:${attemptDigest}`;
	}

	/**
	 * Prepares an external effect record.
	 * If an effect with the same key already exists, returns the existing record (idempotency).
	 */
	prepareEffect(options: PrepareEffectOptions): ExternalEffectRecord {
		const effectKey = this.computeEffectKey(options.targetRepository, options.action, options.attemptDigest);
		const existing = this.effects.get(effectKey);
		if (existing) {
			return existing;
		}

		const now = new Date().toISOString();
		const effect: ExternalEffectRecord = {
			id: `eff-${randomUUID()}`,
			effectKey,
			targetRepository: options.targetRepository,
			action: options.action,
			payload: options.payload,
			state: "prepared",
			attemptDigest: options.attemptDigest,
			createdAt: now,
			updatedAt: now,
		};

		this.effects.set(effectKey, effect);
		return effect;
	}

	/**
	 * Authorizes a prepared effect under security policy.
	 */
	authorizeEffect(
		effectKey: string,
		authorizer?: (effect: ExternalEffectRecord) => boolean | { authorized: boolean; reason?: string },
	): ExternalEffectRecord {
		const effect = this.effects.get(effectKey);
		if (!effect) {
			throw new Error(`Effect record '${effectKey}' not found`);
		}

		if (effect.state === "confirmed") {
			return effect;
		}

		const now = new Date().toISOString();
		if (authorizer) {
			const res = authorizer(effect);
			const isAuthorized = typeof res === "boolean" ? res : res.authorized;
			if (!isAuthorized) {
				effect.state = "rejected";
				effect.error = typeof res === "object" && res.reason ? res.reason : "External effect authorization failed";
				effect.updatedAt = now;
				return effect;
			}
		}

		effect.state = "authorized";
		effect.updatedAt = now;
		return effect;
	}

	/**
	 * Dispatches an external effect to the remote provider with timeout protection.
	 * If already confirmed, returns without re-sending (idempotent replay).
	 * If dispatch times out, transitions to 'needs-reconciliation' (never assumed successful).
	 */
	async sendEffect(
		effectKey: string,
		dispatcher: (effect: ExternalEffectRecord) => Promise<{ remoteId?: string }>,
		options: SendEffectOptions = {},
	): Promise<ExternalEffectRecord> {
		const effect = this.effects.get(effectKey);
		if (!effect) {
			throw new Error(`Effect record '${effectKey}' not found`);
		}

		// Replay protection: if already confirmed or sent, do not re-dispatch
		if (effect.state === "confirmed") {
			return effect;
		}

		if (effect.state === "prepared") {
			this.authorizeEffect(effectKey);
		}

		if (effect.state === "rejected") {
			throw new Error(`Cannot send rejected effect '${effectKey}': ${effect.error ?? "Rejected by policy"}`);
		}

		const now = new Date().toISOString();
		effect.state = "sent";
		effect.sentAt = now;
		effect.updatedAt = now;

		const timeoutMs = options.timeoutMs ?? 5000;

		try {
			const result = await Promise.race([
				dispatcher(effect),
				new Promise<never>((_, reject) => {
					setTimeout(() => {
						reject(new Error(`Delivery timed out after ${timeoutMs}ms`));
					}, timeoutMs);
				}),
			]);

			effect.state = "confirmed";
			if (result.remoteId) {
				effect.remoteId = result.remoteId;
			}
			effect.confirmedAt = new Date().toISOString();
			effect.updatedAt = effect.confirmedAt;
			return effect;
		} catch (err: unknown) {
			// On timeout or unknown communication failure, mark as needs-reconciliation
			const message = err instanceof Error ? err.message : String(err);
			effect.state = "needs-reconciliation";
			effect.error = message;
			effect.updatedAt = new Date().toISOString();
			return effect;
		}
	}

	/**
	 * Reconciles an effect whose remote delivery state was uncertain.
	 */
	async reconcileEffect(
		effectKey: string,
		statusChecker: (effect: ExternalEffectRecord) => Promise<"confirmed" | "not-sent" | "unknown">,
	): Promise<ExternalEffectRecord> {
		const effect = this.effects.get(effectKey);
		if (!effect) {
			throw new Error(`Effect record '${effectKey}' not found`);
		}

		const status = await statusChecker(effect);
		const now = new Date().toISOString();

		if (status === "confirmed") {
			effect.state = "confirmed";
			effect.confirmedAt = effect.confirmedAt ?? now;
			effect.reconciledAt = now;
			effect.error = undefined;
		} else if (status === "not-sent") {
			effect.state = "authorized";
			effect.reconciledAt = now;
		} else {
			effect.state = "needs-reconciliation";
			effect.reconciledAt = now;
		}

		effect.updatedAt = now;
		return effect;
	}

	getEffect(effectKey: string): ExternalEffectRecord | undefined {
		return this.effects.get(effectKey);
	}

	listEffects(filter?: { state?: ExternalEffectState; repository?: string }): ExternalEffectRecord[] {
		let list = Array.from(this.effects.values());
		if (filter?.state) {
			list = list.filter((e) => e.state === filter.state);
		}
		if (filter?.repository) {
			list = list.filter((e) => e.targetRepository === filter.repository);
		}
		return list;
	}
}
