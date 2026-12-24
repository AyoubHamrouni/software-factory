import type { Capability, CapabilityGrant } from "../capability-policy.ts";
import type { EngineeringTaskSnapshot, SubtaskDelegationContract, TaskStore } from "../task-store.ts";

export const CURRENT_WORKER_PROTOCOL_VERSION = "1.0";

export interface WorkerHandoffPackage {
	protocolVersion?: string;
	taskId: string;
	parentTaskId?: string;
	snapshot: EngineeringTaskSnapshot;
	contract: SubtaskDelegationContract;
	artifacts: Record<string, unknown>;
}

export interface WorkerArtifactItem {
	id: string;
	content: string;
	mediaType?: string;
}

export interface WorkerVerificationItem {
	evidenceId: string;
	passed: boolean;
	details?: Record<string, unknown>;
}

export interface WorkerResultPackage {
	subtaskId: string;
	status: "completed" | "failed" | "aborted";
	artifacts: WorkerArtifactItem[];
	verifications: WorkerVerificationItem[];
	output?: unknown;
	reason?: string;
}

export interface WorkerExecutionLimits {
	maxOutputBytes?: number;
}

export interface WorkerExecutionOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	limits?: WorkerExecutionLimits;
}

export interface WorkerClient {
	execute(handoff: WorkerHandoffPackage, options?: WorkerExecutionOptions): Promise<WorkerResultPackage>;
}

export function validateHandoffPackage(handoff: unknown): WorkerHandoffPackage {
	if (!handoff || typeof handoff !== "object") {
		throw new Error("Invalid handoff package: expected an object");
	}
	const pkg = handoff as Record<string, unknown>;
	const version = pkg.protocolVersion ?? CURRENT_WORKER_PROTOCOL_VERSION;
	if (version !== CURRENT_WORKER_PROTOCOL_VERSION) {
		throw new Error(
			`Protocol version skew: unsupported protocol version '${String(version)}', expected '${CURRENT_WORKER_PROTOCOL_VERSION}'`,
		);
	}
	if (typeof pkg.taskId !== "string" || !pkg.taskId.trim()) {
		throw new Error("Invalid handoff package: missing or empty taskId");
	}
	if (pkg.parentTaskId !== undefined && typeof pkg.parentTaskId !== "string") {
		throw new Error("Invalid handoff package: invalid parentTaskId");
	}
	if (!pkg.snapshot || typeof pkg.snapshot !== "object") {
		throw new Error("Invalid handoff package: missing snapshot");
	}
	const snapshot = pkg.snapshot as Partial<EngineeringTaskSnapshot>;
	if (snapshot.schemaVersion !== 2 || typeof snapshot.id !== "string") {
		throw new Error("Invalid handoff package: invalid snapshot schema");
	}
	if (!pkg.contract || typeof pkg.contract !== "object") {
		throw new Error("Invalid handoff package: missing contract");
	}
	const contract = pkg.contract as Partial<SubtaskDelegationContract>;
	if (!contract.authority || !Array.isArray(contract.authority.capabilities)) {
		throw new Error("Invalid handoff package: contract missing authority capabilities");
	}
	if (!pkg.artifacts || typeof pkg.artifacts !== "object" || Array.isArray(pkg.artifacts)) {
		throw new Error("Invalid handoff package: artifacts must be a record");
	}

	return {
		protocolVersion: typeof version === "string" ? version : CURRENT_WORKER_PROTOCOL_VERSION,
		taskId: pkg.taskId,
		...(typeof pkg.parentTaskId === "string" ? { parentTaskId: pkg.parentTaskId } : {}),
		snapshot: pkg.snapshot as EngineeringTaskSnapshot,
		contract: pkg.contract as SubtaskDelegationContract,
		artifacts: pkg.artifacts as Record<string, unknown>,
	};
}

export function validateWorkerTrust(
	handoff: WorkerHandoffPackage,
	parentAuthority?: CapabilityGrant | Set<Capability> | Capability[],
): void {
	if (!parentAuthority) return;

	let parentCaps: Set<Capability>;
	if (parentAuthority instanceof Set) {
		parentCaps = parentAuthority;
	} else if (Array.isArray(parentAuthority)) {
		parentCaps = new Set(parentAuthority);
	} else {
		parentCaps = new Set(parentAuthority.capabilities);
	}

	const requested = handoff.contract.authority.capabilities;
	const escalated = requested.filter((cap) => !parentCaps.has(cap));
	if (escalated.length > 0) {
		throw new Error(
			`Worker trust violation: monotonic grant containment failure. Subtask requested [${escalated.join(
				", ",
			)}] which exceeds parent granted capabilities [${Array.from(parentCaps).join(", ")}]`,
		);
	}
}

