export type OrgRole = "owner" | "admin" | "operator" | "reviewer" | "viewer";

export type PrincipalType = "user" | "service_principal" | "worker";

export type MembershipStatus = "active" | "suspended";

export type TrustClass = "isolated" | "unrestricted";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

export interface Principal {
	id: string;
	orgId: string;
	type: PrincipalType;
	subject: string;
	name: string;
}

export interface Organization {
	id: string;
	name: string;
	createdAt: string;
}

export interface Membership {
	orgId: string;
	principalId: string;
	role: OrgRole;
	status: MembershipStatus;
	repositoryScopes?: string[];
	environmentScopes?: string[];
}

export interface Repository {
	id: string;
	orgId: string;
	name: string;
	defaultPolicyId?: string;
}

export interface Environment {
	id: string;
	orgId: string;
	name: string;
	trustClass: TrustClass;
}

export interface ApprovalEntry {
	approverId: string;
	approvedAt: string;
	reason?: string;
}

export interface ApprovalRequest {
	id: string;
	orgId: string;
	operation: string;
	requesterId: string;
	candidateDigest: string;
	planDigest: string;
	requiredQuorum: number;
	approvals: ApprovalEntry[];
	status: ApprovalStatus;
	expiresAt: string;
	createdAt: string;
	policyDigest?: string;
	rejectionReason?: string;
	rejectedBy?: string;
}

export interface AuditEvent {
	id: string;
	orgId: string;
	actorId: string;
	action: string;
	resourceType: string;
	resourceId: string;
	timestamp: string;
	details: Record<string, unknown>;
	policyDigest?: string;
}

export interface PolicyRecord {
	id: string;
	orgId: string;
	name: string;
	version: number;
	digest: string;
	rules: Record<string, unknown>;
	createdAt: string;
}

export interface EvidenceRecord {
	id: string;
	orgId: string;
	digest: string;
	size: number;
	type: string;
	classification: "public" | "internal" | "confidential" | "restricted";
	producer: string;
	taskId?: string;
	createdAt: string;
	metadata?: Record<string, unknown>;
}

export interface SignedAccessToken {
	token: string;
	resourceId: string;
	orgId: string;
	expiresAt: string;
	signature: string;
	scope?: string;
}

export interface ExportManifest {
	organization: Organization;
	exportedAt: string;
	checksum: string;
	resources: {
		repositories: Repository[];
		environments: Environment[];
		policies: PolicyRecord[];
		artifacts: EvidenceRecord[];
	};
	auditTrail: AuditEvent[];
}

export interface AuthorizationRequest {
	actorId: string;
	orgId: string;
	action: string;
	resourceType: string;
	resourceId?: string;
	repositoryId?: string;
	environmentId?: string;
	context?: Record<string, unknown>;
}

export interface AuthorizationDecision {
	decision: "allow" | "deny";
	actorId: string;
	orgId: string;
	action: string;
	resourceType: string;
	resourceId?: string;
	reason: string;
	policyDigest?: string;
	timestamp: string;
}
