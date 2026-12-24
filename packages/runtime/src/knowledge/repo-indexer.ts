import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { FactStore } from "./fact-store.ts";
import type {
	AccessClassification,
	ExtractedSymbol,
	FileIndexEntry,
	IndexCoverageState,
	RepositoryFact,
	RepositoryIndex,
	RepositoryIndexStats,
} from "./types.ts";

export interface IndexRepositoryOptions {
	repositoryId: string;
	revision: string;
	defaultBranch?: string;
	basePath?: string;
	files?: string[];
	fileExtensions?: string[];
	ignoredDirs?: string[];
	maxFileSize?: number;
	accessClassification?: AccessClassification;
	simulateParserErrorPaths?: string[];
}

const BINARY_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".ico",
	".webp",
	".pdf",
	".zip",
	".tar",
	".gz",
	".tgz",
	".7z",
	".bin",
	".exe",
	".dll",
	".so",
	".dylib",
	".wasm",
	".class",
	".pyc",
	".woff",
	".woff2",
	".ttf",
	".eot",
	".mp3",
	".mp4",
	".mov",
	".avi",
	".parquet",
]);

const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".artifacts", ".system_generated"]);

/**
 * Safe, static repository indexer operating purely on filesystem artifacts
 * without executing repository code.
 */
export class RepositoryIndexer {
	/**
	 * Indexes a directory tree or explicit list of files into a RepositoryIndex
	 * and derives RepositoryFacts without executing any repository code.
	 */
	index(
		directory: string,
		options: IndexRepositoryOptions,
		store?: FactStore,
	): { index: RepositoryIndex; facts: RepositoryFact[] } {
		const root = isAbsolute(directory) ? directory : resolve(process.cwd(), directory);
		const basePath = options.basePath
			? isAbsolute(options.basePath)
				? options.basePath
				: resolve(process.cwd(), options.basePath)
			: root;
		const ignoredDirs = options.ignoredDirs ? new Set(options.ignoredDirs) : DEFAULT_IGNORED_DIRS;
		const classification: AccessClassification = options.accessClassification ?? "public";

		const targetFiles: string[] = [];
		if (options.files && options.files.length > 0) {
			for (const f of options.files) {
				const full = isAbsolute(f) ? f : resolve(basePath, f);
				targetFiles.push(full);
			}
		} else if (existsSync(root)) {
			this.walkDirectory(root, options.fileExtensions, ignoredDirs, targetFiles);
		}

		const filesMap = new Map<string, FileIndexEntry>();
		const extractedFacts: RepositoryFact[] = [];
		let binaryCount = 0;
		let errorCount = 0;
		let coveredCount = 0;
		let totalSymbols = 0;
		let totalDependencies = 0;

		const simulatedErrors = new Set((options.simulateParserErrorPaths ?? []).map((p) => p.replace(/\\/g, "/")));

		for (const fullPath of targetFiles) {
			const relPath = relative(basePath, fullPath).replace(/\\/g, "/");

			// Check simulated error
			if (simulatedErrors.has(relPath)) {
				errorCount++;
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "parser-error",
					sizeBytes: 0,
					digest: "error",
					error: "Simulated syntax/parser error during static indexing",
				});
				continue;
			}

