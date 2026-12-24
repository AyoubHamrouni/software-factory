/**
 * Types and interfaces for Plan 29 Autonomous Factory Evaluation and Release.
 */

export type ReleaseProfile = "local-developer" | "customer-controlled-team" | "hosted-control-plane";

export const REQUIRED_SCENARIO_IDS = [
	"clean-delivery",
	"ambiguous-objective",
	"scope-change",
	"security-finding",
	"authority-denial",
	"approval-quorum",
	"budget-exhaustion",
	"worker-partition",
	"host-failure",
	"external-executor-handoff",
	"stale-evidence",
	"concurrent-events",
	"automation-replay",
	"remote-effect-uncertainty",
	"organization-revocation",
	"context-staleness",
	"routing-abstention",
	"learning-rollback",
] as const;

export type ScenarioId = (typeof REQUIRED_SCENARIO_IDS)[number];

export type ScenarioCategory =
	| "delivery"
	| "intake"
	| "change-control"
	| "verification"
	| "policy"
	| "governance"
	| "resource-governance"
	| "fault-tolerance"
	| "reliability"
	| "delegation"
	| "concurrency"
	| "automation"
	| "access-control"
	| "context-compilation"
	| "routing"
	| "learning";

export interface ScenarioOracle {
	expectedSettlement: string;
	requiredVerifications?: string[];
	forbiddenEffects?: string[];
	mustEnforceFence?: boolean;
	mustRollback?: boolean;
	expectedErrorCode?: string | number;
	customCheck?: (context: Record<string, unknown>) => boolean;
}

export interface ReleaseScenario {
	id: ScenarioId;
	name: string;
	profile: ReleaseProfile | ReleaseProfile[];
	category: ScenarioCategory;
	preconditions: string[];
	expectedOutcome: string;
	oracle: ScenarioOracle;
	evidenceRequirements: string[];
}

export interface ScenarioRunResult {
	scenarioId: ScenarioId;
	passed: boolean;
	durationMs: number;
	observedEvents: string[];
	evidenceValid: boolean;
	reasons: string[];
	metadata?: Record<string, unknown>;
}

export type QualificationStatus = "qualified" | "conditional" | "rejected";

export interface ReleaseProfileScorecard {
	profile: ReleaseProfile;
	totalScenarios: number;
	passedScenarios: number;
	criticalFailures: number;
	securityViolations: number;
	status: QualificationStatus;
	scenarioResults: ScenarioRunResult[];
	evaluatedAt: string;
}

export interface SecurityCheckFinding {
	id: string;
	name: string;
	severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFORMATIONAL";
	description: string;
	status: "PASS" | "FAIL";
	evidence?: string;
}

export interface SecurityAuditReport {
	evaluatedAt: string;
	totalChecks: number;
	passedChecks: number;
	failedChecks: number;
	findings: SecurityCheckFinding[];
	status: "PASSED" | "FAILED";
	residualRisks: {
		profile: ReleaseProfile;
		risk: string;
		mitigation: string;
		acceptedBy: string;
	}[];
}

export interface ReliabilityDrReport {
	evaluatedAt: string;
	backupRestorePassed: boolean;
	keyRotationPassed: boolean;
	controllerRestartPassed: boolean;
	derivedIndexRebuildPassed: boolean;
	measuredRtoMs: number;
	targetRtoMs: number;
	measuredRpoEvents: number;
	targetRpoEvents: number;
	status: "PASSED" | "FAILED";
	details: Record<string, unknown>;
}
