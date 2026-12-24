import { randomUUID } from "node:crypto";
import { digestPayload, hmacSha256, NonceReplayCache, verifyHmacSha256 } from "./crypto.ts";
import type { CreateEnvelopeOptions, RemoteEnvelope, VerifyEnvelopeOptions } from "./types.ts";

export class EnvelopeVerificationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EnvelopeVerificationError";
	}
}

export const CURRENT_REMOTE_ENVELOPE_VERSION = "1.0";

/**
 * Builds the canonical base string for envelope signature.
 */
export function buildEnvelopeSignatureBase(
	version: string,
	controllerId: string,
	targetWorkerId: string,
	payloadDigest: string,
	nonce: string,
	timestamp: string,
): string {
	return `${version}:${controllerId}:${targetWorkerId}:${payloadDigest}:${nonce}:${timestamp}`;
}

export class RemoteEnvelopeManager {
	private readonly nonceCache: NonceReplayCache;

	constructor(nonceCache?: NonceReplayCache) {
		this.nonceCache = nonceCache ?? new NonceReplayCache();
	}

	public getNonceCache(): NonceReplayCache {
		return this.nonceCache;
	}

	/**
	 * Creates a signed versioned envelope for remote transmission.
	 */
	public createEnvelope<T>(options: CreateEnvelopeOptions<T>, now = Date.now()): RemoteEnvelope<T> {
		const version = CURRENT_REMOTE_ENVELOPE_VERSION;
		const nonce = options.nonce ?? randomUUID();
		const timestamp = options.timestamp ?? new Date(now).toISOString();
		const payloadDigest = digestPayload(options.payload);

		const signatureBase = buildEnvelopeSignatureBase(
			version,
			options.controllerId,
			options.targetWorkerId,
			payloadDigest,
			nonce,
			timestamp,
		);

		const signature = hmacSha256(signatureBase, options.secretOrKey);

		return {
			version,
			controllerId: options.controllerId,
			targetWorkerId: options.targetWorkerId,
			payloadDigest,
			nonce,
			timestamp,
			signature,
			payload: options.payload,
		};
	}

	/**
	 * Verifies an envelope's version, signature, timestamp, nonce replay,
	 * controller/worker binding, and payload digest integrity.
	 *
	 * Throws EnvelopeVerificationError if any check fails.
	 * Returns the validated payload on success.
	 */
	public verifyEnvelope<T>(envelope: RemoteEnvelope<T>, options: VerifyEnvelopeOptions, now = Date.now()): T {
		if (!envelope || typeof envelope !== "object") {
			throw new EnvelopeVerificationError("Invalid envelope: expected an object");
		}

		// 1. Version check
		if (envelope.version !== CURRENT_REMOTE_ENVELOPE_VERSION) {
			throw new EnvelopeVerificationError(
				`Unsupported envelope version '${envelope.version}', expected '${CURRENT_REMOTE_ENVELOPE_VERSION}'`,
			);
		}

		// 2. Identity checks
		if (options.expectedTargetWorkerId && envelope.targetWorkerId !== options.expectedTargetWorkerId) {
			throw new EnvelopeVerificationError(
				`Envelope target worker mismatch: expected '${options.expectedTargetWorkerId}', got '${envelope.targetWorkerId}'`,
			);
		}

		if (options.expectedControllerId && envelope.controllerId !== options.expectedControllerId) {
			throw new EnvelopeVerificationError(
				`Envelope controller mismatch: expected '${options.expectedControllerId}', got '${envelope.controllerId}'`,
			);
		}

		// 3. Replay & freshness check (peek)
		if (options.checkReplay !== false) {
			const freshness = this.nonceCache.checkFreshness(
				envelope.nonce,
				envelope.timestamp,
				options.maxAgeMs,
				options.allowClockSkewMs ?? 60_000,
				now,
			);
			if (!freshness.valid) {
				throw new EnvelopeVerificationError(
					`Envelope replay detected or timestamp outside allowed window (${freshness.reason}: nonce='${envelope.nonce}', timestamp='${envelope.timestamp}')`,
				);
			}
		}

		// 4. Payload digest integrity check
		const computedDigest = digestPayload(envelope.payload);
		if (computedDigest !== envelope.payloadDigest) {
			throw new EnvelopeVerificationError(
				`Payload digest mismatch: computed '${computedDigest}', expected '${envelope.payloadDigest}'`,
			);
		}

		// 5. Signature verification
		const signatureBase = buildEnvelopeSignatureBase(
			envelope.version,
			envelope.controllerId,
			envelope.targetWorkerId,
			envelope.payloadDigest,
			envelope.nonce,
			envelope.timestamp,
		);

		const validSig = verifyHmacSha256(signatureBase, envelope.signature, options.secretOrKey);
		if (!validSig) {
			throw new EnvelopeVerificationError("Invalid envelope signature");
		}

		// 6. Commit nonce to cache after successful authentication
		if (options.checkReplay !== false) {
			this.nonceCache.record(envelope.nonce, options.maxAgeMs, now);
		}

		return envelope.payload;
	}
}
