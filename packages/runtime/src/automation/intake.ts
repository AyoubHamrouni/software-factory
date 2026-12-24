import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NormalizedIntakeEvent } from "./types.ts";

export interface IntakeManagerOptions {
	/** Default secret for webhook signature verification. */
	defaultSecret?: string;
	/** Map of source identifiers to webhook secrets. */
	secretsBySource?: Record<string, string>;
	/** Require signatures by default. If true, missing signature fails closed. Defaults to true. */
	requireSignature?: boolean;
	/** Max payload size in bytes. Defaults to 5MB. */
	maxPayloadSizeBytes?: number;
}

export interface ProcessWebhookOptions {
	source?: string;
	secret?: string;
}

export class IntakeManager {
	private readonly defaultSecret?: string;
	private readonly secretsBySource: Map<string, string>;
	private readonly requireSignature: boolean;
	private readonly maxPayloadSizeBytes: number;
	private readonly seenDeliveries = new Map<string, NormalizedIntakeEvent>();

	constructor(options: IntakeManagerOptions = {}) {
		this.defaultSecret = options.defaultSecret;
		this.secretsBySource = new Map(Object.entries(options.secretsBySource ?? {}));
		this.requireSignature = options.requireSignature ?? true;
		this.maxPayloadSizeBytes = options.maxPayloadSizeBytes ?? 5 * 1024 * 1024;
	}

	/**
	 * Verifies HMAC-SHA256 signature using constant-time comparison to prevent timing attacks.
	 */
	verifySignature(payload: string | Buffer, signatureHeader: string | undefined, secret: string): boolean {
		if (!signatureHeader || !secret) {
			return false;
		}

		let sigHex = signatureHeader.trim();
		if (sigHex.startsWith("sha256=")) {
			sigHex = sigHex.slice(7).trim();
		}

		if (!/^[0-9a-fA-F]{64}$/.test(sigHex)) {
			return false;
		}

		const expectedHex = createHmac("sha256", secret).update(payload).digest("hex");
		const sigBuffer = Buffer.from(sigHex, "hex");
		const expectedBuffer = Buffer.from(expectedHex, "hex");

		if (sigBuffer.length !== expectedBuffer.length) {
			return false;
		}

		return timingSafeEqual(sigBuffer, expectedBuffer);
	}

	/**
	 * Computes the SHA-256 payload digest.
	 */
	computePayloadDigest(payload: string | Buffer): string {
		return createHash("sha256").update(payload).digest("hex");
	}

