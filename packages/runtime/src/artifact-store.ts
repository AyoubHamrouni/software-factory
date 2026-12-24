import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as readline from "node:readline";

export class ArtifactIntegrityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ArtifactIntegrityError";
	}
}

/**
 * Validates that an artifact sha256 digest is strictly 64 hexadecimal characters,
 * optionally prefixed with 'sha256:'. Rejects path traversal and malformed strings.
 */
export function isValidSha256(sha: string): boolean {
	if (typeof sha !== "string") return false;
	const clean = sha.startsWith("sha256:") ? sha.slice("sha256:".length) : sha;
	return /^[0-9a-fA-F]{64}$/.test(clean);
}

/**
 * Normalizes a sha256 string by removing optional 'sha256:' prefix and converting to lowercase.
 */
export function cleanSha256(sha: string): string {
	const raw = sha.startsWith("sha256:") ? sha.slice("sha256:".length) : sha;
	return raw.toLowerCase();
}

export interface ArtifactReference {
	sha256: string;
	mediaType: string;
	sizeBytes: number;
	path: string;
}

export interface ArtifactInspectionOptions {
	offset?: number; // 1-indexed line offset (default: 1)
	limit?: number; // max lines to return (default: 100)
	grep?: string | RegExp; // optional regex or substring filter
}

export interface ArtifactInspectionResult {
	sha256: string;
	totalLines: number;
	offset: number;
	limit: number;
	returnedLines: number;
	hasMore: boolean;
	lines: string[];
	content: string;
	matchedLines?: number;
}

export interface ArtifactVerificationResult {
	valid: boolean;
	reason?: string;
}

/** Local content-addressed artifact store for outputs that should not be embedded in model context. */
export class ArtifactStore {
	readonly rootDirectory: string;

	constructor(rootDirectory: string) {
		this.rootDirectory = rootDirectory;
	}

	private resolveArtifactPath(referenceOrSha: ArtifactReference | string): {
		canonicalPath: string;
		cleanSha: string;
	} {
		const rawSha = typeof referenceOrSha === "string" ? referenceOrSha : referenceOrSha.sha256;
		if (!isValidSha256(rawSha)) {
			throw new ArtifactIntegrityError(`Invalid artifact digest syntax: "${rawSha}"`);
		}
		const cleanSha = cleanSha256(rawSha);
		const storeRoot = resolve(this.rootDirectory);
		const canonicalPath = resolve(storeRoot, "sha256", cleanSha);

		// Path confinement check: must be strictly inside storeRoot/sha256
		const shaDir = resolve(storeRoot, "sha256");
		if (!canonicalPath.startsWith(`${shaDir}/`) && canonicalPath !== shaDir) {
			throw new ArtifactIntegrityError(`Artifact path escapes artifact store root: "${canonicalPath}"`);
		}

		if (typeof referenceOrSha === "object" && "path" in referenceOrSha && typeof referenceOrSha.path === "string") {
			const suppliedPath = resolve(referenceOrSha.path);
			if (suppliedPath !== canonicalPath) {
				throw new ArtifactIntegrityError(
					`Artifact path reference "${suppliedPath}" does not match canonical store location "${canonicalPath}"`,
				);
			}
		}

		return { canonicalPath, cleanSha };
	}

	putText(text: string, mediaType: string = "text/plain; charset=utf-8"): ArtifactReference {
		const bytes = Buffer.from(text, "utf8");
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const storeRoot = resolve(this.rootDirectory);
		const path = join(storeRoot, "sha256", sha256);
		if (!existsSync(path)) {
			mkdirSync(dirname(path), { recursive: true });
			const temporaryPath = `${path}.${process.pid}.tmp`;
			writeFileSync(temporaryPath, bytes, { flag: "wx" });
			try {
				renameSync(temporaryPath, path);
			} catch (error) {
				if (!existsSync(path)) throw error;
			}
		}
		return { sha256, mediaType, sizeBytes: bytes.byteLength, path };
	}