			let stats: import("node:fs").Stats;
			try {
				stats = statSync(fullPath);
			} catch (err: unknown) {
				errorCount++;
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "parser-error",
					sizeBytes: 0,
					digest: "error",
					error: err instanceof Error ? err.message : String(err),
				});
				continue;
			}

			// Submodule check: .git file with gitdir
			if (relPath.endsWith("/.git") || relPath === ".git") {
				try {
					const content = readFileSync(fullPath, "utf-8");
					if (content.startsWith("gitdir:")) {
						filesMap.set(relPath, {
							path: relPath,
							revision: options.revision,
							coverage: "submodule",
							sizeBytes: stats.size,
							digest: this.computeDigest(Buffer.from(content)),
						});
						continue;
					}
				} catch {
					// Fall through to regular handling
				}
			}

			// Binary check via extension
			const ext = this.getExtension(relPath);
			if (BINARY_EXTENSIONS.has(ext)) {
				binaryCount++;
				let digest = "binary";
				try {
					const buf = readFileSync(fullPath);
					digest = this.computeDigest(buf);
				} catch {
					// keep digest as binary
				}
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "binary",
					sizeBytes: stats.size,
					digest,
				});
				continue;
			}

			// Read file content
			let buffer: Buffer;
			try {
				buffer = readFileSync(fullPath);
			} catch (err: unknown) {
				errorCount++;
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "parser-error",
					sizeBytes: stats.size,
					digest: "error",
					error: err instanceof Error ? err.message : String(err),
				});
				continue;
			}

			// Binary check via null bytes
			if (this.hasNullBytes(buffer)) {
				binaryCount++;
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "binary",
					sizeBytes: stats.size,
					digest: this.computeDigest(buffer),
				});
				continue;
			}

			const textContent = buffer.toString("utf-8");

			// LFS pointer check
			if (textContent.startsWith("version https://git-lfs.github.com/spec/v1")) {
				filesMap.set(relPath, {
					path: relPath,
					revision: options.revision,
					coverage: "lfs-pointer",
					sizeBytes: stats.size,
					digest: this.computeDigest(buffer),
				});
				continue;
			}

			// Language detection
			const language = this.detectLanguage(ext);
			const digest = this.computeDigest(buffer);

			let symbols: ExtractedSymbol[] | undefined;
			let dependencies: string[] | undefined;
			let coverage: IndexCoverageState = "indexed";
			let parseError: string | undefined;

			try {
				if (language === "typescript" || language === "javascript") {
					symbols = this.extractSymbols(textContent);
					totalSymbols += symbols.length;
				}

				if (relPath.endsWith("package.json")) {
					const pkgData = JSON.parse(textContent);
					dependencies = [];
					if (pkgData.dependencies && typeof pkgData.dependencies === "object") {
						for (const dep of Object.keys(pkgData.dependencies)) {
							dependencies.push(dep);
						}
					}
					if (pkgData.devDependencies && typeof pkgData.devDependencies === "object") {
						for (const dep of Object.keys(pkgData.devDependencies)) {
							if (!dependencies.includes(dep)) {
								dependencies.push(dep);
							}
						}
					}
					totalDependencies += dependencies.length;

					// Build / test commands extraction
					if (pkgData.scripts && typeof pkgData.scripts === "object") {
						if (pkgData.scripts.build) {
							extractedFacts.push({
								id: `fact-build-cmd-${this.slugify(relPath)}`,
								claim: `Build command: ${pkgData.scripts.build}`,
								source: { uri: relPath, revision: options.revision },
								scope: { repositoryPath: relPath },
								category: "build-command",
								confidence: 1.0,
								invalidation: { kind: "revision-change", revision: options.revision },
								accessClassification: classification,
								state: "active",
								extractor: { name: "repo-indexer", version: "1.0.0" },
								createdAt: new Date().toISOString(),
							});
						}
						if (pkgData.scripts.test) {
							extractedFacts.push({
								id: `fact-test-cmd-${this.slugify(relPath)}`,
								claim: `Test command: ${pkgData.scripts.test}`,
								source: { uri: relPath, revision: options.revision },
								scope: { repositoryPath: relPath },
								category: "test-command",
								confidence: 1.0,
								invalidation: { kind: "revision-change", revision: options.revision },
								accessClassification: classification,
								state: "active",
								extractor: { name: "repo-indexer", version: "1.0.0" },
								createdAt: new Date().toISOString(),
							});
						}
					}
				} else if (relPath.endsWith("Cargo.toml")) {
					dependencies = this.extractCargoDependencies(textContent);
					totalDependencies += dependencies.length;
				} else if (relPath.endsWith("requirements.txt")) {
					dependencies = this.extractRequirements(textContent);
					totalDependencies += dependencies.length;
				}
			} catch (err: unknown) {
				coverage = "parser-error";
				parseError = err instanceof Error ? err.message : String(err);
				errorCount++;
			}

			if (coverage === "indexed") {
				coveredCount++;

				// Register file fact
				extractedFacts.push({
					id: `fact-file-${this.slugify(relPath)}`,
					claim: `File ${relPath} (${stats.size} bytes, language: ${language ?? "text"})`,
					source: { uri: relPath, revision: options.revision },
					scope: { repositoryPath: relPath },
					category: "file",
					confidence: 1.0,
					invalidation: { kind: "revision-change", revision: options.revision },
					accessClassification: classification,
					state: "active",
					extractor: { name: "repo-indexer", version: "1.0.0" },
					createdAt: new Date().toISOString(),
				});

				// Register symbol facts
				if (symbols) {
					for (const sym of symbols) {
						extractedFacts.push({
							id: `fact-symbol-${this.slugify(relPath)}-${sym.name}`,
							claim: `${sym.kind} ${sym.name}${sym.signature ? ` ${sym.signature}` : ""}`.trim(),
							source: { uri: relPath, revision: options.revision },
							scope: { repositoryPath: relPath },
							category: "symbol",
							confidence: 1.0,
							invalidation: { kind: "revision-change", revision: options.revision },
							accessClassification: classification,
							state: "active",
							extractor: { name: "repo-indexer", version: "1.0.0" },
							createdAt: new Date().toISOString(),
						});
					}
				}

				// Register dependency facts
				if (dependencies) {
					for (const dep of dependencies) {
						extractedFacts.push({
							id: `fact-dep-${this.slugify(relPath)}-${this.slugify(dep)}`,
							claim: `Dependency ${dep} required by ${relPath}`,
							source: { uri: relPath, revision: options.revision },
							scope: { repositoryPath: relPath },
							category: "dependency",
							confidence: 1.0,
							invalidation: { kind: "revision-change", revision: options.revision },
							accessClassification: classification,
							state: "active",
							extractor: { name: "repo-indexer", version: "1.0.0" },
							createdAt: new Date().toISOString(),
						});
					}
				}
			}

			filesMap.set(relPath, {
				path: relPath,
				revision: options.revision,
				coverage,
				sizeBytes: stats.size,
				language,
				symbols,
				dependencies,
				digest,
				error: parseError,
			});
		}

		const stats: RepositoryIndexStats = {
			totalFiles: filesMap.size,
			coveredFiles: coveredCount,
			binaryFiles: binaryCount,
			errorFiles: errorCount,
			totalSymbols,
			totalDependencies,
		};

		const index: RepositoryIndex = {
			repositoryId: options.repositoryId,
			revision: options.revision,
			defaultBranch: options.defaultBranch,
			files: filesMap,
			indexedAt: new Date().toISOString(),
			stats,
		};

		if (store) {
			for (const fact of extractedFacts) {
				store.register(fact);
			}
		}

		return { index, facts: extractedFacts };
	}

	private extractSymbols(sourceCode: string): ExtractedSymbol[] {
		const symbols: ExtractedSymbol[] = [];
		const lines = sourceCode.split("\n");

		const patterns: Array<{
			kind: ExtractedSymbol["kind"];
			regex: RegExp;
		}> = [
			{
				kind: "function",
				regex: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*(\([^)]*\)(?:\s*:\s*[^{]+)?)/,
			},
			{
				kind: "class",
				regex: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?(?:\s+extends\s+[^{]+)?(?:\s+implements\s+[^{]+)?/,
			},
			{
				kind: "interface",
				regex: /^(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?(?:\s+extends\s+[^{]+)?/,
			},
			{
				kind: "type",
				regex: /^(?:export\s+)?type\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?\s*=/,
			},
			{
				kind: "const",
				regex: /^(?:export\s+)?const\s+([a-zA-Z0-9_$]+)(?:\s*:\s*([^=]+))?\s*=/,
			},
		];

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!.trim();
			if (!line || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) continue;

			for (const { kind, regex } of patterns) {
				const match = regex.exec(line);
				if (match) {
					const name = match[1]!;
					let signature: string | undefined;

					if (kind === "function" && match[2]) {
						signature = match[2].trim();
					} else if (kind === "const" && match[2]) {
						signature = `: ${match[2].trim()}`;
					}

					symbols.push({
						name,
						kind,
						signature,
						lineNumber: i + 1,
					});
					break;
				}
			}
		}

		return symbols;
	}

	private extractCargoDependencies(content: string): string[] {
		const deps: string[] = [];
		let inDeps = false;
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.startsWith("[dependencies") || trimmed.startsWith("[dev-dependencies")) {
				inDeps = true;
				continue;
			}
			if (trimmed.startsWith("[") && inDeps) {
				inDeps = false;
				continue;
			}
			if (inDeps && trimmed && !trimmed.startsWith("#")) {
				const eqIdx = trimmed.indexOf("=");
				if (eqIdx > 0) {
					deps.push(trimmed.slice(0, eqIdx).trim());
				}
			}
		}
		return deps;
	}

	private extractRequirements(content: string): string[] {
		const deps: string[] = [];
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const dep = trimmed.split(/[=><~]/)[0]?.trim();
			if (dep) {
				deps.push(dep);
			}
		}
		return deps;
	}

	private computeDigest(buffer: Buffer): string {
		return createHash("sha256").update(buffer).digest("hex");
	}

	private hasNullBytes(buffer: Buffer): boolean {
		const checkLen = Math.min(buffer.length, 8000);
		for (let i = 0; i < checkLen; i++) {
			if (buffer[i] === 0) return true;
		}
		return false;
	}

	private getExtension(filePath: string): string {
		const dotIdx = filePath.lastIndexOf(".");
		return dotIdx >= 0 ? filePath.slice(dotIdx).toLowerCase() : "";
	}

	private detectLanguage(ext: string): string | undefined {
		switch (ext) {
			case ".ts":
			case ".tsx":
				return "typescript";
			case ".js":
			case ".jsx":
			case ".mjs":
			case ".cjs":
				return "javascript";
			case ".json":
				return "json";
			case ".md":
				return "markdown";
			case ".toml":
				return "toml";
			case ".rs":
				return "rust";
			case ".py":
				return "python";
			case ".go":
				return "go";
			case ".yaml":
			case ".yml":
				return "yaml";
			default:
				return undefined;
		}
	}

	private slugify(str: string): string {
		return str.replace(/[^a-zA-Z0-9]/g, "-");
	}

	private walkDirectory(
		dir: string,
		extensions: string[] | undefined,
		ignoredDirs: Set<string>,
		fileList: string[],
	): void {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}

		for (const entry of entries) {
			const fullPath = join(dir, entry);
			try {
				const stat = statSync(fullPath);
				if (stat.isDirectory()) {
					if (ignoredDirs.has(entry)) continue;
					this.walkDirectory(fullPath, extensions, ignoredDirs, fileList);
				} else if (stat.isFile()) {
					if (entry === ".git") {
						fileList.push(fullPath);
					} else if (ignoredDirs.has(entry)) {
					} else if (!extensions || extensions.length === 0 || extensions.some((ext) => entry.endsWith(ext))) {
						fileList.push(fullPath);
					}
				}
			} catch {
				// Ignore unreadable paths
			}
		}
	}
}