	/**
	 * Processes and normalizes an inbound webhook delivery.
	 * Fails closed on untrusted or unsigned payloads.
	 * Deduplicates events by (source, deliveryId).
	 */
	processWebhook(
		rawPayload: string | Buffer,
		headers: Record<string, string | string[] | undefined>,
		options: ProcessWebhookOptions = {},
	): NormalizedIntakeEvent {
		const receivedAt = new Date().toISOString();
		const source = options.source ?? "github";
		const payloadDigest = this.computePayloadDigest(rawPayload);

		// 1. Bound payload size
		const payloadLength = typeof rawPayload === "string" ? Buffer.byteLength(rawPayload) : rawPayload.length;
		if (payloadLength > this.maxPayloadSizeBytes) {
			return {
				source,
				deliveryId: `del-${payloadDigest.slice(0, 16)}`,
				externalEventId: "",
				eventType: "unknown",
				repository: "",
				receivedAt,
				payloadDigest,
				state: "rejected",
				rejectionReason: `Payload size (${payloadLength} bytes) exceeds limit (${this.maxPayloadSizeBytes} bytes)`,
			};
		}

		// 2. Resolve signature header (case-insensitive)
		const lowerHeaders: Record<string, string> = {};
		for (const [key, val] of Object.entries(headers)) {
			if (val !== undefined) {
				lowerHeaders[key.toLowerCase()] = Array.isArray(val) ? val[0] : val;
			}
		}

		const signatureHeader = lowerHeaders["x-hub-signature-256"] ?? lowerHeaders["x-signature-256"];
		const deliveryIdHeader = lowerHeaders["x-github-delivery"] ?? lowerHeaders["x-delivery-id"];
		const eventTypeHeader = lowerHeaders["x-github-event"] ?? lowerHeaders["x-event-type"];

		// 3. Verify signature if required
		const secret = options.secret ?? this.secretsBySource.get(source) ?? this.defaultSecret;
		if (this.requireSignature) {
			if (!secret) {
				return {
					source,
					deliveryId: deliveryIdHeader ?? `del-${payloadDigest.slice(0, 16)}`,
					externalEventId: "",
					eventType: eventTypeHeader ?? "unknown",
					repository: "",
					receivedAt,
					payloadDigest,
					state: "rejected",
					rejectionReason: `No webhook verification secret configured for source '${source}'`,
				};
			}

			const isValid = this.verifySignature(rawPayload, signatureHeader, secret);
			if (!isValid) {
				return {
					source,
					deliveryId: deliveryIdHeader ?? `del-${payloadDigest.slice(0, 16)}`,
					externalEventId: "",
					eventType: eventTypeHeader ?? "unknown",
					repository: "",
					receivedAt,
					payloadDigest,
					state: "rejected",
					rejectionReason: "Invalid or missing HMAC-SHA256 signature",
				};
			}
		}

		// 4. Parse payload
		let parsed: Record<string, unknown>;
		try {
			const text = typeof rawPayload === "string" ? rawPayload : rawPayload.toString("utf-8");
			parsed = JSON.parse(text);
			if (!parsed || typeof parsed !== "object") {
				throw new Error("Payload is not a valid JSON object");
			}
		} catch (err: unknown) {
			return {
				source,
				deliveryId: deliveryIdHeader ?? `del-${payloadDigest.slice(0, 16)}`,
				externalEventId: "",
				eventType: eventTypeHeader ?? "unknown",
				repository: "",
				receivedAt,
				payloadDigest,
				state: "rejected",
				rejectionReason: `Malformed JSON payload: ${err instanceof Error ? err.message : String(err)}`,
			};
		}

		// 5. Extract allowlisted fields
		const deliveryId =
			deliveryIdHeader ??
			(typeof parsed.delivery_id === "string" ? parsed.delivery_id : undefined) ??
			(typeof parsed.deliveryId === "string" ? parsed.deliveryId : undefined) ??
			`del-${payloadDigest.slice(0, 16)}`;

		// 6. Deduplication check by (source, deliveryId)
		const dedupeKey = `${source}:${deliveryId}`;
		const existing = this.seenDeliveries.get(dedupeKey);
		if (existing) {
			return {
				...existing,
				state: "deduplicated",
			};
		}

		// Normalization of allowlisted fields
		let repository = "";
		if (parsed.repository && typeof parsed.repository === "object") {
			const repoObj = parsed.repository as Record<string, unknown>;
			if (typeof repoObj.full_name === "string") {
				repository = repoObj.full_name;
			} else if (typeof repoObj.name === "string") {
				repository = repoObj.name;
			}
		} else if (typeof parsed.repository === "string") {
			repository = parsed.repository;
		}

		let action: string | undefined;
		if (typeof parsed.action === "string") {
			action = parsed.action;
		}

		const eventType = eventTypeHeader ?? (action ? `event.${action}` : "webhook");

		let actor: string | undefined;
		if (parsed.sender && typeof parsed.sender === "object") {
			const senderObj = parsed.sender as Record<string, unknown>;
			if (typeof senderObj.login === "string") {
				actor = senderObj.login;
			}
		}

		let ref: string | undefined;
		let commitSha: string | undefined;
		let pullRequestNumber: number | undefined;
		let issueNumber: number | undefined;
		let title: string | undefined;
		let body: string | undefined;
		const labels: string[] = [];

		if (parsed.pull_request && typeof parsed.pull_request === "object") {
			const pr = parsed.pull_request as Record<string, unknown>;
			pullRequestNumber = typeof pr.number === "number" ? pr.number : undefined;
			if (typeof pr.title === "string") title = pr.title;
			if (typeof pr.body === "string") body = pr.body;
			if (pr.head && typeof pr.head === "object") {
				const head = pr.head as Record<string, unknown>;
				if (typeof head.ref === "string") ref = head.ref;
				if (typeof head.sha === "string") commitSha = head.sha;
			}
			if (Array.isArray(pr.labels)) {
				for (const item of pr.labels) {
					if (typeof item === "string") labels.push(item);
					else if (
						item &&
						typeof item === "object" &&
						typeof (item as Record<string, unknown>).name === "string"
					) {
						labels.push((item as Record<string, unknown>).name as string);
					}
				}
			}
		} else if (parsed.issue && typeof parsed.issue === "object") {
			const issue = parsed.issue as Record<string, unknown>;
			issueNumber = typeof issue.number === "number" ? issue.number : undefined;
			if (typeof issue.title === "string") title = issue.title;
			if (typeof issue.body === "string") body = issue.body;
			if (Array.isArray(issue.labels)) {
				for (const item of issue.labels) {
					if (typeof item === "string") labels.push(item);
					else if (
						item &&
						typeof item === "object" &&
						typeof (item as Record<string, unknown>).name === "string"
					) {
						labels.push((item as Record<string, unknown>).name as string);
					}
				}
			}
		}

		if (!ref && typeof parsed.ref === "string") {
			ref = parsed.ref;
			if (ref.startsWith("refs/heads/")) {
				ref = ref.slice(11);
			}
		}
		if (!commitSha && typeof parsed.after === "string") {
			commitSha = parsed.after;
		}

		const externalEventId = String(parsed.id ?? pullRequestNumber ?? issueNumber ?? deliveryId);

		const normalizedEvent: NormalizedIntakeEvent = {
			source,
			deliveryId,
			externalEventId,
			eventType,
			...(action ? { action } : {}),
			repository,
			receivedAt,
			payloadDigest,
			...(actor ? { actor } : {}),
			...(ref ? { ref } : {}),
			...(commitSha ? { commitSha } : {}),
			...(issueNumber !== undefined ? { issueNumber } : {}),
			...(pullRequestNumber !== undefined ? { pullRequestNumber } : {}),
			...(title ? { title } : {}),
			...(body ? { body } : {}),
			...(labels.length > 0 ? { labels } : {}),
			state: "normalized",
		};

		this.seenDeliveries.set(dedupeKey, normalizedEvent);
		return normalizedEvent;
	}

	getSeenDelivery(source: string, deliveryId: string): NormalizedIntakeEvent | undefined {
		return this.seenDeliveries.get(`${source}:${deliveryId}`);
	}

	clearSeenDeliveries(): void {
		this.seenDeliveries.clear();
	}
}
