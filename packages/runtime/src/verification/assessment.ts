import { type ArtifactStore, isValidSha256 } from "../artifact-store.ts";
import type { Criterion } from "../project/types.ts";
import {
	type CriterionAssessment,
	isTrustedAutomatedProducer,
	type MilestoneAssessment,
	type MilestoneAssessmentStatus,
	type VerificationRun,
} from "./types.ts";

export interface AssessMilestoneOptions {
	projectId: string;
	milestoneId: string;
	acceptedPlanRevision: number;
	candidateTreeDigest: string;
	criteria: Criterion[];
	runs: VerificationRun[];
	artifactStore?: ArtifactStore;
	assessedAt?: string;
	expectedTaskId?: string;
}

/**
 * Resolves criteria for a milestone against trusted verification runs on an exact candidate workspace.
 *
 * Rules:
 * - Empty requirements fail closed (cannot pass with 0 criteria).
 * - Evidence must match exact accepted plan revision, criterion version, and candidate tree digest.
 * - An old pass cannot mask a later failing rerun for the same binding.
 * - Nonexistent referenced artifacts render verification inconclusive.
 * - Unsupervised/untrusted producer identities cannot satisfy automated checks.
 * - Drift between candidateDigestBefore and candidateDigestAfter renders verification inconclusive.
 */
