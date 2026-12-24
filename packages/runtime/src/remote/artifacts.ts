import { ArtifactIntegrityError, cleanSha256, isValidSha256 } from "../artifact-store.ts";
import { sha256 } from "./crypto.ts";
import type {
	ArtifactChunkDescriptor,
	ArtifactState,
	RemoteArtifactManifest,
	RemoteArtifactManifestItem,
} from "./types.ts";

export { ArtifactIntegrityError };

export class ArtifactQuotaExceededError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ArtifactQuotaExceededError";
	}
}

export interface RemoteArtifactEntry {
	digest: string;
	sizeBytes: number;
	mediaType: string;
	filename: string;
	state: ArtifactState;
	totalChunks?: number;
	chunks: Map<number, Buffer>;
	receivedBytes: number;
	assembledContent?: Buffer;
	declaredAt: string;
	committedAt?: string;
	rejectionReason?: string;
}

export interface DeclareArtifactOptions {
	digest: string;
	sizeBytes: number;
	mediaType?: string;
	filename?: string;
	totalChunks?: number;
}

export interface UploadChunkOptions {
	digest: string;
	chunkIndex: number;
	totalChunks: number;
	data: Buffer | Uint8Array;
	chunkDigest?: string;
}

export interface ArtifactStoreOptions {
	maxChunkSizeBytes?: number;
	maxArtifactSizeBytes?: number;
	maxTotalArtifacts?: number;
}

/**
 * Splits a buffer into chunk descriptors with individual SHA-256 digests.
 */
export function chunkBuffer(data: Buffer | Uint8Array, chunkSize = 1024 * 1024): ArtifactChunkDescriptor[] {
	const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	const totalChunks = Math.max(1, Math.ceil(buf.length / chunkSize));
	const chunks: ArtifactChunkDescriptor[] = [];

	for (let i = 0; i < totalChunks; i++) {
		const start = i * chunkSize;
		const end = Math.min(start + chunkSize, buf.length);
		const slice = buf.subarray(start, end);
		const chunkDigest = sha256(slice);
		chunks.push({
			chunkIndex: i,
			totalChunks,
			chunkDigest,
			data: slice,
		});
	}

	return chunks;
}

/**
 * Content-addressed, chunked remote artifact store.
 * Validates digests at chunk and artifact boundary, enforcing quota limits.
 */
export class RemoteArtifactStore {
	private readonly artifacts = new Map<string, RemoteArtifactEntry>();
	private readonly maxChunkSizeBytes: number;
	private readonly maxArtifactSizeBytes: number;
	private readonly maxTotalArtifacts: number;

	constructor(options: ArtifactStoreOptions = {}) {
		this.maxChunkSizeBytes = options.maxChunkSizeBytes ?? 1024 * 1024; // 1MB chunk limit
		this.maxArtifactSizeBytes = options.maxArtifactSizeBytes ?? 50 * 1024 * 1024; // 50MB limit
		this.maxTotalArtifacts = options.maxTotalArtifacts ?? 500;
	}

	/**
	 * Declares an artifact to be transferred.
	 */
	public declareArtifact(options: DeclareArtifactOptions, now = Date.now()): RemoteArtifactEntry {
		const clean = cleanSha256(options.digest);
		if (!isValidSha256(clean)) {
			throw new ArtifactIntegrityError(`Invalid sha256 digest: '${options.digest}'`);
		}

		if (options.sizeBytes > this.maxArtifactSizeBytes) {
			throw new ArtifactQuotaExceededError(
				`Artifact size (${options.sizeBytes} bytes) exceeds maximum permitted (${this.maxArtifactSizeBytes} bytes)`,
			);
		}

		if (this.artifacts.size >= this.maxTotalArtifacts && !this.artifacts.has(clean)) {
			throw new ArtifactQuotaExceededError(
				`Artifact store limit reached (maximum ${this.maxTotalArtifacts} artifacts)`,
			);
		}

		const existing = this.artifacts.get(clean);
		if (existing && existing.state === "committed") {
			return existing;
		}

		const entry: RemoteArtifactEntry = {
			digest: clean,
			sizeBytes: options.sizeBytes,
			mediaType: options.mediaType ?? "application/octet-stream",
			filename: options.filename ?? clean,
			state: "declared",
			totalChunks: options.totalChunks,
			chunks: new Map(),
			receivedBytes: 0,
			declaredAt: new Date(now).toISOString(),
		};

		this.artifacts.set(clean, entry);
		return entry;
	}

