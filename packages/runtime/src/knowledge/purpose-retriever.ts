import { createHash } from "node:crypto";
import type { FactStore } from "./fact-store.ts";
import {
	type ContextCitation,
	type ExclusionReason,
	isAccessPermitted,
	type PurposeBoundContextRequest,
	type PurposeBoundContextResult,
	type RepositoryFact,
} from "./types.ts";

const SECRET_PATTERNS: RegExp[] = [
	/AKIA[0-9A-Z]{16}/,
	/sk-[a-zA-Z0-9_-]{20,}/,
	/Bearer\s+[a-zA-Z0-9_.-]{20,}/i,
	/-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----/,
	/(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"][a-zA-Z0-9_-]{16,}['"]/i,
	/ghp_[a-zA-Z0-9]{36}/,
	/gho_[a-zA-Z0-9]{36}/,
];

function containsSecret(claim: string): boolean {
	const lines = claim.split("\n");
	for (const line of lines) {
		for (const pattern of SECRET_PATTERNS) {
			if (pattern.test(line)) {
				return true;
			}
		}
	}
	return false;
}

function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Purpose-bound context retriever that evaluates repository facts for specific engineering tasks.
 * Enforces access classification, scrubs secrets, respects token budgets, and computes deterministic cache keys.
 */
export class PurposeBoundRetriever {
	private readonly factStore?: FactStore;

	constructor(factStore?: FactStore) {
		this.factStore = factStore;
	}

	retrieve(request: PurposeBoundContextRequest, candidateFacts?: RepositoryFact[]): PurposeBoundContextResult {
		const rawCandidates =
			candidateFacts ??
			(this.factStore
				? this.factStore.factsFor(request.query, {
						revision: request.revision,
						callerClassification: request.callerClassification,
						includeStale: false,
						freshnessCutoff: request.freshnessCutoff,
						categories: request.requiredCategories,
					})
				: []);

		let excludedCount = 0;
		const exclusionReasons: ExclusionReason[] = [];
		const eligibleFacts: RepositoryFact[] = [];

		for (const fact of rawCandidates) {
			// Secret scrubbing: reject facts with potential secrets
			if (containsSecret(fact.claim)) {
				excludedCount++;
				exclusionReasons.push({ factId: fact.id, reason: "secret-detected" });
				continue;
			}

			// Caller access classification enforcement
			if (request.callerClassification !== undefined) {
				if (!isAccessPermitted(request.callerClassification, fact.accessClassification ?? "public")) {
					excludedCount++;
					exclusionReasons.push({ factId: fact.id, reason: "insufficient-classification" });
					continue;
				}
			}

			// Stale state check
			if (fact.state === "stale") {
				excludedCount++;
				exclusionReasons.push({ factId: fact.id, reason: "stale" });
				continue;
			}

			// Revoked state check
			if (fact.state === "revoked") {
				excludedCount++;
				exclusionReasons.push({ factId: fact.id, reason: "revoked" });
				continue;
			}

			// Freshness cutoff check
			if (request.freshnessCutoff !== undefined) {
				const factTime = Date.parse(fact.observedAt ?? fact.createdAt);
				const cutoff = Date.parse(request.freshnessCutoff);
				if (!Number.isNaN(factTime) && !Number.isNaN(cutoff) && factTime < cutoff) {
					excludedCount++;
					exclusionReasons.push({ factId: fact.id, reason: "stale" });
					continue;
				}
			}

			eligibleFacts.push(fact);
		}

		// Identify unresolved gaps
		const unresolvedGaps: string[] = [];
		if (request.purpose === "verification") {
			const hasTestCmd = eligibleFacts.some((f) => f.category === "test-command");
			if (!hasTestCmd) {
				unresolvedGaps.push("Missing test-command for verification");
			}
			const hasBuildCmd = eligibleFacts.some((f) => f.category === "build-command");
			if (!hasBuildCmd) {
				unresolvedGaps.push("Missing build-command for verification");
			}
		} else if (request.purpose === "security-review") {
			const hasPolicy = eligibleFacts.some((f) => f.category === "policy");
			if (!hasPolicy) {
				unresolvedGaps.push("Missing security policy facts for security-review");
			}
		} else if (request.purpose === "planning") {
			const hasArch = eligibleFacts.some(
				(f) => f.category === "dependency" || f.category === "symbol" || f.category === "decision",
			);
			if (!hasArch) {
				unresolvedGaps.push("Missing architectural symbols, dependencies, or decisions for planning");
			}
		}

		if (request.requiredCategories && request.requiredCategories.length > 0) {
			for (const cat of request.requiredCategories) {
				if (!eligibleFacts.some((f) => f.category === cat)) {
					unresolvedGaps.push(`Missing required category: ${cat}`);
				}
			}
		}

		// Prioritize eligible facts based on purpose
		const prioritized = eligibleFacts.map((fact) => {
			const { score, reason } = this.computeRelevanceScore(fact, request);
			return { fact, score, reason };
		});

		prioritized.sort((a, b) => b.score - a.score);

		// Apply token budget
		const tokenBudget = request.tokenBudget ?? Number.POSITIVE_INFINITY;
		let currentTokens = 0;
		let truncated = false;
		const selectedFacts: RepositoryFact[] = [];
		const citations: ContextCitation[] = [];

		for (const item of prioritized) {
			const factTokens = estimateTokens(item.fact.claim);
			if (currentTokens + factTokens <= tokenBudget) {
				selectedFacts.push(item.fact);
				currentTokens += factTokens;
				citations.push({
					factId: item.fact.id,
					sourceUri: item.fact.source.uri,
					revision: item.fact.source.revision,
					confidence: item.fact.confidence,
					category: item.fact.category,
					reason: item.reason,
					excerpt: item.fact.claim.length > 150 ? `${item.fact.claim.slice(0, 150)}...` : item.fact.claim,
				});
			} else {
				truncated = true;
				excludedCount++;
				exclusionReasons.push({ factId: item.fact.id, reason: "token-budget-exceeded" });
			}
		}

		// Compute deterministic cache key binding sourceRevision + policyRevision + compilerVersion + accessIdentity
		const sourceRev = request.revision ?? "rev-unspecified";
		const policyRev = request.policyRevision ?? "policy-default";
		const compilerVer = request.compilerVersion ?? "runtime-context-v1";
		const accessId = request.accessIdentity ?? request.callerClassification ?? "public";
		const purpose = request.purpose;
		const query = request.query ?? "";
		const rawKey = `${sourceRev}:${policyRev}:${compilerVer}:${accessId}:${purpose}:${query}`;
		const cacheKey = createHash("sha256").update(rawKey).digest("hex");

		return {
			selectedFacts,
			citations,
			excludedCount,
			exclusionReasons,
			estimatedTokens: currentTokens,
			truncated,
			unresolvedGaps,
			cacheKey,
		};
	}