export function validateWorkerResult(result: unknown): WorkerResultPackage {
	if (!result || typeof result !== "object") {
		throw new Error("Invalid worker result: expected an object");
	}
	const res = result as Record<string, unknown>;
	if (typeof res.subtaskId !== "string" || !res.subtaskId.trim()) {
		throw new Error("Invalid worker result: missing subtaskId");
	}
	if (res.status !== "completed" && res.status !== "failed" && res.status !== "aborted") {
		throw new Error(`Invalid worker result: unknown status '${String(res.status)}'`);
	}
	if (!Array.isArray(res.artifacts)) {
		throw new Error("Invalid worker result: artifacts must be an array");
	}
	for (const art of res.artifacts) {
		if (!art || typeof art !== "object" || typeof art.id !== "string" || typeof art.content !== "string") {
			throw new Error("Invalid worker result: each artifact must have string id and content");
		}
	}
	if (!Array.isArray(res.verifications)) {
		throw new Error("Invalid worker result: verifications must be an array");
	}
	for (const ver of res.verifications) {
		if (!ver || typeof ver !== "object" || typeof ver.evidenceId !== "string" || typeof ver.passed !== "boolean") {
			throw new Error("Invalid worker result: each verification must have string evidenceId and boolean passed");
		}
	}

	return {
		subtaskId: res.subtaskId,
		status: res.status,
		artifacts: res.artifacts as WorkerArtifactItem[],
		verifications: res.verifications as WorkerVerificationItem[],
		...(res.output !== undefined ? { output: res.output } : {}),
		...(typeof res.reason === "string" ? { reason: res.reason } : {}),
	};
}

export interface EvidenceVerificationResult {
	valid: boolean;
	reason?: string;
	missingEvidence?: string[];
	failedEvidence?: string[];
}

export function verifyWorkerResultEvidence(
	contract: SubtaskDelegationContract,
	result: WorkerResultPackage,
): EvidenceVerificationResult {
	if (result.status !== "completed") {
		return {
			valid: false,
			reason: `Worker result status is '${result.status}' (expected 'completed')`,
		};
	}

	const expected = contract.expectedEvidence ?? [];
	if (expected.length === 0) {
		return { valid: true };
	}

	const verificationMap = new Map<string, boolean>();
	for (const v of result.verifications) {
		verificationMap.set(v.evidenceId, v.passed);
	}

	const artifactIds = new Set<string>();
	for (const a of result.artifacts) {
		artifactIds.add(a.id);
	}

	const missing: string[] = [];
	const failed: string[] = [];

	for (const item of expected) {
		const hasVerification = verificationMap.has(item);
		const hasArtifact = artifactIds.has(item);

		if (!hasVerification && !hasArtifact) {
			missing.push(item);
		} else if (hasVerification && verificationMap.get(item) === false) {
			failed.push(item);
		}
	}

	if (missing.length > 0 || failed.length > 0) {
		const reasons: string[] = [];
		if (missing.length > 0) {
			reasons.push(`Missing expected evidence: [${missing.join(", ")}]`);
		}
		if (failed.length > 0) {
			reasons.push(`Failed verification evidence: [${failed.join(", ")}]`);
		}
		return {
			valid: false,
			reason: reasons.join("; "),
			missingEvidence: missing.length > 0 ? missing : undefined,
			failedEvidence: failed.length > 0 ? failed : undefined,
		};
	}

	return { valid: true };
}

export interface AcceptWorkerResultOptions {
	store?: TaskStore;
}

export interface ParentAcceptanceResult {
	accepted: boolean;
	reason?: string;
}

export function acceptWorkerResult(
	handoff: WorkerHandoffPackage,
	result: unknown,
	options?: AcceptWorkerResultOptions,
): ParentAcceptanceResult {
	const validatedResult = validateWorkerResult(result);
	if (validatedResult.subtaskId !== handoff.taskId) {
		return {
			accepted: false,
			reason: `Subtask ID mismatch: expected '${handoff.taskId}', got '${validatedResult.subtaskId}'`,
		};
	}

	const evidenceCheck = verifyWorkerResultEvidence(handoff.contract, validatedResult);
	if (!evidenceCheck.valid) {
		return {
			accepted: false,
			reason: evidenceCheck.reason ?? "Evidence validation failed",
		};
	}

	if (options?.store) {
		const store = options.store;
		for (const art of validatedResult.artifacts) {
			store.recordArtifact(handoff.taskId, art.id, {
				content: art.content,
				...(art.mediaType ? { mediaType: art.mediaType } : {}),
			});
		}
		for (const ver of validatedResult.verifications) {
			store.recordVerification(handoff.taskId, ver.evidenceId, {
				passed: ver.passed,
				trusted: false,
				source: "worker-claim",
				...(ver.details ? { details: ver.details } : {}),
			});
		}
	}

	return { accepted: true };
}
