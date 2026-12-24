export interface WriteLease {
	id: string;
	taskId: string;
	resourcePath: string;
	acquiredAt: string;
	expiresAt: string;
	status: "active" | "released" | "expired";
}

export interface MergeReviewRequest {
	subtaskId: string;
	parentTaskId: string;
	worktreePath: string;
	parentWorkspacePath: string;
	diffArtifactId: string;
	verificationEvidenceId: string;
	requireTrustedVerification?: boolean;
}

export interface MergeReviewResult {
	approved: boolean;
	merged: boolean;
	reason: string;
}