export function assessMilestone(options: AssessMilestoneOptions): MilestoneAssessment {
	const assessedAt = options.assessedAt ?? new Date().toISOString();

	if (options.criteria.length === 0) {
		return {
			projectId: options.projectId,
			milestoneId: options.milestoneId,
			acceptedPlanRevision: options.acceptedPlanRevision,
			candidateTreeDigest: options.candidateTreeDigest,
			overallStatus: "failed",
			criteria: {},
			assessedAt,
		};
	}

	const assessedCriteria: Record<string, CriterionAssessment> = {};

	for (const criterion of options.criteria) {
		const matchingRuns = options.runs.filter(
			(r) =>
				r.request.projectId === options.projectId &&
				r.request.milestoneId === options.milestoneId &&
				r.request.criterionId === criterion.id,
		);

		if (matchingRuns.length === 0) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "missing",
				reason: "No verification runs found for criterion.",
			};
			continue;
		}

		// Sort runs chronologically: earliest to latest
		matchingRuns.sort((a, b) => {
			const timeA = new Date(a.startedAt).getTime();
			const timeB = new Date(b.startedAt).getTime();
			if (timeA !== timeB) return timeA - timeB;
			return a.request.attempt - b.request.attempt;
		});

		const latestRun = matchingRuns[matchingRuns.length - 1];

		// Check 1: Plan revision binding
		if (latestRun.request.acceptedPlanRevision !== options.acceptedPlanRevision) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "stale",
				reason: `Verification run bound to plan revision ${latestRun.request.acceptedPlanRevision}, current revision is ${options.acceptedPlanRevision}.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 2: Criterion version binding
		if (latestRun.request.criterionVersion !== criterion.version) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "stale",
				reason: `Verification run bound to criterion version ${latestRun.request.criterionVersion}, current version is ${criterion.version}.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 3: Candidate tree digest binding
		if (
			latestRun.request.candidateTreeDigest !== options.candidateTreeDigest ||
			latestRun.candidateDigestBefore !== options.candidateTreeDigest
		) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "stale",
				reason: `Verification run bound to candidate digest '${latestRun.request.candidateTreeDigest}', current candidate digest is '${options.candidateTreeDigest}'.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 4: Workspace dirty drift during check
		if (latestRun.candidateDigestBefore !== latestRun.candidateDigestAfter) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: "Candidate workspace was modified during verification execution (dirty drift).",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 5: Artifact integrity (source deletion/revocation or content modification makes evidence unavailable)
		if (latestRun.stdoutArtifactHash) {
			if (
				latestRun.stdoutArtifactHash.includes("..") ||
				latestRun.stdoutArtifactHash.includes("/") ||
				latestRun.stdoutArtifactHash.includes("\\")
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced stdout artifact '${latestRun.stdoutArtifactHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
			if (options.artifactStore) {
				if (!options.artifactStore.has(latestRun.stdoutArtifactHash)) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced stdout artifact '${latestRun.stdoutArtifactHash}' is missing from artifact store (deleted or revoked); evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
				const verification = options.artifactStore.verifyArtifact(latestRun.stdoutArtifactHash);
				if (!verification.valid) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced stdout artifact '${latestRun.stdoutArtifactHash}' failed integrity verification: ${verification.reason}; evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
			} else if (!isValidSha256(latestRun.stdoutArtifactHash)) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced stdout artifact '${latestRun.stdoutArtifactHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		if (latestRun.stderrArtifactHash) {
			if (
				latestRun.stderrArtifactHash.includes("..") ||
				latestRun.stderrArtifactHash.includes("/") ||
				latestRun.stderrArtifactHash.includes("\\")
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced stderr artifact '${latestRun.stderrArtifactHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
			if (options.artifactStore) {
				if (!options.artifactStore.has(latestRun.stderrArtifactHash)) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced stderr artifact '${latestRun.stderrArtifactHash}' is missing from artifact store (deleted or revoked); evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
				const verification = options.artifactStore.verifyArtifact(latestRun.stderrArtifactHash);
				if (!verification.valid) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced stderr artifact '${latestRun.stderrArtifactHash}' failed integrity verification: ${verification.reason}; evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
			} else if (!isValidSha256(latestRun.stderrArtifactHash)) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced stderr artifact '${latestRun.stderrArtifactHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		if (latestRun.captureManifestHash) {
			if (
				latestRun.captureManifestHash.includes("..") ||
				latestRun.captureManifestHash.includes("/") ||
				latestRun.captureManifestHash.includes("\\")
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced capture manifest '${latestRun.captureManifestHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
			if (options.artifactStore) {
				if (!options.artifactStore.has(latestRun.captureManifestHash)) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced capture manifest '${latestRun.captureManifestHash}' is missing from artifact store (deleted or revoked); evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
				const verification = options.artifactStore.verifyArtifact(latestRun.captureManifestHash);
				if (!verification.valid) {
					assessedCriteria[criterion.id] = {
						criterionId: criterion.id,
						version: criterion.version,
						status: "inconclusive",
						reason: `Referenced capture manifest '${latestRun.captureManifestHash}' failed integrity verification: ${verification.reason}; evidence unavailable.`,
						evidenceRunId: latestRun.runId,
						evidenceRun: latestRun,
					};
					continue;
				}
			} else if (!isValidSha256(latestRun.captureManifestHash)) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Referenced capture manifest '${latestRun.captureManifestHash}' has invalid digest syntax or traversal characters.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		// Check 5b: Task binding (if expectedTaskId is specified for automated checks)
		if (
			criterion.evidenceClass !== "inspection" &&
			options.expectedTaskId &&
			latestRun.request.taskId &&
			latestRun.request.taskId !== options.expectedTaskId
		) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: `Verification run bound to task '${latestRun.request.taskId}', expected '${options.expectedTaskId}'.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 5c: Verifier specification binding
		if (criterion.specification && typeof criterion.specification === "object") {
			const expectedCommand =
				typeof criterion.specification.command === "string" ? criterion.specification.command : undefined;
			if (expectedCommand && latestRun.request.command !== expectedCommand) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Verification run executed command '${latestRun.request.command}', expected '${expectedCommand}' per criterion specification.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		// Check 5d: Future timestamp check (anti-forgery / clock-skew guard)
		const assessmentTime = new Date(assessedAt).getTime();
		const completedTime = new Date(latestRun.completedAt).getTime();
		if (Number.isFinite(completedTime) && completedTime > assessmentTime + 60000) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: `Verification run has future completion timestamp '${latestRun.completedAt}' relative to assessment time '${assessedAt}'.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 5e: Security requirement policy digest binding
		if (criterion.evidenceClass === "security-verification" && criterion.securityRequirement) {
			const expectedPolicyDigest = criterion.securityRequirement.policyDigest;
			const runPolicyDigest =
				latestRun.request.environmentDescriptor?.policyDigest ??
				(latestRun.request.environmentDescriptor?.SECURITY_POLICY_DIGEST as string | undefined);
			if (runPolicyDigest && runPolicyDigest !== expectedPolicyDigest) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Verification run bound to policy digest '${runPolicyDigest}', expected '${expectedPolicyDigest}' per accepted securityRequirement.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		// Check 6: Supervised host execution and producer identity
		if (latestRun.supervised === false) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason:
					"Verification record was ingested as an unverified external claim, not produced by a supervised host executor.",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		if (criterion.evidenceClass === "inspection") {
			if (
				!latestRun.producerIdentity ||
				latestRun.producerIdentity === "untrusted" ||
				latestRun.producerIdentity === "claim"
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Inspection criterion requires reviewer identity and provenance; received untrusted '${latestRun.producerIdentity}'.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		} else {
			// Automated check classes cannot be satisfied by human inspection
			if (
				latestRun.producerIdentity.startsWith("human:") ||
				latestRun.producerIdentity === "human-reviewer" ||
				latestRun.producerIdentity === "inspection"
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Inspection evidence cannot satisfy automated criterion '${criterion.id}' with evidence class '${criterion.evidenceClass}'.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}

			if (
				!latestRun.producerIdentity ||
				latestRun.producerIdentity === "untrusted" ||
				latestRun.producerIdentity === "claim" ||
				latestRun.producerIdentity === "actor" ||
				!isTrustedAutomatedProducer(latestRun.producerIdentity)
			) {
				assessedCriteria[criterion.id] = {
					criterionId: criterion.id,
					version: criterion.version,
					status: "inconclusive",
					reason: `Untrusted producer identity '${latestRun.producerIdentity}'. Automated verification requires host-supervised producer.`,
					evidenceRunId: latestRun.runId,
					evidenceRun: latestRun,
				};
				continue;
			}
		}

		// Check 6b: Contradictory run status vs observed exit code and signal
		if (latestRun.status === "passed" && (latestRun.exitCode !== 0 || latestRun.signal !== null)) {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "failed",
				reason: `Contradictory verification run: status claims 'passed' but observed exit code is ${latestRun.exitCode}${latestRun.signal ? ` (signal: ${latestRun.signal})` : ""}.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
			continue;
		}

		// Check 7: Run status
		if (latestRun.status === "failed") {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "failed",
				reason: `Latest verification run failed with exit code ${latestRun.exitCode}.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		} else if (latestRun.status === "timeout") {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: "Verification run timed out.",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		} else if (latestRun.status === "cancelled") {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: "Verification run was cancelled.",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		} else if (latestRun.status === "inconclusive") {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: "Verification run was inconclusive (process failed before checks executed).",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		} else if (latestRun.status === "passed") {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "satisfied",
				reason: "Verified by trusted check.",
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		} else {
			assessedCriteria[criterion.id] = {
				criterionId: criterion.id,
				version: criterion.version,
				status: "inconclusive",
				reason: `Unknown verification run status '${latestRun.status}'.`,
				evidenceRunId: latestRun.runId,
				evidenceRun: latestRun,
			};
		}
	}

	// Calculate overall milestone status
	const statuses = Object.values(assessedCriteria).map((c) => c.status);
	let overallStatus: MilestoneAssessmentStatus = "satisfied";

	if (statuses.some((s) => s === "failed")) {
		overallStatus = "failed";
	} else if (statuses.some((s) => s === "missing" || s === "stale")) {
		overallStatus = "unverified";
	} else if (statuses.some((s) => s === "inconclusive")) {
		overallStatus = "inconclusive";
	} else if (statuses.every((s) => s === "satisfied")) {
		overallStatus = "satisfied";
	} else {
		overallStatus = "unverified";
	}

	return {
		projectId: options.projectId,
		milestoneId: options.milestoneId,
		acceptedPlanRevision: options.acceptedPlanRevision,
		candidateTreeDigest: options.candidateTreeDigest,
		overallStatus,
		criteria: assessedCriteria,
		assessedAt,
	};
}
