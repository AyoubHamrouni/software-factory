export interface FactSource {
	uri: string;
	revision: string;
}

export interface FactScope {
	repositoryPath?: string;
	taskId?: string;
	organization?: string;
}

export interface FactInvalidationRule {
	kind: "revision-change" | "ttl" | "explicit-revoke";
	revision?: string;
	expiresAt?: string;
}

export type FactCategory =
	| "file"
	| "symbol"
	| "dependency"
	| "build-command"
	| "test-command"
	| "owner"
	| "policy"
	| "decision"
	| "incident"
	| "delivery"
	| "general";

export type AccessClassification = "public" | "internal" | "confidential" | "restricted";

export const ACCESS_CLASSIFICATION_HIERARCHY: Record<AccessClassification, number> = {
	public: 0,
	internal: 1,
	confidential: 2,
	restricted: 3,
};

export function isAccessPermitted(
	callerClassification: AccessClassification = "public",
	resourceClassification: AccessClassification = "public",
): boolean {
	const callerLevel = ACCESS_CLASSIFICATION_HIERARCHY[callerClassification] ?? 0;
	const resourceLevel = ACCESS_CLASSIFICATION_HIERARCHY[resourceClassification] ?? 0;
	return callerLevel >= resourceLevel;
}

export type FactState = "active" | "stale" | "revoked";

export interface FactExtractorInfo {
	name: string;
	version: string;
}

export interface RepositoryFact {
	id: string;
	claim: string;
	source: FactSource;
	scope: FactScope;
	confidence: number; // 0..1
	invalidation: FactInvalidationRule;
	accessPolicy?: {
		allowedTasks?: string[];
	};
	createdAt: string;
	category?: FactCategory;
	extractor?: FactExtractorInfo;
	accessClassification?: AccessClassification;
	observedAt?: string;
	state?: FactState;
	tags?: string[];
}

export interface FactQueryContext {
	revision?: string;
	taskId?: string;
	repositoryPath?: string;
	callerClassification?: AccessClassification;
	includeStale?: boolean;
	categories?: FactCategory[];
	freshnessCutoff?: string;
}

export interface CanonicalArtifact {
	id: string;
	content: string;
	revision: string;
	path: string;
}

export type IndexCoverageState =
	| "indexed"
	| "binary"
	| "lfs-pointer"
	| "submodule"
	| "parser-error"
	| "deleted"
	| "renamed";

export interface ExtractedSymbol {
	name: string;
	kind: "function" | "class" | "interface" | "type" | "const" | "variable";
	signature?: string;
	lineNumber: number;
}

export interface FileIndexEntry {
	path: string;
	previousPath?: string;
	revision: string;
	coverage: IndexCoverageState;
	sizeBytes: number;
	language?: string;
	symbols?: ExtractedSymbol[];
	dependencies?: string[];
	digest: string;
	error?: string;
}

export interface RepositoryIndexStats {
	totalFiles: number;
	coveredFiles: number;
	binaryFiles: number;
	errorFiles: number;
	totalSymbols: number;
	totalDependencies: number;
}

export interface RepositoryIndex {
	repositoryId: string;
	revision: string;
	defaultBranch?: string;
	files: Map<string, FileIndexEntry>;
	indexedAt: string;
	stats: RepositoryIndexStats;
}

export interface ContextCitation {
	factId: string;
	sourceUri: string;
	revision: string;
	confidence: number;
	category?: FactCategory;
	reason: string;
	excerpt?: string;
}

export type ContextPurpose =
	| "interactive-turn"
	| "tool-continuation"
	| "compaction"
	| "verification"
	| "planning"
	| "security-review";

export interface PurposeBoundContextRequest {
	purpose: ContextPurpose;
	taskCriterion?: string;
	executorCapabilities?: string[];
	repositoryId?: string;
	revision?: string;
	callerClassification?: AccessClassification;
	freshnessCutoff?: string;
	tokenBudget?: number;
	requiredCategories?: FactCategory[];
	query?: string;
	policyRevision?: string;
	compilerVersion?: string;
	accessIdentity?: string;
}

export interface ExclusionReason {
	factId: string;
	reason: string;
}

export interface PurposeBoundContextResult {
	selectedFacts: RepositoryFact[];
	citations: ContextCitation[];
	excludedCount: number;
	exclusionReasons: ExclusionReason[];
	estimatedTokens: number;
	truncated: boolean;
	unresolvedGaps: string[];
	cacheKey: string;
}
