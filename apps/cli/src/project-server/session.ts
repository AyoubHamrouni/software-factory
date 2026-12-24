import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Owner session + one-use launch handshake for the Plan 10.5 loopback server.
 *
 * A loopback listener is not authentication: before any writable route the
 * browser must redeem a short-lived one-time code (printed by the CLI) for
 * an owner session. The session rides in an HttpOnly SameSite=Strict cookie
 * and every write additionally presents a per-session token in a header.
 *
 * Nothing here ever writes tokens to URLs, logs, or exported artifacts; the
 * manager only holds them in memory and forgets everything on clear().
 */

export interface OwnerSession {
	id: string;
	token: string;
	actor: string;
	expiresAt: number;
}

export interface SessionManagerOptions {
	actor: string;
	sessionTtlMs?: number;
	handshakeTtlMs?: number;
}

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_HANDSHAKE_TTL_MS = 5 * 60 * 1000;

function newToken(bytes = 32): string {
	return randomBytes(bytes).toString("hex");
}

function hashForCompare(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(a: string, b: string): boolean {
	const digestA = hashForCompare(a);
	const digestB = hashForCompare(b);
	return digestA.length === digestB.length && timingSafeEqual(digestA, digestB);
}

export class SessionManager {
	private readonly actor: string;
	private readonly sessionTtlMs: number;
	private readonly handshakeTtlMs: number;
	private readonly sessions = new Map<string, OwnerSession>();
	private handshakeCode: string | undefined;
	private handshakeExpiresAt = 0;

	constructor(options: SessionManagerOptions) {
		if (!options.actor || !options.actor.trim()) {
			throw new Error("SessionManager requires a non-empty actor identity");
		}
		this.actor = options.actor.trim();
		this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
		this.handshakeTtlMs = options.handshakeTtlMs ?? DEFAULT_HANDSHAKE_TTL_MS;
	}

	/** Issue the single one-time launch code for this listener. */
	issueHandshake(): string {
		const code = newToken();
		this.handshakeCode = code;
		this.handshakeExpiresAt = Date.now() + this.handshakeTtlMs;
		return code;
	}

	/**
	 * Redeem the one-time code for an owner session. The code burns on first
	 * successful use; wrong or expired codes fail closed with no session.
	 */
	redeemHandshake(code: unknown): OwnerSession | undefined {
		if (typeof code !== "string" || code.length === 0) return undefined;
		const expected = this.handshakeCode;
		if (expected === undefined) return undefined;
		if (Date.now() > this.handshakeExpiresAt) {
			this.handshakeCode = undefined;
			return undefined;
		}
		if (!tokensEqual(code, expected)) return undefined;
		this.handshakeCode = undefined;
		const session: OwnerSession = {
			id: newToken(16),
			token: newToken(),
			actor: this.actor,
			expiresAt: Date.now() + this.sessionTtlMs,
		};
		this.sessions.set(session.id, session);
		return session;
	}

	/** Look up a live session by cookie id; expired rows are purged on read. */
	getSession(id: string | undefined): OwnerSession | undefined {
		if (!id) return undefined;
		const session = this.sessions.get(id);
		if (!session) return undefined;
		if (Date.now() > session.expiresAt) {
			this.sessions.delete(id);
			return undefined;
		}
		return session;
	}

	/** Forget every session and any outstanding handshake (shutdown cleanup). */
	clear(): void {
		this.sessions.clear();
		this.handshakeCode = undefined;
		this.handshakeExpiresAt = 0;
	}

	/** Constant-time per-session token check for the write header. */
	checkToken(session: OwnerSession, presented: string | undefined): boolean {
		if (typeof presented !== "string" || presented.length === 0) return false;
		return tokensEqual(presented, session.token);
	}
}