	private computeRelevanceScore(
		fact: RepositoryFact,
		request: PurposeBoundContextRequest,
	): { score: number; reason: string } {
		let score = 0;
		const reasons: string[] = [];

		switch (request.purpose) {
			case "verification":
				if (fact.category === "test-command") {
					score += 100;
					reasons.push("test-command priority for verification");
				} else if (fact.category === "build-command") {
					score += 80;
					reasons.push("build-command priority for verification");
				} else if (fact.category === "policy") {
					score += 60;
					reasons.push("policy priority for verification");
				} else if (
					fact.claim.toLowerCase().includes("test") ||
					fact.claim.toLowerCase().includes("spec") ||
					fact.source.uri.toLowerCase().includes("test")
				) {
					score += 50;
					reasons.push("test source for verification");
				} else {
					score += 10;
					reasons.push("general context");
				}
				break;

			case "security-review":
				if (fact.category === "policy") {
					score += 100;
					reasons.push("security policy priority");
				} else if (
					fact.claim.toLowerCase().includes("auth") ||
					fact.claim.toLowerCase().includes("permission") ||
					fact.claim.toLowerCase().includes("secret") ||
					fact.claim.toLowerCase().includes("capability")
				) {
					score += 85;
					reasons.push("sensitive capability/permission context");
				} else if (fact.category === "dependency") {
					score += 50;
					reasons.push("dependency audit for security review");
				} else {
					score += 10;
					reasons.push("general context");
				}
				break;

			case "planning":
				if (fact.category === "decision") {
					score += 95;
					reasons.push("architectural decision for planning");
				} else if (fact.category === "dependency") {
					score += 90;
					reasons.push("dependency topology for planning");
				} else if (fact.category === "symbol") {
					score += 80;
					reasons.push("symbol definition for planning");
				} else if (fact.category === "file") {
					score += 40;
					reasons.push("file structure for planning");
				} else {
					score += 10;
					reasons.push("general context");
				}
				break;

			case "interactive-turn":
			case "tool-continuation":
				if (fact.category === "symbol") {
					score += 85;
					reasons.push("symbol definition for execution");
				} else if (fact.category === "file") {
					score += 60;
					reasons.push("file context");
				} else {
					score += 20;
					reasons.push("execution context");
				}
				break;

			case "compaction":
				if (fact.category === "decision") {
					score += 90;
					reasons.push("decision preservation for compaction");
				} else if (fact.category === "policy") {
					score += 80;
					reasons.push("policy preservation for compaction");
				} else {
					score += 15;
					reasons.push("background context");
				}
				break;

			default:
				score += 10;
				reasons.push("default priority");
		}

		if (request.requiredCategories && fact.category && request.requiredCategories.includes(fact.category)) {
			score += 40;
			reasons.push(`matches required category ${fact.category}`);
		}

		if (request.query && request.query.trim().length > 0) {
			const q = request.query.trim().toLowerCase();
			if (fact.claim.toLowerCase().includes(q) || fact.id.toLowerCase().includes(q)) {
				score += 30;
				reasons.push(`matches query "${request.query}"`);
			}
		}

		return { score, reason: reasons.join("; ") };
	}
}
