import type { Capability } from "../capability-policy.ts";

export type SupportedHostEngine = "bwrap" | "process";

export type WorkerState = "pending-enrollment" | "active" | "draining" | "revoked" | "expired";

export type JobState =
	| "queued"
	| "offered"
	| "leased"
	| "running"
	| "uploading"
	| "settled"
	| "cancelled"
	| "needs-reconciliation"
	| "rejected";

export type ArtifactState = "declared" | "transferring" | "verified" | "committed" | "rejected";

export interface WorkerIdentity {
	workerId: string;
	publicKey: string;
	supportedHostEngines: SupportedHostEngine[];
	platform: string;
	labels: Record<string, string>;
	maxCapabilities: Capability[];
	enrolledAt: string;
	expiresAt: string;
	status: WorkerState;
}

export interface EnrollmentToken {
	tokenId: string;
	secretHash: string;
	maxCapabilities: Capability[];
	labels?: Record<string, string>;
	expiresAt: string;
	singleUse: boolean;
	used: boolean;
}

export interface RemoteEnvelope<T> {
	version: "1.0";
	controllerId: string;
	targetWorkerId: string;
	payloadDigest: string;
	nonce: string;
	timestamp: string;
	signature: string;
	payload: T;
}

export interface RemoteJob {
	jobId: string;
	taskId: string;
	attempt: number;
	leaseToken?: string | null;
	fencingToken: number;
	state: JobState;
	controllerId: string;
	workerId: string | null;
	envelope?: RemoteEnvelope<unknown> | null;
	expiresAt?: string | null;
	createdAt: string;
}

export interface RemoteLease {
	leaseId: string;
	jobId: string;
	workerId: string;
	fencingToken: number;
	leasedAt: string;
	expiresAt: string;
	heartbeatAt: string;
}

export interface RemoteArtifactManifestItem {
	digest: string;
	sizeBytes: number;
	mediaType: string;
	filename: string;
	state: ArtifactState;
}

export interface RemoteArtifactManifest {
	artifacts: RemoteArtifactManifestItem[];
}

export interface RemoteExecutionUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	cost: number | null;
	durationMs: number;
}

export interface RemoteResult {
	jobId: string;
	workerId: string;
	fencingToken: number;
	status: "completed" | "failed" | "aborted";
	candidateDigest: string;
	artifacts: string[];
	executionUsage: RemoteExecutionUsage;
	reason?: string;
}

export interface IssueEnrollmentTokenOptions {
	tokenId?: string;
	secret?: string;
	maxCapabilities: Capability[];
	labels?: Record<string, string>;
	expiresInMs?: number;
	expiresAt?: string;
	singleUse?: boolean;
}

export interface EnrollWorkerRequest {
	workerId: string;
	tokenId: string;
	secret: string;
	publicKey: string;
	supportedHostEngines: SupportedHostEngine[];
	platform: string;
	requestedCapabilities?: Capability[];
	labels?: Record<string, string>;
	expiresInMs?: number;
}

export interface CreateEnvelopeOptions<T> {
	controllerId: string;
	targetWorkerId: string;
	payload: T;
	secretOrKey: string;
	nonce?: string;
	timestamp?: string;
}

export interface VerifyEnvelopeOptions {
	secretOrKey: string;
	expectedTargetWorkerId?: string;
	expectedControllerId?: string;
	maxAgeMs?: number;
	allowClockSkewMs?: number;
	checkReplay?: boolean;
}

export interface CreateRemoteJobOptions {
	jobId: string;
	taskId: string;
	attempt?: number;
	controllerId: string;
	envelope?: RemoteEnvelope<unknown> | null;
	expiresAt?: string | null;
}

export interface ArtifactChunkDescriptor {
	chunkIndex: number;
	totalChunks: number;
	chunkDigest: string;
	data: Buffer | Uint8Array;
}
