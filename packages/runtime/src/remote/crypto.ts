import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Computes a lowercase hex SHA-256 digest of input string or buffer.
 */
export function sha256(data: string | Buffer | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

import { canonicalJsonStringify } from "../project/proposal-digest.ts";

/**
 * Computes payload digest using canonical JSON serialization and SHA-256.
 */
export function digestPayload(payload: unknown): string {
	if (typeof payload === "string") {
		return sha256(payload);
	}
	if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
		return sha256(payload);
	}
	return sha256(canonicalJsonStringify(payload));
}

/**
 * Computes HMAC-SHA256 hex signature.
 */
export function hmacSha256(data: string | Buffer, secret: string): string {
	return createHmac("sha256", secret).update(data).digest("hex");
}

/**
 * Timing-safe HMAC-SHA256 signature verification.
 */
export function verifyHmacSha256(data: string | Buffer, signature: string, secret: string): boolean {
	const expected = hmacSha256(data, secret);
	if (typeof signature !== "string" || signature.length !== expected.length) {
		return false;
	}
	try {
		return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
	} catch {
		return false;
	}
}

/**
 * Generates a cryptographically secure random token hex string.
 */
export function generateSecureToken(byteLength = 32): string {
	return randomBytes(byteLength).toString("hex");
}

export interface NonceCacheOptions {
	ttlMs?: number;
	maxEntries?: number;
}

/**
 * Durable in-memory replay prevention cache for nonces.
 */
export class NonceReplayCache {
	private readonly nonces = new Map<string, number>();
	private readonly defaultTtlMs: number;
	private readonly maxEntries: number;

	constructor(options: NonceCacheOptions = {}) {
		this.defaultTtlMs = options.ttlMs ?? 5 * 60 * 1000; // 5 minutes default
		this.maxEntries = options.maxEntries ?? 50_000;
	}

	/**
	 * Prunes expired entries from the cache.
	 */
	public prune(now = Date.now()): void {
		for (const [nonce, expiresAt] of this.nonces.entries()) {
			if (expiresAt <= now) {
				this.nonces.delete(nonce);
			}
		}
	}

	/**
	 * Checks if a nonce is already present (replayed).
	 */
	public has(nonce: string, now = Date.now()): boolean {
		this.prune(now);
		return this.nonces.has(nonce);
	}

	/**
	 * Explicitly records a nonce.
	 */
	public record(nonce: string, ttlMs?: number, now = Date.now()): void {
		if (this.nonces.size >= this.maxEntries) {
			this.prune(now);
		}
		const expiresAt = now + (ttlMs ?? this.defaultTtlMs);
		this.nonces.set(nonce, expiresAt);
	}

	/**
	 * Checks whether a nonce and timestamp are valid and unplayed without recording yet.
	 */
	public checkFreshness(
		nonce: string,
		timestamp?: string | number,
		maxAgeMs?: number,
		clockSkewMs = 60_000,
		now = Date.now(),
	): { valid: boolean; reason?: string } {
		this.prune(now);

		if (timestamp !== undefined) {
			const ts = typeof timestamp === "string" ? new Date(timestamp).getTime() : timestamp;
			if (Number.isNaN(ts)) {
				return { valid: false, reason: "Invalid timestamp" };
			}
			const effectiveMaxAge = maxAgeMs ?? this.defaultTtlMs;
			if (ts > now + clockSkewMs) {
				return { valid: false, reason: "Timestamp is in future beyond clock skew" };
			}
			if (ts < now - effectiveMaxAge - clockSkewMs) {
				return { valid: false, reason: "Timestamp has expired" };
			}
		}

		if (this.nonces.has(nonce)) {
			return { valid: false, reason: "Nonce replay detected" };
		}

		return { valid: true };
	}

	/**
	 * Atomically checks if nonce is valid (fresh and not replayed), and records it if valid.
	 * Returns true if accepted, false if rejected (replayed or invalid timestamp).
	 */
	public checkAndRecord(
		nonce: string,
		timestamp?: string | number,
		maxAgeMs?: number,
		clockSkewMs = 60_000,
		now = Date.now(),
	): boolean {
		this.prune(now);

		if (timestamp !== undefined) {
			const ts = typeof timestamp === "string" ? new Date(timestamp).getTime() : timestamp;
			if (Number.isNaN(ts)) {
				return false;
			}
			const effectiveMaxAge = maxAgeMs ?? this.defaultTtlMs;
			// Future timestamp beyond allowed clock skew
			if (ts > now + clockSkewMs) {
				return false;
			}
			// Past timestamp older than max age + clock skew
			if (ts < now - effectiveMaxAge - clockSkewMs) {
				return false;
			}
		}

		if (this.nonces.has(nonce)) {
			return false; // Replay detected
		}

		this.record(nonce, maxAgeMs ?? this.defaultTtlMs, now);
		return true;
	}

	public clear(): void {
		this.nonces.clear();
	}

	public get size(): number {
		return this.nonces.size;
	}
}
