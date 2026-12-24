import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalJsonStringify } from "../project/proposal-digest.ts";
import { type ControlPlaneStore, ResourceNotFoundError } from "./store.ts";
import type { EvidenceRecord, ExportManifest, SignedAccessToken } from "./types.ts";

export class TokenExpiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TokenExpiredError";
	}
}

export class InvalidTokenError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidTokenError";
	}
}

export interface GenerateAccessTokenOptions {
	orgId: string;
	resourceId: string;
	secretKey: string;
	expiresInSeconds?: number;
	scope?: string;
}

export interface DecodedAccessTokenPayload {
	orgId: string;
	resourceId: string;
	exp: number;
	scope: string;
	nonce: string;
}

function base64UrlEncode(buffer: Buffer): string {
	return buffer.toString("base64url");
}

function base64UrlDecode(str: string): Buffer {
	return Buffer.from(str, "base64url");
}

const SECRET_KEY_PATTERN = /(?:secret|password|bearer|authorization|(?:access_?)?token|api_?key|private_?key)/i;

export function redactSecrets<T>(data: T): T {
	if (data === null || data === undefined) return data;
	if (typeof data !== "object") return data;

	if (Array.isArray(data)) {
		return data.map((item) => redactSecrets(item)) as unknown as T;
	}

	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			result[key] = "[REDACTED]";
		} else if (typeof value === "object" && value !== null) {
			result[key] = redactSecrets(value);
		} else {
			result[key] = value;
		}
	}
	return result as T;
}

export class EvidenceGovernanceManager {
	private readonly store: ControlPlaneStore;

	constructor(store: ControlPlaneStore) {
		this.store = store;
	}

	generateAccessToken(options: GenerateAccessTokenOptions): SignedAccessToken {
		const expiresInSeconds = options.expiresInSeconds ?? 300; // default 5 minutes
		const exp = Date.now() + expiresInSeconds * 1000;
		const scope = options.scope ?? "read";
		const nonce = randomBytes(16).toString("hex");

		const payload: DecodedAccessTokenPayload = {
			orgId: options.orgId,
			resourceId: options.resourceId,
			exp,
			scope,
			nonce,
		};

		const payloadBuffer = Buffer.from(JSON.stringify(payload), "utf-8");
		const payloadB64 = base64UrlEncode(payloadBuffer);

		const hmac = createHmac("sha256", options.secretKey);
		hmac.update(payloadB64);
		const signatureB64 = base64UrlEncode(hmac.digest());

		const token = `${payloadB64}.${signatureB64}`;

		return {
			token,
			resourceId: options.resourceId,
			orgId: options.orgId,
			expiresAt: new Date(exp).toISOString(),
			signature: signatureB64,
			scope,
		};
	}

	verifyAccessToken(tokenString: string, secretKey: string): DecodedAccessTokenPayload {
		const parts = tokenString.split(".");
		if (parts.length !== 2) {
			throw new InvalidTokenError("Malformed access token structure");
		}
		const [payloadB64, signatureB64] = parts;

		const hmac = createHmac("sha256", secretKey);
		hmac.update(payloadB64);
		const expectedSignature = hmac.digest();
		const receivedSignature = base64UrlDecode(signatureB64);

		if (
			expectedSignature.length !== receivedSignature.length ||
			!timingSafeEqual(expectedSignature, receivedSignature)
		) {
			throw new InvalidTokenError("Invalid token signature");
		}

		let payload: DecodedAccessTokenPayload;
		try {
			payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf-8")) as DecodedAccessTokenPayload;
		} catch {
			throw new InvalidTokenError("Invalid token payload JSON");
		}

		if (payload.exp <= Date.now()) {
			throw new TokenExpiredError("Access token has expired");
		}

		return payload;
	}

	registerEvidence(
		evidence: Omit<EvidenceRecord, "createdAt"> & { createdAt?: string },
		actorId = "system",
	): EvidenceRecord {
		const record: EvidenceRecord = {
			...evidence,
			createdAt: evidence.createdAt ?? new Date().toISOString(),
		};
		const saved = this.store.createEvidence(record);

		this.store.appendAuditEvent({
			id: `audit-${randomBytes(16).toString("hex")}`,
			orgId: record.orgId,
			actorId,
			action: "evidence:registered",
			resourceType: "evidence",
			resourceId: record.id,
			timestamp: record.createdAt,
			details: {
				digest: record.digest,
				size: record.size,
				type: record.type,
				classification: record.classification,
				producer: record.producer,
			},
		});

		return saved;
	}

	generateExportManifest(orgId: string, actorId = "system"): ExportManifest {
		const organization = this.store.getOrganization(orgId);
		if (!organization) {
			throw new ResourceNotFoundError(`Organization '${orgId}' not found`);
		}

		const repositories = this.store.listRepositories(orgId);
		const environments = this.store.listEnvironments(orgId);
		const policies = this.store.listPolicies(orgId);
		const artifacts = this.store.listEvidence(orgId);
		const rawAuditTrail = this.store.listAuditEvents(orgId);

		// Sanitize audit details and resources to prevent secret leaks
		const sanitizedResources = redactSecrets({
			repositories,
			environments,
			policies,
			artifacts,
		});
		const sanitizedAuditTrail = redactSecrets(rawAuditTrail);

		const manifestData = {
			organization,
			resources: sanitizedResources,
			auditTrail: sanitizedAuditTrail,
		};

		const canonicalJson = canonicalJsonStringify(manifestData);
		const checksum = `sha256:${createHash("sha256").update(canonicalJson).digest("hex")}`;
		const exportedAt = new Date().toISOString();

		const manifest: ExportManifest = {
			organization,
			exportedAt,
			checksum,
			resources: sanitizedResources,
			auditTrail: sanitizedAuditTrail,
		};

		this.store.appendAuditEvent({
			id: `audit-${randomBytes(16).toString("hex")}`,
			orgId,
			actorId,
			action: "evidence:export_manifest_generated",
			resourceType: "export",
			resourceId: orgId,
			timestamp: exportedAt,
			details: {
				checksum,
				resourceCounts: {
					repositories: repositories.length,
					environments: environments.length,
					policies: policies.length,
					artifacts: artifacts.length,
					auditEvents: rawAuditTrail.length,
				},
			},
		});

		return manifest;
	}

	verifyExportManifest(manifest: ExportManifest): boolean {
		const manifestData = {
			organization: manifest.organization,
			resources: manifest.resources,
			auditTrail: manifest.auditTrail,
		};
		const canonicalJson = canonicalJsonStringify(manifestData);
		const computedChecksum = `sha256:${createHash("sha256").update(canonicalJson).digest("hex")}`;
		return computedChecksum === manifest.checksum;
	}
}
