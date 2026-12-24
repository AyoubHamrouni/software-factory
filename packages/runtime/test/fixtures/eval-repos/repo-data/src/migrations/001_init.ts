/**
 * Initial database migration creating the users table schema.
 * Pinned revision: rev-data-303
 */

export interface Migration {
	id: string;
	description: string;
	up: string;
	down: string;
}

export const initUsersMigration: Migration = {
	id: "001_init",
	description: "Create users table matching UserModel schema",
	up: `
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'viewer',
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_users_email ON users(email);
`,
	down: `
DROP TABLE IF EXISTS users;
`,
};
