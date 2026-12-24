import { DatabaseSync } from "node:sqlite";
import { SqliteConnection, type SqliteDatabaseConstructor } from "../storage/sqlite.ts";
import type {
	ApprovalEntry,
	ApprovalRequest,
	ApprovalStatus,
	AuditEvent,
	Environment,
	EvidenceRecord,
	Membership,
	Organization,
	PolicyRecord,
	Principal,
	Repository,
} from "./types.ts";

export class TenantIsolationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TenantIsolationError";
	}
}

export class ResourceNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ResourceNotFoundError";
	}
}

export class DuplicateResourceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DuplicateResourceError";
	}
}

export interface AuditEventFilter {
	actorId?: string;
	resourceType?: string;
	action?: string;
	since?: string;
}

export interface IdempotencyRecord {
	orgId: string;
	key: string;
	statusCode: number;
	response: unknown;
	createdAt: string;
}

export class ControlPlaneStore {
	private readonly conn: SqliteConnection;
	private readonly ownsConnection: boolean;
	private closed = false;

	constructor(connection?: SqliteConnection, ownsConnection = false) {
		if (connection) {
			this.conn = connection;
			this.ownsConnection = ownsConnection;
		} else {
			const Database = process.versions.bun
				? ((globalThis as unknown as { bun?: { Database?: typeof DatabaseSync } }).bun?.Database ?? DatabaseSync)
				: DatabaseSync;
			if (!Database) {
				throw new Error("SQLite DatabaseSync is not available");
			}
			this.conn = new SqliteConnection(":memory:", Database as unknown as SqliteDatabaseConstructor);
			this.ownsConnection = true;
		}
		this.migrate();
	}

	static async open(databasePath = ":memory:"): Promise<ControlPlaneStore> {
		const conn = await SqliteConnection.open(databasePath);
		return new ControlPlaneStore(conn, true);
	}

	static fromConnection(connection: SqliteConnection): ControlPlaneStore {
		return new ControlPlaneStore(connection, false);
	}

	private migrate(): void {
		this.conn.exec(`
			CREATE TABLE IF NOT EXISTS cp_organizations (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS cp_principals (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				type TEXT NOT NULL,
				subject TEXT NOT NULL,
				name TEXT NOT NULL,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_memberships (
				org_id TEXT NOT NULL,
				principal_id TEXT NOT NULL,
				role TEXT NOT NULL,
				status TEXT NOT NULL,
				repository_scopes TEXT,
				environment_scopes TEXT,
				PRIMARY KEY (org_id, principal_id)
			);

			CREATE TABLE IF NOT EXISTS cp_repositories (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				name TEXT NOT NULL,
				default_policy_id TEXT,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_environments (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				name TEXT NOT NULL,
				trust_class TEXT NOT NULL,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_policies (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				name TEXT NOT NULL,
				version INTEGER NOT NULL,
				digest TEXT NOT NULL,
				rules TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_evidence (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				digest TEXT NOT NULL,
				size INTEGER NOT NULL,
				type TEXT NOT NULL,
				classification TEXT NOT NULL,
				producer TEXT NOT NULL,
				task_id TEXT,
				metadata TEXT,
				created_at TEXT NOT NULL,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_approval_requests (
				id TEXT NOT NULL,
				org_id TEXT NOT NULL,
				operation TEXT NOT NULL,
				requester_id TEXT NOT NULL,
				candidate_digest TEXT NOT NULL,
				plan_digest TEXT NOT NULL,
				required_quorum INTEGER NOT NULL,
				approvals TEXT NOT NULL,
				status TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				created_at TEXT NOT NULL,
				policy_digest TEXT,
				rejection_reason TEXT,
				rejected_by TEXT,
				PRIMARY KEY (org_id, id)
			);

			CREATE TABLE IF NOT EXISTS cp_audit_events (
				id TEXT PRIMARY KEY,
				org_id TEXT NOT NULL,
				actor_id TEXT NOT NULL,
				action TEXT NOT NULL,
				resource_type TEXT NOT NULL,
				resource_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				details TEXT NOT NULL,
				policy_digest TEXT
			);

			CREATE INDEX IF NOT EXISTS idx_cp_audit_org_time ON cp_audit_events (org_id, timestamp);

			CREATE TABLE IF NOT EXISTS cp_idempotency_records (
				org_id TEXT NOT NULL,
				key TEXT NOT NULL,
				status_code INTEGER NOT NULL,
				response TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (org_id, key)
			);
		`);
	}

