import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface SqliteStatement {
	run(...params: unknown[]): { changes: number };
	get(...params: unknown[]): unknown;
	all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
}

export type SqliteDatabaseConstructor = new (path: string) => SqliteDatabase;

export async function loadSqliteDatabaseConstructor(): Promise<SqliteDatabaseConstructor> {
	const moduleName = process.versions.bun ? "bun:sqlite" : "node:sqlite";
	const runtimeModule = (await import(moduleName)) as {
		Database?: SqliteDatabaseConstructor;
		DatabaseSync?: SqliteDatabaseConstructor;
	};
	const Database = process.versions.bun ? runtimeModule.Database : runtimeModule.DatabaseSync;
	if (!Database) {
		throw new Error(`SQLite is unavailable in this runtime (${moduleName})`);
	}
	return Database;
}

/**
 * Scoped SQLite connection and transaction runner.
 * Provides re-entrant transaction coordination for shared project and task storage.
 */
export class SqliteConnection {
	private readonly db: SqliteDatabase;
	private inTx = false;
	private closed = false;

	constructor(databasePath: string, Database: SqliteDatabaseConstructor) {
		mkdirSync(dirname(databasePath), { recursive: true });
		this.db = new Database(databasePath);
		this.db.exec("PRAGMA busy_timeout = 5000;");
	}

	static async open(databasePath: string): Promise<SqliteConnection> {
		const Database = await loadSqliteDatabaseConstructor();
		return new SqliteConnection(databasePath, Database);
	}

	get rawDb(): SqliteDatabase {
		return this.db;
	}

	exec(sql: string): void {
		this.db.exec(sql);
	}

	prepare(sql: string): SqliteStatement {
		return this.db.prepare(sql);
	}

	transaction<T>(operation: () => T): T {
		if (this.inTx) {
			return operation();
		}
		this.inTx = true;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Preserve the original error; rollback is best effort after a failed transaction.
			}
			throw error;
		} finally {
			this.inTx = false;
		}
	}

	close(): void {
		if (this.closed) return;
		this.db.close();
		this.closed = true;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get inTransaction(): boolean {
		return this.inTx;
	}
}
