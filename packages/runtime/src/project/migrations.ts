import type { SqliteConnection } from "../storage/sqlite.ts";

export const CURRENT_PROJECT_SCHEMA_VERSION = 1;

export class UnsupportedSchemaVersionError extends Error {
	readonly foundVersion: number;
	readonly maxSupportedVersion: number;

	constructor(foundVersion: number, maxSupportedVersion: number) {
		super(
			`Unsupported newer schema version: database has version ${foundVersion}, but this runtime only supports up to version ${maxSupportedVersion}`,
		);
		this.name = "UnsupportedSchemaVersionError";
		this.foundVersion = foundVersion;
		this.maxSupportedVersion = maxSupportedVersion;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Validates and runs schema migrations for ProjectStore.
 * Ensures backward compatibility with older task-only SQLite databases.
 * Throws UnsupportedSchemaVersionError if the database was created with a newer runtime.
 */
export function migrateProjectSchema(connection: SqliteConnection): void {
	// Check PRAGMA user_version
	const pragmaRow = connection.prepare("PRAGMA user_version").get();
	const userVersion = isRecord(pragmaRow) && typeof pragmaRow.user_version === "number" ? pragmaRow.user_version : 0;

	if (userVersion > CURRENT_PROJECT_SCHEMA_VERSION) {
		throw new UnsupportedSchemaVersionError(userVersion, CURRENT_PROJECT_SCHEMA_VERSION);
	}

	// Also check project_schema_versions table if it exists
	const hasVersionsTable = connection
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_schema_versions'")
		.get();
	if (hasVersionsTable) {
		const maxRow = connection.prepare("SELECT MAX(version) as max_version FROM project_schema_versions").get();
		if (
			isRecord(maxRow) &&
			typeof maxRow.max_version === "number" &&
			maxRow.max_version > CURRENT_PROJECT_SCHEMA_VERSION
		) {
			throw new UnsupportedSchemaVersionError(maxRow.max_version, CURRENT_PROJECT_SCHEMA_VERSION);
		}
	}

	connection.transaction(() => {
		connection.exec(`
			PRAGMA foreign_keys = ON;

			CREATE TABLE IF NOT EXISTS project_schema_versions (
				version INTEGER PRIMARY KEY,
				applied_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS projects (
				id TEXT PRIMARY KEY,
				owner_reference TEXT NOT NULL,
				objective TEXT NOT NULL,
				lifecycle TEXT NOT NULL,
				aggregate_revision INTEGER NOT NULL,
				accepted_plan_revision INTEGER NOT NULL,
				repository_identity TEXT NOT NULL,
				policy_reference TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS project_events (
				sequence INTEGER PRIMARY KEY AUTOINCREMENT,
				project_id TEXT NOT NULL,
				type TEXT NOT NULL,
				idempotency_key TEXT NOT NULL UNIQUE,
				payload_json TEXT NOT NULL,
				occurred_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_events_project_sequence ON project_events(project_id, sequence);

			CREATE TABLE IF NOT EXISTS project_snapshots (
				project_id TEXT NOT NULL,
				revision INTEGER NOT NULL,
				state_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY(project_id, revision)
			);

			CREATE TABLE IF NOT EXISTS project_command_results (
				command_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				revision INTEGER NOT NULL,
				event_ids TEXT NOT NULL,
				result_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS project_task_links (
				project_id TEXT NOT NULL,
				task_id TEXT NOT NULL,
				milestone_id TEXT,
				PRIMARY KEY(project_id, task_id)
			);

			CREATE TABLE IF NOT EXISTS project_verification_runs (
				run_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				milestone_id TEXT NOT NULL,
				task_id TEXT NOT NULL,
				criterion_id TEXT NOT NULL,
				criterion_version INTEGER NOT NULL,
				accepted_plan_revision INTEGER NOT NULL,
				attempt INTEGER NOT NULL,
				status TEXT NOT NULL,
				exit_code INTEGER,
				signal TEXT,
				stdout_artifact_hash TEXT,
				stderr_artifact_hash TEXT,
				candidate_digest_before TEXT NOT NULL,
				candidate_digest_after TEXT NOT NULL,
				started_at TEXT NOT NULL,
				completed_at TEXT NOT NULL,
				producer_identity TEXT NOT NULL,
				supervised INTEGER DEFAULT 0,
				request_id TEXT,
				capture_manifest_hash TEXT,
				raw_request_json TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_verification_runs_pmc ON project_verification_runs(project_id, milestone_id, criterion_id);

			-- Plan 09 slice 09.2: durable budget ledger. Balances are derived
			-- from these tables inside the same SQLite transaction that appends
			-- the companion project events; never a second store.
			CREATE TABLE IF NOT EXISTS project_budget_allocations (
				project_id TEXT PRIMARY KEY,
				amount_minor INTEGER NOT NULL,
				currency TEXT NOT NULL,
				pricing_version TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS budget_reservations (
				reservation_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				upper_bound_minor INTEGER NOT NULL,
				status TEXT NOT NULL,
				operation_digest TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_budget_reservations_project_status ON budget_reservations(project_id, status);

			CREATE TABLE IF NOT EXISTS budget_usage (
				usage_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				reservation_id TEXT NOT NULL,
				amount_minor INTEGER,
				tokens_input INTEGER,
				tokens_output INTEGER,
				elapsed_ms INTEGER,
				outcome TEXT NOT NULL,
				recorded_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_budget_usage_reservation ON budget_usage(reservation_id);
			CREATE INDEX IF NOT EXISTS idx_budget_usage_project ON budget_usage(project_id);

			-- Plan 09 slice 09.3: durable serial runs. Attempt dispatch rows
			-- are persisted before any driver work starts; the fencing token
			-- on the run row lets a newer driver epoch reject stale settles.
			-- Run lifecycle is also recorded as project events for audit, but
			-- the tables below are the durable dispatch record.
			CREATE TABLE IF NOT EXISTS project_runs (
				run_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				milestone_id TEXT NOT NULL,
				state TEXT NOT NULL,
				accepted_revision INTEGER NOT NULL,
				candidate_base TEXT,
				lease_owner TEXT NOT NULL,
				fencing_token INTEGER NOT NULL,
				pending_effects_json TEXT NOT NULL,
				verification_refs_json TEXT NOT NULL,
				suspended_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_runs_project_milestone ON project_runs(project_id, milestone_id, state);

			CREATE TABLE IF NOT EXISTS project_run_attempts (
				attempt_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				task_id TEXT NOT NULL,
				attempt_number INTEGER NOT NULL,
				retry_count INTEGER NOT NULL,
				state TEXT NOT NULL,
				workspace_path TEXT NOT NULL,
				fencing_token INTEGER NOT NULL,
				grant_json TEXT,
				reservation_id TEXT,
				outcome TEXT,
				reason TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_run_attempts_run ON project_run_attempts(run_id);

			-- Plan 09 slice 09.5: local worker runs. Each row is the durable
			-- record of one launched worker process: the run ID survives
			-- child-process death and owner-process death, the logs path
			-- points at the append-only file the worker writes, and the
			-- heartbeat lease lets a new owner tell a live worker from an
			-- orphan before any replay. Completed/failed/cancelled/reconciled
			-- rows are historical; only running/reattached rows are live and
			-- only needs-reconciliation rows await an explicit reconcile.
			CREATE TABLE IF NOT EXISTS project_worker_runs (
				run_id TEXT PRIMARY KEY,
				command_id TEXT UNIQUE,
				project_id TEXT NOT NULL,
				milestone_id TEXT,
				task_id TEXT,
				attempt_id TEXT,
				accepted_revision INTEGER NOT NULL,
				status TEXT NOT NULL,
				pid INTEGER,
				owner TEXT NOT NULL,
				logs_path TEXT NOT NULL,
				lease_ttl_ms INTEGER,
				lease_expires_at TEXT,
				heartbeat_at TEXT,
				result_json TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_worker_runs_project ON project_worker_runs(project_id, status);
			CREATE INDEX IF NOT EXISTS idx_project_worker_runs_lane ON project_worker_runs(project_id, task_id, status);

			-- Plan 11 slice 11.1: local delivery ledger. Preparation (the
			-- exported review bundle + manifest) and acceptance (the owner's
			-- review decision) are separate durable records keyed by the
			-- deterministic content receipt, so receipts survive reopen and
			-- repeated exports of the same request return the same receipt.
			CREATE TABLE IF NOT EXISTS project_deliveries (
				receipt TEXT PRIMARY KEY,
				command_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				milestone_id TEXT NOT NULL,
				actor TEXT NOT NULL,
				preparation_json TEXT NOT NULL,
				acceptance_json TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_deliveries_project_milestone ON project_deliveries(project_id, milestone_id);

			-- Plan 11 slice 11.2: durable remote-delivery outbox. Each row is
			-- persisted BEFORE any remote work starts, so an interrupted send
			-- leaves a queued/sending entry whose uncertain effect is resolved
			-- by querying the remote (reconciliation), never by blind retry.
			-- entry_json carries the full DeliveryOutboxEntry; the status
			-- column is indexed for operator queries.
			CREATE TABLE IF NOT EXISTS project_delivery_outbox (
				outbox_id TEXT PRIMARY KEY,
				command_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				receipt TEXT NOT NULL,
				actor TEXT NOT NULL,
				status TEXT NOT NULL,
				entry_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_delivery_outbox_receipt ON project_delivery_outbox(receipt);

			-- Plan 11 slice 11.4: observation ledger. Rows are immutable once
			-- written; correction appends a new row and sets only the prior
			-- row's superseded_by pointer. observation_json carries the full
			-- Observation contract shape.
			CREATE TABLE IF NOT EXISTS project_observations (
				observation_id TEXT PRIMARY KEY,
				command_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				actor TEXT NOT NULL,
				observation_json TEXT NOT NULL,
				superseded_by TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_project_observations_project ON project_observations(project_id);
		`);

		// Ensure project_verification_runs columns exist if migrating an existing database
		const verificationRunsCols = connection.prepare("PRAGMA table_info(project_verification_runs)").all() as Array<{
			name: string;
		}>;
		if (verificationRunsCols.length > 0) {
			if (!verificationRunsCols.some((c) => c.name === "supervised")) {
				connection.exec("ALTER TABLE project_verification_runs ADD COLUMN supervised INTEGER DEFAULT 0;");
			}
			if (!verificationRunsCols.some((c) => c.name === "request_id")) {
				connection.exec("ALTER TABLE project_verification_runs ADD COLUMN request_id TEXT;");
			}
			if (!verificationRunsCols.some((c) => c.name === "capture_manifest_hash")) {
				connection.exec("ALTER TABLE project_verification_runs ADD COLUMN capture_manifest_hash TEXT;");
			}
		}

		const now = new Date().toISOString();
		connection
			.prepare("INSERT OR IGNORE INTO project_schema_versions (version, applied_at) VALUES (?, ?)")
			.run(CURRENT_PROJECT_SCHEMA_VERSION, now);

		connection.exec(`PRAGMA user_version = ${CURRENT_PROJECT_SCHEMA_VERSION};`);
	});
}
