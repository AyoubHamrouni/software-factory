import { createHash, randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import type { ArtifactStore } from "../artifact-store.ts";
import { ProjectNotFoundError, ProjectStateError, type ProjectStore, ValidationError } from "../project/store.ts";
import type { Criterion } from "../project/types.ts";
import { assessMilestone } from "./assessment.ts";
import {
	CandidateDigestMismatchError,
	CandidateWorkspaceIntegrityError,
	type CaptureFailure,
	CaptureIntegrityError,
	type CaptureManifest,
	type CaptureManifestEntry,
	type CaptureWorkspaceOptions,
	captureWorkspace,
	computeWorkspaceTreeDigest,
	DEFAULT_WORKSPACE_EXCLUDES,
	InvalidWorkingDirectoryError,
	MissingCandidateRootError,
	SymlinkEscapeError,
	TRANSIENT_FILE_EXTENSIONS,
} from "./manifest.ts";
import type {
	MilestoneAssessment,
	VerificationExecutor,
	VerificationRequest,
	VerificationRun,
	VerificationRunStatus,
} from "./types.ts";

export {
	computeWorkspaceTreeDigest,
	captureWorkspace,
	CandidateWorkspaceIntegrityError,
	MissingCandidateRootError,
	SymlinkEscapeError,
	CaptureIntegrityError,
	CandidateDigestMismatchError,
	InvalidWorkingDirectoryError,
	DEFAULT_WORKSPACE_EXCLUDES,
	TRANSIENT_FILE_EXTENSIONS,
};
export type { CaptureManifest, CaptureManifestEntry, CaptureFailure, CaptureWorkspaceOptions };

export interface VerifyMilestoneOptions {
	projectId: string;
	milestoneId: string;
	executor: VerificationExecutor;
	artifactStore: ArtifactStore;
	projectStore: ProjectStore;
	candidateWorkspaceDir: string;
	candidateTreeDigest?: string;
	authority?: string;
	assessedAt?: string;
	securityVerifier?: (request: {
		projectId: string;
		milestoneId: string;
		criterion: Criterion;
		attempt: number;
		candidateRoot: string;
		candidateTreeDigest: string;
		acceptedPlanRevision: number;
	}) => Promise<VerificationRun>;
}

/**
 * Coordinates the execution of milestone checks and assessment generation.
 *
 * Integrity rules:
 * - Candidate workspace root must exist and be observed directly (caller digest cannot bypass observation).
 * - Caller-provided candidateTreeDigest must match the observed workspace digest.
 * - Check working directory (cwd) is separated from candidate root and confined within it.
 * - Subdirectory checks bind the entire candidate workspace digest.
 */
export async function verifyMilestone(options: VerifyMilestoneOptions): Promise<MilestoneAssessment> {
	const project = options.projectStore.getProject(options.projectId);
	if (!project) {
		throw new ProjectNotFoundError(`Project '${options.projectId}' not found`);
	}
	if (project.lifecycle === "paused" || project.lifecycle === "archived") {
		throw new ProjectStateError(`Cannot verify milestone for project in '${project.lifecycle}' state`);
	}

	const milestone = project.milestones[options.milestoneId];
	if (!milestone) {
		throw new ValidationError(`Milestone '${options.milestoneId}' not found in project '${options.projectId}'`);
	}

	// Always observe candidate workspace directly — caller digest cannot bypass observation
	const candidateRoot = resolve(options.candidateWorkspaceDir);
	const manifestBefore = captureWorkspace(candidateRoot);
	const observedDigestBefore = manifestBefore.treeDigest;

	if (options.candidateTreeDigest !== undefined && options.candidateTreeDigest !== observedDigestBefore) {
		throw new CandidateDigestMismatchError(
			`Caller candidateTreeDigest '${options.candidateTreeDigest}' does not match observed workspace digest '${observedDigestBefore}'`,
		);
	}

	const treeDigestBefore = observedDigestBefore;

	// Optionally store capture manifest as evidence artifact
	let captureManifestHash: string | null = null;
	if (options.artifactStore) {
		const manifestRef = options.artifactStore.putText(JSON.stringify(manifestBefore, null, 2), "application/json");
		captureManifestHash = manifestRef.sha256;
	}

	// Find linked task for this milestone if one exists
	const linkedTask = Object.values(project.taskLinks).find((l) => l.milestoneId === options.milestoneId);
	const taskId = linkedTask ? linkedTask.taskId : `task-for-${options.milestoneId}`;

	// Execute checks for each criterion in the milestone
	for (const criterion of milestone.criteria) {
		if (criterion.evidenceClass === "inspection") {
			// Inspection criteria are verified via human review, not automated command execution
			continue;
		}

		const attempt = options.projectStore.getNextVerificationAttempt
			? options.projectStore.getNextVerificationAttempt(options.projectId, options.milestoneId, criterion.id)
			: options.projectStore
					.getVerificationRuns(options.projectId, options.milestoneId)
					.filter((r) => r.request.criterionId === criterion.id).length + 1;

		if (criterion.evidenceClass === "security-verification") {
			if (options.securityVerifier) {
				const secRun = await options.securityVerifier({
					projectId: options.projectId,
					milestoneId: options.milestoneId,
					criterion,
					attempt,
					candidateRoot,
					candidateTreeDigest: treeDigestBefore,
					acceptedPlanRevision: project.acceptedPlanRevision,
				});
				options.projectStore.recordVerificationRun(secRun);
				continue;
			}
		}

		const spec = criterion.specification ?? {};
		const command = typeof spec.command === "string" ? spec.command : undefined;

		if (!command) {
			// No executable command in criterion specification -> inconclusive check
			const requestId = randomUUID();
			const inconclusiveRun: VerificationRun = {
				runId: randomUUID(),
				request: {
					requestId,
					projectId: options.projectId,
					milestoneId: options.milestoneId,
					taskId,
					attempt,
					acceptedPlanRevision: project.acceptedPlanRevision,
					criterionId: criterion.id,
					criterionVersion: criterion.version,
					candidateRoot,
					candidateTreeDigest: treeDigestBefore,
					verifierDigest: createHash("sha256").update("no-command").digest("hex"),
					command: "",
					args: [],
					workingDirectory: candidateRoot,
					environmentDescriptor: {},
					timeoutMs: 0,
					authority: options.authority ?? "policy:local",
				},
				status: "inconclusive",
				exitCode: null,
				signal: null,
				stdoutArtifactHash: null,
				stderrArtifactHash: null,
				candidateDigestBefore: treeDigestBefore,
				candidateDigestAfter: treeDigestBefore,
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				producerIdentity: "host:supervised-process",
				supervised: true,
				captureManifestHash,
			};
			options.projectStore.recordVerificationRun(inconclusiveRun);
			continue;
		}

		const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
		const rawCwd = typeof spec.cwd === "string" ? spec.cwd : ".";
		const cwd = resolve(candidateRoot, rawCwd);

		// Path confinement: check cwd must not escape candidate root
		if (!cwd.startsWith(`${candidateRoot}/`) && cwd !== candidateRoot) {
			throw new InvalidWorkingDirectoryError(
				`Check working directory '${rawCwd}' resolves outside candidate workspace root '${candidateRoot}'`,
			);
		}

		const env = typeof spec.env === "object" && spec.env ? (spec.env as Record<string, string>) : {};
		const timeoutMs = typeof spec.timeoutMs === "number" ? spec.timeoutMs : 30000;

		const verifierDigest = createHash("sha256")
			.update(
				JSON.stringify({
					command,
					args,
					cwd: relative(candidateRoot, cwd),
					env,
					timeoutMs,
				}),
			)
			.digest("hex");

		const requestId = randomUUID();
		const checkRequest: VerificationRequest = {
			requestId,
			projectId: options.projectId,
			milestoneId: options.milestoneId,
			taskId,
			attempt,
			acceptedPlanRevision: project.acceptedPlanRevision,
			criterionId: criterion.id,
			criterionVersion: criterion.version,
			candidateRoot,
			candidateTreeDigest: treeDigestBefore,
			verifierDigest,
			command,
			args,
			workingDirectory: cwd,
			environmentDescriptor: env,
			timeoutMs,
			authority: options.authority ?? "policy:local",
		};

		const runResult = await options.executor.executeCheck(checkRequest);

		// Validate returned result against the issued request
		const matchesIssued =
			runResult.request &&
			(!runResult.request.requestId || runResult.request.requestId === checkRequest.requestId) &&
			runResult.request.projectId === checkRequest.projectId &&
			runResult.request.milestoneId === checkRequest.milestoneId &&
			runResult.request.taskId === checkRequest.taskId &&
			runResult.request.criterionId === checkRequest.criterionId &&
			runResult.request.criterionVersion === checkRequest.criterionVersion &&
			runResult.request.acceptedPlanRevision === checkRequest.acceptedPlanRevision &&
			runResult.request.candidateTreeDigest === checkRequest.candidateTreeDigest &&
			runResult.request.verifierDigest === checkRequest.verifierDigest &&
			runResult.request.command === checkRequest.command;

		let derivedStatus: VerificationRunStatus = runResult.status;
		if (runResult.signal !== null) {
			derivedStatus =
				runResult.status === "timeout" || runResult.status === "cancelled" ? runResult.status : "failed";
		} else if (runResult.exitCode !== null && runResult.exitCode !== 0) {
			derivedStatus = "failed";
		} else if (runResult.exitCode === 0) {
			derivedStatus = "passed";
		} else if (runResult.status === "passed" && (runResult.exitCode !== 0 || runResult.signal !== null)) {
			derivedStatus = "failed";
		}

		if (!matchesIssued) {
			derivedStatus = "inconclusive";
		}

		// Re-observe candidate workspace to detect any mutations or drift during check
		const manifestAfter = captureWorkspace(candidateRoot);
		const observedDigestAfter = manifestAfter.treeDigest;

		let candidateDigestAfter = runResult.candidateDigestAfter;
		if (observedDigestAfter !== treeDigestBefore) {
			candidateDigestAfter = observedDigestAfter;
		}

		const verifiedRun: VerificationRun = {
			...runResult,
			request: {
				...runResult.request,
				requestId,
				candidateRoot,
			},
			candidateDigestBefore: treeDigestBefore,
			candidateDigestAfter,
			status: derivedStatus,
			supervised: true,
			producerIdentity: runResult.producerIdentity || "host:supervised-process",
			captureManifestHash,
		};

		options.projectStore.recordVerificationRun(verifiedRun);
	}

	// Retrieve all verification runs for this milestone to assess
	const allRuns = options.projectStore.getVerificationRuns(options.projectId, options.milestoneId);

	return assessMilestone({
		projectId: options.projectId,
		milestoneId: options.milestoneId,
		acceptedPlanRevision: project.acceptedPlanRevision,
		candidateTreeDigest: treeDigestBefore,
		criteria: milestone.criteria,
		runs: allRuns,
		artifactStore: options.artifactStore,
		assessedAt: options.assessedAt,
		expectedTaskId: taskId,
	});
}

export const VerificationRunner = {
	verifyMilestone,
};
