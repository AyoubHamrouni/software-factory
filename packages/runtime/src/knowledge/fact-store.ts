import {
	type AccessClassification,
	type CanonicalArtifact,
	type FactCategory,
	type FactQueryContext,
	isAccessPermitted,
	type RepositoryFact,
} from "./types.ts";

/**
 * Disposable, derived store for repository-fact claims.
 * Facts are derived state that can always be discarded and reconstructed from canonical artifacts.
 */
export class FactStore {
	private readonly facts = new Map<string, RepositoryFact>();
	private readonly staleFacts = new Map<string, { fact: RepositoryFact; reason?: string }>();
	private readonly revokedIds = new Set<string>();
	private readonly invalidatedIds = new Set<string>();

	/**
	 * Register a repository fact.
	 * Validates required attributes: id, claim, source (uri + revision), scope, invalidation rule, confidence.
	 */
	register(fact: RepositoryFact): void {
		if (!fact || typeof fact !== "object") {
			throw new Error("Fact must be a non-null object");
		}

		if (!fact.id || typeof fact.id !== "string" || fact.id.trim().length === 0) {
			throw new Error("Fact id is required and must be a non-empty string");
		}

		if (!fact.claim || typeof fact.claim !== "string" || fact.claim.trim().length === 0) {
			throw new Error("Fact claim is required and must be a non-empty string");
		}

		if (!fact.source || typeof fact.source !== "object") {
			throw new Error("Fact source is required and must be an object");
		}

		if (!fact.source.uri || typeof fact.source.uri !== "string" || fact.source.uri.trim().length === 0) {
			throw new Error("Fact source uri is required and must be a non-empty string");
		}

		if (
			!fact.source.revision ||
			typeof fact.source.revision !== "string" ||
			fact.source.revision.trim().length === 0
		) {
			throw new Error("Fact source revision is required and must be a non-empty string");
		}

		if (!fact.scope || typeof fact.scope !== "object") {
			throw new Error("Fact scope is required and must be an object");
		}

		if (!fact.invalidation || typeof fact.invalidation !== "object") {
			throw new Error("Fact invalidation rule is required and must be an object");
		}

		const validKinds = ["revision-change", "ttl", "explicit-revoke"];
		if (!validKinds.includes(fact.invalidation.kind)) {
			throw new Error(`Fact invalidation kind must be one of: ${validKinds.join(", ")}`);
		}

		if (
			typeof fact.confidence !== "number" ||
			Number.isNaN(fact.confidence) ||
			fact.confidence < 0 ||
			fact.confidence > 1
		) {
			throw new Error("Fact confidence must be a number between 0 and 1");
		}

		const category: FactCategory = fact.category ?? "general";
		const accessClassification: AccessClassification = fact.accessClassification ?? "public";
		const state = fact.state ?? "active";
		const createdAt = fact.createdAt ?? new Date().toISOString();
		const observedAt = fact.observedAt ?? createdAt;

		const record: RepositoryFact = {
			...fact,
			category,
			accessClassification,
			state,
			createdAt,
			observedAt,
		};

		this.revokedIds.delete(record.id);
		this.invalidatedIds.delete(record.id);

		if (state === "stale") {
			this.facts.delete(record.id);
			this.staleFacts.set(record.id, { fact: record });
		} else {
			this.staleFacts.delete(record.id);
			this.facts.set(record.id, record);
		}
	}

	/**
	 * Mark a fact as stale instead of rewriting or deleting history.
	 */
	markStale(factId: string, reason?: string): boolean {
		const active = this.facts.get(factId);
		if (active) {
			active.state = "stale";
			this.facts.delete(factId);
			this.staleFacts.set(factId, { fact: active, reason });
			return true;
		}

		const existingStale = this.staleFacts.get(factId);
		if (existingStale) {
			if (reason !== undefined) {
				existingStale.reason = reason;
			}
			return true;
		}

		return false;
	}

	/**
	 * Retrieve all stale facts.
	 */
	getStaleFacts(): RepositoryFact[] {
		return Array.from(this.staleFacts.values()).map((entry) => entry.fact);
	}

	/**
	 * Look up a fact by ID (active or stale).
	 */
	getFact(id: string): RepositoryFact | undefined {
		return this.facts.get(id) ?? this.staleFacts.get(id)?.fact;
	}

