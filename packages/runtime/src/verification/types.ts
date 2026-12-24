/**
 * Legacy verification evidence (retained for compatibility with legacy sessions / TaskStore).
 */
export interface VerificationEvidence {
	id: string;
	kind: "test" | "typecheck" | "lint" | "build" | "inspection";
	passed: boolean;
	artifactIds: string[];
	summary: string;
	producedAt: string;
}

export interface VerificationPlan {
	requiredKinds: VerificationEvidence["kind"][];
}

export interface VerificationResult {
	passed: boolean;
	missingKinds: VerificationEvidence["kind"][];
	evidence: VerificationEvidence[];
}

/**
 * Trusted verification request binding all contextual parameters.
 */
export interface VerificationRequest {
	requestId?: string;
	projectId: string;
	milestoneId: string;
	taskId: string;
	attempt: number;
	acceptedPlanRevision: number;
	criterionId: string;
	criterionVersion: number;
	candidateTreeDigest: string;
	verifierDigest: string;
	command: string;
	args: string[];
	workingDirectory: string;
	environmentDescriptor: Record<string, string>;
	timeoutMs: number;
	authority: string;
	candidateRoot?: string;
}

export type VerificationRunStatus = "passed" | "failed" | "inconclusive" | "timeout" | "cancelled";

/**
 * Trusted record of an executed verification check.
 * Produced strictly by a supervised host executor outside actor-writable code.
 */
export interface VerificationRun {
	runId: string;
	request: VerificationRequest;
	status: VerificationRunStatus;
	exitCode: number | null;
	signal: string | null;
	stdoutArtifactHash: string | null;
	stderrArtifactHash: string | null;
	candidateDigestBefore: string;
	candidateDigestAfter: string;
	startedAt: string;
	completedAt: string;
	producerIdentity: string;
	/** Whether this run was executed and supervised by the runtime host verifier (vs untrusted external claim) */
	supervised?: boolean;
	/** Optional sha256 hash of the CaptureManifest recorded in ArtifactStore */
	captureManifestHash?: string | null;
}

const TRUSTED_AUTOMATED_PRODUCERS = new Set(["host:supervised-process", "host-executor"]);

/**
 * Validates whether a producer identity belongs to an accepted host-supervised verification executor.
 */
export function isTrustedAutomatedProducer(producer: string): boolean {
	if (!producer) return false;
	const untrusted = ["untrusted", "claim", "actor", "unknown", "external-claim", "external-evidence"];
	if (untrusted.includes(producer.toLowerCase())) return false;
	return (
		TRUSTED_AUTOMATED_PRODUCERS.has(producer) || producer.startsWith("host:") || producer.startsWith("supervised-")
	);
}

export type CriterionAssessmentStatus = "satisfied" | "failed" | "missing" | "stale" | "inconclusive";

export interface CriterionAssessment {
	criterionId: string;
	version: number;
	status: CriterionAssessmentStatus;
	reason: string;
	evidenceRunId?: string;
	evidenceRun?: VerificationRun;
}

export type MilestoneAssessmentStatus = "satisfied" | "failed" | "inconclusive" | "unverified";

export interface MilestoneAssessment {
	projectId: string;
	milestoneId: string;
	acceptedPlanRevision: number;
	candidateTreeDigest: string;
	overallStatus: MilestoneAssessmentStatus;
	criteria: Record<string, CriterionAssessment>;
	assessedAt: string;
}

/**
 * Injected interface for executing verification checks.
 * The CLI / host supplies an implementation; runtime never imports CLI.
 */
export interface VerificationExecutor {
	executeCheck(request: VerificationRequest): Promise<VerificationRun>;
}
