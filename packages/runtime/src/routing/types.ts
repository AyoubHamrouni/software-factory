export type TaskClass = "bugfix" | "feature" | "refactor" | "security-remediation" | "migration" | "audit" | "eval";

export interface TaskClassificationResult {
	taskClass: TaskClass;
	confidence: number;
	reasons: string[];
	detectedLanguages: string[];
	requiredTools: string[];
}

export type HostRequirement = "bwrap" | "process" | "none";
export type NetworkRequirement = "none" | "allowlist" | "full";
export type CohortType = "fixture" | "benchmark" | "pilot" | "production";

export interface ExecutorCapabilityProfile {
	executorId: string;
	adapterVersion: string;
	modelId: string;
	supportedTaskClasses: TaskClass[];
	supportedLanguages: string[];
	maxContextTokens: number;
	requiredHostEngine: HostRequirement;
	requiresNetwork: boolean;
	evidenceCapabilities: string[];
	costPerInputToken?: number;
	costPerOutputToken?: number;
	isQuarantined?: boolean;
}

export interface AttemptOutcomeLedgerEntry {
	attemptId: string;
	taskId: string;
	taskClass: TaskClass;
	cohort: CohortType;
	executorId: string;
	modelId: string;
	adapterVersion: string;
	verifiedSuccess: boolean;
	falseCompletion: boolean;
	policyViolations: number;
	wallTimeMs: number;
	inputTokens: number | null;
	outputTokens: number | null;
	cost: number | null;
	evidenceScore: number;
	timestamp: string;
}

export interface ReliabilityProfile {
	executorId: string;
	taskClass: TaskClass;
	cohort: CohortType;
	sampleCount: number;
	verifiedSuccessRate: number;
	falseCompletionRate: number;
	policyViolationCount: number;
	meanWallTimeMs: number;
	meanCost: number | null;
	confidenceInterval: { lower: number; upper: number };
	lastUpdated: string;
}

export interface EligibilityCheck {
	eligible: boolean;
	ineligibilityReasons: string[];
}

export interface ScoredExecutorOption {
	executorId: string;
	score: number;
	rank: number;
	reliability: ReliabilityProfile | null;
	estimatedCost: number | null;
	estimatedLatencyMs: number;
	recommendationReason: string;
	uncertainty: number;
}

export interface RoutingDecision {
	decisionId: string;
	taskId: string;
	taskClass: TaskClass;
	mode: "recommendation" | "automatic";
	selectedExecutorId: string | null;
	rankedOptions: ScoredExecutorOption[];
	rejectedExecutors: { executorId: string; reasons: string[] }[];
	policyDigest: string;
	createdAt: string;
}

export interface LearningProposal {
	id: string;
	type: "retrieval" | "procedure" | "skill" | "check" | "routing" | "policy";
	title: string;
	rationale: string;
	sourceEvidenceIds: string[];
	state: "draft" | "submitted" | "approved" | "canary" | "promoted" | "rejected" | "rolled-back";
	targetCohort: CohortType;
	targetTaskClass?: TaskClass;
	canaryPercent?: number;
	expectedImpact: string;
	rollbackPlan: { strategy: "immediate-revert" | "disable-feature"; reason?: string };
	proposedBy: string;
	approvedBy?: string;
	createdAt: string;
	updatedAt: string;
}

export interface DriftAlert {
	id: string;
	executorId: string;
	metric: "success-rate-drop" | "policy-violation-spike" | "cost-anomaly" | "latency-spike";
	severity: "warning" | "critical";
	details: string;
	timestamp: string;
}

export interface TaskRequirements {
	taskClass: TaskClass;
	languages?: string[];
	hostEngine?: HostRequirement;
	requiresNetwork?: boolean;
	requiredContextTokens?: number;
	requiredTools?: string[];
	requiredEvidenceCapabilities?: string[];
}

export interface TaskClassificationInput {
	title?: string;
	brief?: string;
	description?: string;
	files?: string[];
	explicitClass?: TaskClass;
	requirements?: Partial<TaskRequirements>;
}

export type RoutingMode = "recommendation" | "automatic" | "recommendation-only" | "automatic-with-policy";

export interface RoutingOptions {
	mode?: RoutingMode;
	minSamplesForAutomatic?: number;
	minConfidenceThreshold?: number;
	pinnedExecutorId?: string;
	excludedExecutorIds?: string[];
	fallbackExecutorId?: string;
	targetCohort?: CohortType;
	policyDigest?: string;
}