	/**
	 * Retrieve active, non-expired, non-invalidated facts matching the given query and context.
	 */
	factsFor(query?: string, context?: FactQueryContext): RepositoryFact[] {
		const now = Date.now();
		const results: RepositoryFact[] = [];

		const candidates: RepositoryFact[] = context?.includeStale
			? [...this.facts.values(), ...Array.from(this.staleFacts.values()).map((entry) => entry.fact)]
			: [...this.facts.values()];

		for (const fact of candidates) {
			if (this.revokedIds.has(fact.id) || fact.state === "revoked") {
				continue;
			}

			if (!context?.includeStale && this.invalidatedIds.has(fact.id)) {
				continue;
			}

			// Freshness / TTL invalidation check
			if (fact.invalidation.kind === "ttl" && fact.invalidation.expiresAt) {
				const expiresAtMs = Date.parse(fact.invalidation.expiresAt);
				if (!Number.isNaN(expiresAtMs) && expiresAtMs <= now) {
					continue;
				}
			}

			// Revision invalidation check
			if (context?.revision !== undefined) {
				if (fact.invalidation.kind === "revision-change") {
					const boundRevision = fact.invalidation.revision ?? fact.source.revision;
					if (boundRevision !== context.revision) {
						continue;
					}
				}
			}

			// Access policy check
			if (fact.accessPolicy?.allowedTasks && fact.accessPolicy.allowedTasks.length > 0) {
				if (!context?.taskId || !fact.accessPolicy.allowedTasks.includes(context.taskId)) {
					continue;
				}
			}

			// Task scope check
			if (fact.scope.taskId !== undefined) {
				if (context?.taskId !== fact.scope.taskId) {
					continue;
				}
			}

			// Repository path scope check
			if (context?.repositoryPath !== undefined && fact.scope.repositoryPath !== undefined) {
				const reqPath = context.repositoryPath;
				const factPath = fact.scope.repositoryPath;
				const matches =
					reqPath === factPath ||
					reqPath.startsWith(factPath.endsWith("/") ? factPath : `${factPath}/`) ||
					factPath.startsWith(reqPath.endsWith("/") ? reqPath : `${reqPath}/`);
				if (!matches) {
					continue;
				}
			}

			// Access classification check
			if (context?.callerClassification !== undefined) {
				if (!isAccessPermitted(context.callerClassification, fact.accessClassification ?? "public")) {
					continue;
				}
			}

			// Category filter check
			if (context?.categories !== undefined && context.categories.length > 0) {
				const factCategory = fact.category ?? "general";
				if (!context.categories.includes(factCategory)) {
					continue;
				}
			}

			// Freshness cutoff check
			if (context?.freshnessCutoff !== undefined) {
				const factTime = Date.parse(fact.observedAt ?? fact.createdAt);
				const cutoffTime = Date.parse(context.freshnessCutoff);
				if (!Number.isNaN(factTime) && !Number.isNaN(cutoffTime) && factTime < cutoffTime) {
					if (!context.includeStale) {
						continue;
					}
				}
			}

			// Query string match
			if (query && query.trim().length > 0) {
				const normalizedQuery = query.trim().toLowerCase();
				const matches =
					fact.claim.toLowerCase().includes(normalizedQuery) || fact.id.toLowerCase().includes(normalizedQuery);
				if (!matches) {
					continue;
				}
			}

			results.push(fact);
		}

		return results;
	}

	/**
	 * Query facts returning active or stale facts as requested. Alias/forwarder for factsFor.
	 */
	queryFacts(query?: string, context?: FactQueryContext): RepositoryFact[] {
		return this.factsFor(query, context);
	}

	/**
	 * Invalidate facts tied to oldRev under revision-change rules and mark them stale.
	 */
	onRevisionChange(oldRev: string, newRev: string): void {
		for (const [id, fact] of Array.from(this.facts.entries())) {
			if (fact.invalidation.kind === "revision-change") {
				const boundRev = fact.invalidation.revision ?? fact.source.revision;
				if (boundRev === oldRev) {
					this.invalidatedIds.add(id);
					this.markStale(id, `Revision changed from ${oldRev} to ${newRev}`);
				}
			}
		}
	}

	/**
	 * Explicitly revokes a fact by ID.
	 */
	revoke(factId: string): void {
		this.revokedIds.add(factId);
		this.facts.delete(factId);
		this.staleFacts.delete(factId);
	}

	/**
	 * Drops all derived in-memory fact entries.
	 */
	clear(): void {
		this.facts.clear();
		this.staleFacts.clear();
		this.revokedIds.clear();
		this.invalidatedIds.clear();
	}

	/**
	 * Disposes derived state. Alias for clear().
	 */
	dispose(): void {
		this.clear();
	}

	/**
	 * Re-derives facts from canonical artifacts, proving that facts are disposable
	 * derived state and can always be reconstructed from canonical sources.
	 */
	rebuildFromCanonical(artifacts: CanonicalArtifact[]): void {
		this.clear();

		for (const artifact of artifacts) {
			let handled = false;
			try {
				const parsed = JSON.parse(artifact.content);
				if (Array.isArray(parsed)) {
					for (let i = 0; i < parsed.length; i++) {
						const item = parsed[i];
						if (item && typeof item === "object" && typeof item.claim === "string") {
							this.register({
								id: item.id ?? `fact-${artifact.id}-${i}`,
								claim: item.claim,
								source: item.source ?? { uri: artifact.path, revision: artifact.revision },
								scope: item.scope ?? { repositoryPath: artifact.path },
								confidence: typeof item.confidence === "number" ? item.confidence : 1.0,
								invalidation: item.invalidation ?? { kind: "revision-change", revision: artifact.revision },
								accessPolicy: item.accessPolicy,
								category: item.category ?? "general",
								accessClassification: item.accessClassification ?? "public",
								createdAt: item.createdAt ?? new Date().toISOString(),
							});
							handled = true;
						}
					}
				} else if (parsed && typeof parsed === "object" && typeof parsed.claim === "string") {
					this.register({
						id: parsed.id ?? `fact-${artifact.id}`,
						claim: parsed.claim,
						source: parsed.source ?? { uri: artifact.path, revision: artifact.revision },
						scope: parsed.scope ?? { repositoryPath: artifact.path },
						confidence: typeof parsed.confidence === "number" ? parsed.confidence : 1.0,
						invalidation: parsed.invalidation ?? { kind: "revision-change", revision: artifact.revision },
						accessPolicy: parsed.accessPolicy,
						category: parsed.category ?? "general",
						accessClassification: parsed.accessClassification ?? "public",
						createdAt: parsed.createdAt ?? new Date().toISOString(),
					});
					handled = true;
				}
			} catch {
				// Content is not JSON or does not define structured claim objects
			}

			if (!handled) {
				this.register({
					id: `fact-${artifact.id}`,
					claim: artifact.content,
					source: {
						uri: artifact.path,
						revision: artifact.revision,
					},
					scope: {
						repositoryPath: artifact.path,
					},
					confidence: 1.0,
					invalidation: {
						kind: "revision-change",
						revision: artifact.revision,
					},
					category: "file",
					accessClassification: "public",
					createdAt: new Date().toISOString(),
				});
			}
		}
	}
}