	transaction<T>(operation: () => T): T {
		return this.conn.transaction(operation);
	}

	close(): void {
		if (this.closed) return;
		if (this.ownsConnection) {
			this.conn.close();
		}
		this.closed = true;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	// ================= Organizations =================

	createOrganization(org: Organization): Organization {
		const existing = this.getOrganization(org.id);
		if (existing) {
			throw new DuplicateResourceError(`Organization '${org.id}' already exists`);
		}
		this.conn
			.prepare("INSERT INTO cp_organizations (id, name, created_at) VALUES (?, ?, ?)")
			.run(org.id, org.name, org.createdAt);
		return org;
	}

	getOrganization(orgId: string): Organization | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_organizations WHERE id = ?").get(orgId) as
			| { id: string; name: string; created_at: string }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			name: row.name,
			createdAt: row.created_at,
		};
	}

	listOrganizations(): Organization[] {
		const rows = this.conn.prepare("SELECT * FROM cp_organizations ORDER BY created_at ASC").all() as {
			id: string;
			name: string;
			created_at: string;
		}[];
		return rows.map((r) => ({
			id: r.id,
			name: r.name,
			createdAt: r.created_at,
		}));
	}

	deleteOrganization(orgId: string): void {
		this.transaction(() => {
			this.conn.prepare("DELETE FROM cp_idempotency_records WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_approval_requests WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_evidence WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_policies WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_environments WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_repositories WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_memberships WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_principals WHERE org_id = ?").run(orgId);
			this.conn.prepare("DELETE FROM cp_organizations WHERE id = ?").run(orgId);
		});
	}

	// ================= Principals =================

	createPrincipal(principal: Principal): Principal {
		const existing = this.getPrincipal(principal.orgId, principal.id);
		if (existing) {
			throw new DuplicateResourceError(`Principal '${principal.id}' already exists in org '${principal.orgId}'`);
		}
		this.conn
			.prepare("INSERT INTO cp_principals (id, org_id, type, subject, name) VALUES (?, ?, ?, ?, ?)")
			.run(principal.id, principal.orgId, principal.type, principal.subject, principal.name);
		return principal;
	}

	getPrincipal(orgId: string, principalId: string): Principal | undefined {
		const row = this.conn
			.prepare("SELECT * FROM cp_principals WHERE org_id = ? AND id = ?")
			.get(orgId, principalId) as
			| { id: string; org_id: string; type: Principal["type"]; subject: string; name: string }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			type: row.type,
			subject: row.subject,
			name: row.name,
		};
	}

	listPrincipals(orgId: string): Principal[] {
		const rows = this.conn.prepare("SELECT * FROM cp_principals WHERE org_id = ? ORDER BY id ASC").all(orgId) as {
			id: string;
			org_id: string;
			type: Principal["type"];
			subject: string;
			name: string;
		}[];
		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			type: r.type,
			subject: r.subject,
			name: r.name,
		}));
	}

	// ================= Memberships =================

	createMembership(membership: Membership): Membership {
		const existing = this.getMembership(membership.orgId, membership.principalId);
		if (existing) {
			throw new DuplicateResourceError(
				`Membership for principal '${membership.principalId}' in org '${membership.orgId}' already exists`,
			);
		}
		this.conn
			.prepare(
				"INSERT INTO cp_memberships (org_id, principal_id, role, status, repository_scopes, environment_scopes) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				membership.orgId,
				membership.principalId,
				membership.role,
				membership.status,
				membership.repositoryScopes ? JSON.stringify(membership.repositoryScopes) : null,
				membership.environmentScopes ? JSON.stringify(membership.environmentScopes) : null,
			);
		return membership;
	}

	getMembership(orgId: string, principalId: string): Membership | undefined {
		const row = this.conn
			.prepare("SELECT * FROM cp_memberships WHERE org_id = ? AND principal_id = ?")
			.get(orgId, principalId) as
			| {
					org_id: string;
					principal_id: string;
					role: Membership["role"];
					status: Membership["status"];
					repository_scopes: string | null;
					environment_scopes: string | null;
			  }
			| undefined;
		if (!row) return undefined;
		return {
			orgId: row.org_id,
			principalId: row.principal_id,
			role: row.role,
			status: row.status,
			repositoryScopes: row.repository_scopes ? (JSON.parse(row.repository_scopes) as string[]) : undefined,
			environmentScopes: row.environment_scopes ? (JSON.parse(row.environment_scopes) as string[]) : undefined,
		};
	}

	updateMembership(
		orgId: string,
		principalId: string,
		updates: Partial<Pick<Membership, "role" | "status" | "repositoryScopes" | "environmentScopes">>,
	): Membership {
		const existing = this.getMembership(orgId, principalId);
		if (!existing) {
			throw new ResourceNotFoundError(`Membership for principal '${principalId}' not found in org '${orgId}'`);
		}
		const newRole = updates.role ?? existing.role;
		const newStatus = updates.status ?? existing.status;
		const newRepoScopes =
			updates.repositoryScopes !== undefined ? updates.repositoryScopes : existing.repositoryScopes;
		const newEnvScopes =
			updates.environmentScopes !== undefined ? updates.environmentScopes : existing.environmentScopes;

		this.conn
			.prepare(
				"UPDATE cp_memberships SET role = ?, status = ?, repository_scopes = ?, environment_scopes = ? WHERE org_id = ? AND principal_id = ?",
			)
			.run(
				newRole,
				newStatus,
				newRepoScopes ? JSON.stringify(newRepoScopes) : null,
				newEnvScopes ? JSON.stringify(newEnvScopes) : null,
				orgId,
				principalId,
			);

		return {
			orgId,
			principalId,
			role: newRole,
			status: newStatus,
			repositoryScopes: newRepoScopes,
			environmentScopes: newEnvScopes,
		};
	}

	listMemberships(orgId: string): Membership[] {
		const rows = this.conn
			.prepare("SELECT * FROM cp_memberships WHERE org_id = ? ORDER BY principal_id ASC")
			.all(orgId) as {
			org_id: string;
			principal_id: string;
			role: Membership["role"];
			status: Membership["status"];
			repository_scopes: string | null;
			environment_scopes: string | null;
		}[];
		return rows.map((r) => ({
			orgId: r.org_id,
			principalId: r.principal_id,
			role: r.role,
			status: r.status,
			repositoryScopes: r.repository_scopes ? (JSON.parse(r.repository_scopes) as string[]) : undefined,
			environmentScopes: r.environment_scopes ? (JSON.parse(r.environment_scopes) as string[]) : undefined,
		}));
	}

	// ================= Repositories =================

	createRepository(repo: Repository): Repository {
		const existing = this.getRepository(repo.orgId, repo.id);
		if (existing) {
			throw new DuplicateResourceError(`Repository '${repo.id}' already exists in org '${repo.orgId}'`);
		}
		this.conn
			.prepare("INSERT INTO cp_repositories (id, org_id, name, default_policy_id) VALUES (?, ?, ?, ?)")
			.run(repo.id, repo.orgId, repo.name, repo.defaultPolicyId ?? null);
		return repo;
	}

	getRepository(orgId: string, repoId: string): Repository | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_repositories WHERE org_id = ? AND id = ?").get(orgId, repoId) as
			| { id: string; org_id: string; name: string; default_policy_id: string | null }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			name: row.name,
			defaultPolicyId: row.default_policy_id ?? undefined,
		};
	}

	listRepositories(orgId: string): Repository[] {
		const rows = this.conn.prepare("SELECT * FROM cp_repositories WHERE org_id = ? ORDER BY id ASC").all(orgId) as {
			id: string;
			org_id: string;
			name: string;
			default_policy_id: string | null;
		}[];
		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			name: r.name,
			defaultPolicyId: r.default_policy_id ?? undefined,
		}));
	}

	deleteRepository(orgId: string, repoId: string): void {
		this.conn.prepare("DELETE FROM cp_repositories WHERE org_id = ? AND id = ?").run(orgId, repoId);
	}

	// ================= Environments =================

	createEnvironment(env: Environment): Environment {
		const existing = this.getEnvironment(env.orgId, env.id);
		if (existing) {
			throw new DuplicateResourceError(`Environment '${env.id}' already exists in org '${env.orgId}'`);
		}
		this.conn
			.prepare("INSERT INTO cp_environments (id, org_id, name, trust_class) VALUES (?, ?, ?, ?)")
			.run(env.id, env.orgId, env.name, env.trustClass);
		return env;
	}

	getEnvironment(orgId: string, envId: string): Environment | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_environments WHERE org_id = ? AND id = ?").get(orgId, envId) as
			| { id: string; org_id: string; name: string; trust_class: Environment["trustClass"] }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			name: row.name,
			trustClass: row.trust_class,
		};
	}

	listEnvironments(orgId: string): Environment[] {
		const rows = this.conn.prepare("SELECT * FROM cp_environments WHERE org_id = ? ORDER BY id ASC").all(orgId) as {
			id: string;
			org_id: string;
			name: string;
			trust_class: Environment["trustClass"];
		}[];
		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			name: r.name,
			trustClass: r.trust_class,
		}));
	}

	// ================= Policies =================

	createPolicy(policy: PolicyRecord): PolicyRecord {
		const existing = this.getPolicy(policy.orgId, policy.id);
		if (existing) {
			throw new DuplicateResourceError(`Policy '${policy.id}' already exists in org '${policy.orgId}'`);
		}
		this.conn
			.prepare(
				"INSERT INTO cp_policies (id, org_id, name, version, digest, rules, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				policy.id,
				policy.orgId,
				policy.name,
				policy.version,
				policy.digest,
				JSON.stringify(policy.rules),
				policy.createdAt,
			);
		return policy;
	}

	getPolicy(orgId: string, policyId: string): PolicyRecord | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_policies WHERE org_id = ? AND id = ?").get(orgId, policyId) as
			| {
					id: string;
					org_id: string;
					name: string;
					version: number;
					digest: string;
					rules: string;
					created_at: string;
			  }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			name: row.name,
			version: row.version,
			digest: row.digest,
			rules: JSON.parse(row.rules) as Record<string, unknown>,
			createdAt: row.created_at,
		};
	}

	listPolicies(orgId: string): PolicyRecord[] {
		const rows = this.conn.prepare("SELECT * FROM cp_policies WHERE org_id = ? ORDER BY id ASC").all(orgId) as {
			id: string;
			org_id: string;
			name: string;
			version: number;
			digest: string;
			rules: string;
			created_at: string;
		}[];
		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			name: r.name,
			version: r.version,
			digest: r.digest,
			rules: JSON.parse(r.rules) as Record<string, unknown>,
			createdAt: r.created_at,
		}));
	}

	// ================= Evidence / Artifacts =================

	createEvidence(evidence: EvidenceRecord): EvidenceRecord {
		const existing = this.getEvidence(evidence.orgId, evidence.id);
		if (existing) {
			throw new DuplicateResourceError(`Evidence record '${evidence.id}' already exists in org '${evidence.orgId}'`);
		}
		this.conn
			.prepare(
				"INSERT INTO cp_evidence (id, org_id, digest, size, type, classification, producer, task_id, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				evidence.id,
				evidence.orgId,
				evidence.digest,
				evidence.size,
				evidence.type,
				evidence.classification,
				evidence.producer,
				evidence.taskId ?? null,
				evidence.metadata ? JSON.stringify(evidence.metadata) : null,
				evidence.createdAt,
			);
		return evidence;
	}

	getEvidence(orgId: string, evidenceId: string): EvidenceRecord | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_evidence WHERE org_id = ? AND id = ?").get(orgId, evidenceId) as
			| {
					id: string;
					org_id: string;
					digest: string;
					size: number;
					type: string;
					classification: EvidenceRecord["classification"];
					producer: string;
					task_id: string | null;
					metadata: string | null;
					created_at: string;
			  }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			digest: row.digest,
			size: row.size,
			type: row.type,
			classification: row.classification,
			producer: row.producer,
			taskId: row.task_id ?? undefined,
			metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : undefined,
			createdAt: row.created_at,
		};
	}

	listEvidence(orgId: string): EvidenceRecord[] {
		const rows = this.conn
			.prepare("SELECT * FROM cp_evidence WHERE org_id = ? ORDER BY created_at ASC")
			.all(orgId) as {
			id: string;
			org_id: string;
			digest: string;
			size: number;
			type: string;
			classification: EvidenceRecord["classification"];
			producer: string;
			task_id: string | null;
			metadata: string | null;
			created_at: string;
		}[];
		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			digest: r.digest,
			size: r.size,
			type: r.type,
			classification: r.classification,
			producer: r.producer,
			taskId: r.task_id ?? undefined,
			metadata: r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : undefined,
			createdAt: r.created_at,
		}));
	}

	// ================= Approval Requests =================

	createApprovalRequest(req: ApprovalRequest): ApprovalRequest {
		const existing = this.getApprovalRequest(req.orgId, req.id);
		if (existing) {
			throw new DuplicateResourceError(`Approval request '${req.id}' already exists in org '${req.orgId}'`);
		}
		this.conn
			.prepare(
				"INSERT INTO cp_approval_requests (id, org_id, operation, requester_id, candidate_digest, plan_digest, required_quorum, approvals, status, expires_at, created_at, policy_digest, rejection_reason, rejected_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				req.id,
				req.orgId,
				req.operation,
				req.requesterId,
				req.candidateDigest,
				req.planDigest,
				req.requiredQuorum,
				JSON.stringify(req.approvals),
				req.status,
				req.expiresAt,
				req.createdAt,
				req.policyDigest ?? null,
				req.rejectionReason ?? null,
				req.rejectedBy ?? null,
			);
		return req;
	}

	getApprovalRequest(orgId: string, id: string): ApprovalRequest | undefined {
		const row = this.conn.prepare("SELECT * FROM cp_approval_requests WHERE org_id = ? AND id = ?").get(orgId, id) as
			| {
					id: string;
					org_id: string;
					operation: string;
					requester_id: string;
					candidate_digest: string;
					plan_digest: string;
					required_quorum: number;
					approvals: string;
					status: ApprovalStatus;
					expires_at: string;
					created_at: string;
					policy_digest: string | null;
					rejection_reason: string | null;
					rejected_by: string | null;
			  }
			| undefined;
		if (!row) return undefined;
		return {
			id: row.id,
			orgId: row.org_id,
			operation: row.operation,
			requesterId: row.requester_id,
			candidateDigest: row.candidate_digest,
			planDigest: row.plan_digest,
			requiredQuorum: row.required_quorum,
			approvals: JSON.parse(row.approvals) as ApprovalEntry[],
			status: row.status,
			expiresAt: row.expires_at,
			createdAt: row.created_at,
			policyDigest: row.policy_digest ?? undefined,
			rejectionReason: row.rejection_reason ?? undefined,
			rejectedBy: row.rejected_by ?? undefined,
		};
	}

	updateApprovalRequest(
		orgId: string,
		id: string,
		updates: Partial<Pick<ApprovalRequest, "status" | "approvals" | "rejectionReason" | "rejectedBy">>,
	): ApprovalRequest {
		const existing = this.getApprovalRequest(orgId, id);
		if (!existing) {
			throw new ResourceNotFoundError(`Approval request '${id}' not found in org '${orgId}'`);
		}
		const newStatus = updates.status ?? existing.status;
		const newApprovals = updates.approvals ?? existing.approvals;
		const newReason = updates.rejectionReason !== undefined ? updates.rejectionReason : existing.rejectionReason;
		const newRejectedBy = updates.rejectedBy !== undefined ? updates.rejectedBy : existing.rejectedBy;

		this.conn
			.prepare(
				"UPDATE cp_approval_requests SET status = ?, approvals = ?, rejection_reason = ?, rejected_by = ? WHERE org_id = ? AND id = ?",
			)
			.run(newStatus, JSON.stringify(newApprovals), newReason ?? null, newRejectedBy ?? null, orgId, id);

		return {
			...existing,
			status: newStatus,
			approvals: newApprovals,
			rejectionReason: newReason,
			rejectedBy: newRejectedBy,
		};
	}

	listApprovalRequests(orgId: string, filter?: { status?: ApprovalStatus }): ApprovalRequest[] {
		let sql = "SELECT * FROM cp_approval_requests WHERE org_id = ?";
		const params: unknown[] = [orgId];
		if (filter?.status) {
			sql += " AND status = ?";
			params.push(filter.status);
		}
		sql += " ORDER BY created_at DESC";

		const rows = this.conn.prepare(sql).all(...params) as {
			id: string;
			org_id: string;
			operation: string;
			requester_id: string;
			candidate_digest: string;
			plan_digest: string;
			required_quorum: number;
			approvals: string;
			status: ApprovalStatus;
			expires_at: string;
			created_at: string;
			policy_digest: string | null;
			rejection_reason: string | null;
			rejected_by: string | null;
		}[];

		return rows.map((row) => ({
			id: row.id,
			orgId: row.org_id,
			operation: row.operation,
			requesterId: row.requester_id,
			candidateDigest: row.candidate_digest,
			planDigest: row.plan_digest,
			requiredQuorum: row.required_quorum,
			approvals: JSON.parse(row.approvals) as ApprovalEntry[],
			status: row.status,
			expiresAt: row.expires_at,
			createdAt: row.created_at,
			policyDigest: row.policy_digest ?? undefined,
			rejectionReason: row.rejection_reason ?? undefined,
			rejectedBy: row.rejected_by ?? undefined,
		}));
	}

	// ================= Immutable Audit Log =================

	appendAuditEvent(event: AuditEvent): AuditEvent {
		this.conn
			.prepare(
				"INSERT INTO cp_audit_events (id, org_id, actor_id, action, resource_type, resource_id, timestamp, details, policy_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				event.id,
				event.orgId,
				event.actorId,
				event.action,
				event.resourceType,
				event.resourceId,
				event.timestamp,
				JSON.stringify(event.details),
				event.policyDigest ?? null,
			);
		return event;
	}

	listAuditEvents(orgId: string, filter?: AuditEventFilter): AuditEvent[] {
		let sql = "SELECT * FROM cp_audit_events WHERE org_id = ?";
		const params: unknown[] = [orgId];

		if (filter?.actorId) {
			sql += " AND actor_id = ?";
			params.push(filter.actorId);
		}
		if (filter?.resourceType) {
			sql += " AND resource_type = ?";
			params.push(filter.resourceType);
		}
		if (filter?.action) {
			sql += " AND action = ?";
			params.push(filter.action);
		}
		if (filter?.since) {
			sql += " AND timestamp >= ?";
			params.push(filter.since);
		}
		sql += " ORDER BY timestamp ASC";

		const rows = this.conn.prepare(sql).all(...params) as {
			id: string;
			org_id: string;
			actor_id: string;
			action: string;
			resource_type: string;
			resource_id: string;
			timestamp: string;
			details: string;
			policy_digest: string | null;
		}[];

		return rows.map((r) => ({
			id: r.id,
			orgId: r.org_id,
			actorId: r.actor_id,
			action: r.action,
			resourceType: r.resource_type,
			resourceId: r.resource_id,
			timestamp: r.timestamp,
			details: JSON.parse(r.details) as Record<string, unknown>,
			policyDigest: r.policy_digest ?? undefined,
		}));
	}

	// ================= Idempotency Records =================

	getIdempotencyRecord(orgId: string, key: string): IdempotencyRecord | undefined {
		const row = this.conn
			.prepare("SELECT * FROM cp_idempotency_records WHERE org_id = ? AND key = ?")
			.get(orgId, key) as
			| { org_id: string; key: string; status_code: number; response: string; created_at: string }
			| undefined;
		if (!row) return undefined;
		return {
			orgId: row.org_id,
			key: row.key,
			statusCode: row.status_code,
			response: JSON.parse(row.response),
			createdAt: row.created_at,
		};
	}

	saveIdempotencyRecord(orgId: string, key: string, statusCode: number, response: unknown): void {
		this.conn
			.prepare(
				"INSERT INTO cp_idempotency_records (org_id, key, status_code, response, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(orgId, key, statusCode, JSON.stringify(response), new Date().toISOString());
	}
}