	/**
	 * Reads an artifact's content as text.
	 * By default, re-hashes the stored file bytes and asserts they match the sha256.
	 * Throws ArtifactIntegrityError if missing, invalid digest, path unconfined, or content modified.
	 */
	readText(referenceOrSha: ArtifactReference | string, rehash = true): string {
		const { canonicalPath, cleanSha } = this.resolveArtifactPath(referenceOrSha);
		if (!existsSync(canonicalPath)) {
			throw new ArtifactIntegrityError(`Artifact with sha256 "${cleanSha}" not found at path "${canonicalPath}"`);
		}
		const bytes = readFileSync(canonicalPath);
		if (rehash) {
			const computedSha = createHash("sha256").update(bytes).digest("hex");
			if (computedSha !== cleanSha) {
				throw new ArtifactIntegrityError(
					`Artifact integrity check failed for "${cleanSha}": computed sha256 "${computedSha}" does not match expected digest`,
				);
			}
		}
		return bytes.toString("utf8");
	}

	getText(referenceOrSha: ArtifactReference | { sha256: string } | string): string {
		if (typeof referenceOrSha === "string") {
			return this.readText(referenceOrSha);
		}
		if ("path" in referenceOrSha && typeof (referenceOrSha as ArtifactReference).path === "string") {
			return this.readText(referenceOrSha as ArtifactReference);
		}
		return this.readText(referenceOrSha.sha256);
	}

	has(sha256: string): boolean {
		if (!isValidSha256(sha256)) return false;
		try {
			const { canonicalPath } = this.resolveArtifactPath(sha256);
			return existsSync(canonicalPath);
		} catch {
			return false;
		}
	}

	/**
	 * Verifies an artifact's integrity: validates digest syntax, checks store confinement,
	 * verifies existence on disk, and rehashes file content to detect tampering or corruption.
	 */
	verifyArtifact(referenceOrSha: ArtifactReference | string): ArtifactVerificationResult {
		try {
			const { canonicalPath, cleanSha } = this.resolveArtifactPath(referenceOrSha);
			if (!existsSync(canonicalPath)) {
				return { valid: false, reason: `Artifact not found at path "${canonicalPath}"` };
			}
			const bytes = readFileSync(canonicalPath);
			const computedSha = createHash("sha256").update(bytes).digest("hex");
			if (computedSha !== cleanSha) {
				return {
					valid: false,
					reason: `Artifact content modified: computed sha256 "${computedSha}" does not match "${cleanSha}"`,
				};
			}
			return { valid: true };
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			return { valid: false, reason: msg };
		}
	}

	/**
	 * Inspects a bounded slice of an artifact without loading the entire content into memory.
	 * Supports pagination (offset/limit) and regex/substring grep pushdown.
	 */
	async inspect(
		referenceOrSha: ArtifactReference | string,
		options: ArtifactInspectionOptions = {},
	): Promise<ArtifactInspectionResult> {
		const { canonicalPath, cleanSha: sha256 } = this.resolveArtifactPath(referenceOrSha);

		if (!existsSync(canonicalPath)) {
			throw new ArtifactIntegrityError(`Artifact with sha256 "${sha256}" not found at path "${canonicalPath}"`);
		}

		const offset = Math.max(1, options.offset ?? 1);
		const limit = Math.max(1, options.limit ?? 100);
		const grepFilter = options.grep
			? typeof options.grep === "string"
				? new RegExp(options.grep, "i")
				: options.grep
			: undefined;

		const fileStream = createReadStream(canonicalPath, { encoding: "utf8" });
		const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

		let totalLines = 0;
		let matchingLineIndex = 0;
		const selectedLines: string[] = [];
		let matchedLinesCount = 0;

		for await (const line of rl) {
			totalLines++;
			const isMatch = grepFilter ? grepFilter.test(line) : true;
			if (isMatch) {
				matchedLinesCount++;
				matchingLineIndex++;
				if (matchingLineIndex >= offset && selectedLines.length < limit) {
					selectedLines.push(line);
				}
			}
		}

		const totalRelevant = grepFilter ? matchedLinesCount : totalLines;
		const hasMore = totalRelevant > offset + selectedLines.length - 1;

		return {
			sha256,
			totalLines,
			offset,
			limit,
			returnedLines: selectedLines.length,
			hasMore,
			lines: selectedLines,
			content: selectedLines.join("\n"),
			matchedLines: grepFilter ? matchedLinesCount : undefined,
		};
	}
}
