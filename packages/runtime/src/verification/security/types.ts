export type SecurityProfile = "preview-secrets" | "diff-only" | "observed-execution";

export type SecurityReportVerdict = "pass" | "fail" | "inconclusive";
export type SecurityVerdict = SecurityReportVerdict;

export type SecurityFindingSeverity = "critical" | "high" | "medium" | "low" | "info";

export type SecurityFindingClass = "secret" | "vulnerability" | "capability";

export type SecurityFindingDisposition = "new" | "preexisting";

export interface SecurityReportFinding {
	id: string; // derived from non-secret metadata (sha256 of checkId + ruleId + path + line range)
	checkId: string;
	ruleId: string;
	class: SecurityFindingClass;
	severity: SecurityFindingSeverity;
	path: string;
	lineStart?: number;
	lineEnd?: number;
	message: string; // fixed safe message, NO secret bytes
	remediation?: string;
	disposition: SecurityFindingDisposition;
}

export type SecurityCheckProvenance = "host-observed" | "imported-claim";

export type SecurityCheckCoverage = "complete" | "missing" | "unsupported" | "error" | "untrusted";

export interface SecurityReportCheck {
	id: string;
	class: SecurityFindingClass;
	producerProvenance: SecurityCheckProvenance;
	coverage: SecurityCheckCoverage;
	scannerName?: string;
	scannerVersion?: string;
	rulesDigest?: string;
	startedAt: string;
	completedAt: string;
	durationMs: number;
	outcome: "passed" | "failed" | "inconclusive";
	reasons: string[];
	evidenceArtifactHash?: string | null;
}

export interface SecurityReportSubject {
	repositoryPath: string; // sanitized local path without credentials
	baseCommit: string;
	headCommit: string;
	snapshotDigest: string;
	manifestDigest: string;
	changedFilesCount: number;
	taskId?: string;
	projectId?: string;
	runId?: string;
}

export interface SecurityReportPolicyInfo {
	profile: SecurityProfile;
	schemaVersion: 1;
	policyDigest: string;
	requiredChecks: string[];
	blockingSeverities: SecurityFindingSeverity[];
	rulePackDigests: Record<string, string>;
}

export interface SecurityReportEnvironmentLimits {
	maxChangedPaths: number;
	maxFileSizeBytes: number;
	maxCapturedContentBytes: number;
	maxTimeoutSeconds: number;
}

export interface SecurityReportEnvironment {
	platform: string;
	nodeVersion: string;
	isolation: string;
	networkEnforcement: "offline" | "restricted" | "unrestricted" | "unknown";
	limits: SecurityReportEnvironmentLimits;
}

export interface SecurityReportTraceCoverage {
	collectorIdentity?: string;
	collectorBuild?: string;
	observedInterval?: { startedAt: string; endedAt: string };
	observedSurfaces: string[];
	unsupportedSurfaces: string[];
	gaps: string[];
}

export interface SecurityReportV1 {
	schemaVersion: 1;
	reportId: string;
	createdAt: string;
	runtimeBuild: string;
	verdict: SecurityReportVerdict;
	reasons: string[];
	limitations: string[];
	subject: SecurityReportSubject;
	policy: SecurityReportPolicyInfo;
	environment: SecurityReportEnvironment;
	checks: SecurityReportCheck[];
	findings: SecurityReportFinding[];
	traceCoverage?: SecurityReportTraceCoverage | null;
}

export interface SecurityPolicyLimits {
	maxChangedPaths?: number;
	maxFileSizeBytes?: number;
	maxCapturedContentBytes?: number;
	maxScannerTimeoutSeconds?: number;
	maxTotalTimeoutSeconds?: number;
	maxOutputBytes?: number;
}

export interface SecurityPolicyRules {
	gitleaksRulesPath?: string;
	semgrepRulesPath?: string;
	rulesDigest?: string;
	expectedScannerChecksums?: {
		gitleaks?: string;
		semgrep?: string;
	};
	expectedScannerVersions?: {
		gitleaks?: string;
		semgrep?: string;
	};
}

export interface SecurityPolicyExclusions {
	paths?: string[];
	ruleIds?: string[];
}

export interface SecurityPolicyV1 {
	schemaVersion: 1;
	profile: SecurityProfile;
	requiredChecks: string[];
	blockingSeverities?: SecurityFindingSeverity[];
	limits?: SecurityPolicyLimits;
	rules?: SecurityPolicyRules;
	exclusions?: SecurityPolicyExclusions;
}