	/**
	 * Uploads a single chunk of an artifact.
	 * Rehashes chunk data and verifies it matches chunkDigest if provided.
	 */
	public uploadChunk(options: UploadChunkOptions): RemoteArtifactEntry {
		const clean = cleanSha256(options.digest);
		const entry = this.artifacts.get(clean);

		if (!entry) {
			throw new ArtifactIntegrityError(`Artifact '${clean}' must be declared before uploading chunks`);
		}

		if (entry.state === "committed") {
			return entry;
		}

		if (entry.state === "rejected") {
			throw new ArtifactIntegrityError(`Cannot upload chunk for rejected artifact: ${entry.rejectionReason}`);
		}

		const chunkData = Buffer.isBuffer(options.data) ? options.data : Buffer.from(options.data);

		if (chunkData.length > this.maxChunkSizeBytes) {
			entry.state = "rejected";
			entry.rejectionReason = `Chunk ${options.chunkIndex} size (${chunkData.length} bytes) exceeds limit (${this.maxChunkSizeBytes} bytes)`;
			throw new ArtifactQuotaExceededError(entry.rejectionReason);
		}

		// Rehash chunk
		const computedChunkDigest = sha256(chunkData);
		if (options.chunkDigest) {
			const expectedChunkDigest = cleanSha256(options.chunkDigest);
			if (computedChunkDigest !== expectedChunkDigest) {
				entry.state = "rejected";
				entry.rejectionReason = `Chunk ${options.chunkIndex} digest mismatch: expected ${expectedChunkDigest}, computed ${computedChunkDigest}`;
				throw new ArtifactIntegrityError(entry.rejectionReason);
			}
		}

		if (entry.totalChunks === undefined) {
			entry.totalChunks = options.totalChunks;
		}

		const existingChunk = entry.chunks.get(options.chunkIndex);
		if (!existingChunk) {
			entry.receivedBytes += chunkData.length;
			if (entry.receivedBytes > entry.sizeBytes) {
				entry.state = "rejected";
				entry.rejectionReason = `Received bytes (${entry.receivedBytes}) exceeds declared size (${entry.sizeBytes})`;
				throw new ArtifactQuotaExceededError(entry.rejectionReason);
			}
		}

		entry.chunks.set(options.chunkIndex, chunkData);
		entry.state = "transferring";

		return entry;
	}

	/**
	 * Verifies full rehash and commits artifact.
	 * Transitions declared/transferring -> verified -> committed.
	 */
	public verifyAndCommit(digest: string, now = Date.now()): RemoteArtifactEntry {
		const clean = cleanSha256(digest);
		const entry = this.artifacts.get(clean);

		if (!entry) {
			throw new ArtifactIntegrityError(`Artifact '${clean}' not found`);
		}

		if (entry.state === "committed") {
			return entry;
		}

		if (entry.state === "rejected") {
			throw new ArtifactIntegrityError(`Cannot commit rejected artifact: ${entry.rejectionReason}`);
		}

		const totalChunks = entry.totalChunks ?? entry.chunks.size;
		if (totalChunks === 0 && entry.sizeBytes > 0) {
			entry.state = "rejected";
			entry.rejectionReason = "Cannot verify artifact with no chunks received";
			throw new ArtifactIntegrityError(entry.rejectionReason);
		}

		for (let i = 0; i < totalChunks; i++) {
			if (!entry.chunks.has(i)) {
				entry.state = "rejected";
				entry.rejectionReason = `Missing chunk ${i} of ${totalChunks}`;
				throw new ArtifactIntegrityError(entry.rejectionReason);
			}
		}

		// Reassemble full content in chunk order
		const chunkList: Buffer[] = [];
		for (let i = 0; i < totalChunks; i++) {
			chunkList.push(entry.chunks.get(i)!);
		}
		const fullContent = Buffer.concat(chunkList);

		// Size check
		if (fullContent.length !== entry.sizeBytes) {
			entry.state = "rejected";
			entry.rejectionReason = `Assembled size (${fullContent.length}) does not match declared size (${entry.sizeBytes})`;
			throw new ArtifactIntegrityError(entry.rejectionReason);
		}

		// Full SHA-256 verification
		const computedDigest = sha256(fullContent);
		if (computedDigest !== clean) {
			entry.state = "rejected";
			entry.rejectionReason = `Full artifact digest mismatch: expected ${clean}, got ${computedDigest}`;
			throw new ArtifactIntegrityError(entry.rejectionReason);
		}

		// Transition: verified -> committed
		entry.state = "verified";
		entry.assembledContent = fullContent;
		entry.state = "committed";
		entry.committedAt = new Date(now).toISOString();

		return entry;
	}

	public getArtifact(digest: string): RemoteArtifactEntry | undefined {
		return this.artifacts.get(cleanSha256(digest));
	}

	public getArtifactContent(digest: string): Buffer | undefined {
		const entry = this.getArtifact(digest);
		return entry?.state === "committed" ? entry.assembledContent : undefined;
	}

	public hasArtifact(digest: string): boolean {
		const entry = this.getArtifact(digest);
		return entry !== undefined && entry.state === "committed";
	}

	public getManifest(): RemoteArtifactManifest {
		const manifestItems: RemoteArtifactManifestItem[] = [];
		for (const entry of this.artifacts.values()) {
			manifestItems.push({
				digest: entry.digest,
				sizeBytes: entry.sizeBytes,
				mediaType: entry.mediaType,
				filename: entry.filename,
				state: entry.state,
			});
		}
		return { artifacts: manifestItems };
	}
}
