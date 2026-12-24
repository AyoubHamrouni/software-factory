import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { FactStore } from "./fact-store.ts";
import type { ExtractedSymbol, FactScope, RepositoryFact } from "./types.ts";

export type { ExtractedSymbol } from "./types.ts";

export interface SymbolSearchOptions {
	/** Root directory containing source files to inspect. */
	directory?: string;
	rootPath?: string;
	/** Explicit list of file paths to inspect. */
	files?: string[];
	/** Pinned revision to associate with retrieved facts. */
	revision: string;
	/** Optional symbol name or regex to filter extracted symbols. */
	query?: string | RegExp;
	/** File extensions to inspect when traversing directories. Defaults to [".ts", ".tsx", ".js", ".jsx"]. */
	fileExtensions?: string[];
	/** Maximum number of facts to return. */
	maxResults?: number;
	/** Optional scope override. */
	scope?: FactScope;
	/** Base directory for relative URIs. Defaults to directory/rootPath. */
	basePath?: string;
}

const DEFAULT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".artifacts", ".system_generated"]);

/**
 * Symbol retriever extracting definitions (functions, classes, interfaces, types, consts)
 * from TypeScript and JavaScript source files at a pinned revision.
 */
export class SymbolRetriever {
	private readonly factStore?: FactStore;

	constructor(factStore?: FactStore) {
		this.factStore = factStore;
	}

	search(options: SymbolSearchOptions): RepositoryFact[] {
		const root = options.directory ?? options.rootPath ?? process.cwd();
		const basePath = options.basePath ?? root;
		const extensions = options.fileExtensions ?? DEFAULT_EXTENSIONS;
		const maxResults = options.maxResults ?? 100;

		const targetFiles: string[] = [];

		if (options.files && options.files.length > 0) {
			for (const f of options.files) {
				const full = isAbsolute(f) ? f : resolve(basePath, f);
				if (existsSync(full) && statSync(full).isFile()) {
					targetFiles.push(full);
				}
			}
		} else if (existsSync(root)) {
			this.walkDirectory(root, extensions, targetFiles);
		}

		const results: RepositoryFact[] = [];
		const isRegex = options.query instanceof RegExp;
		const queryStr = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";

		for (const filePath of targetFiles) {
			if (results.length >= maxResults) break;

			let content: string;
			try {
				content = readFileSync(filePath, "utf-8");
			} catch {
				continue;
			}

			const relPath = relative(basePath, filePath).replace(/\\/g, "/");
			const symbols = this.extractSymbols(content);

			for (const sym of symbols) {
				if (results.length >= maxResults) break;

				if (options.query) {
					let matches = false;
					if (isRegex) {
						matches =
							(options.query as RegExp).test(sym.name) || (options.query as RegExp).test(sym.signature ?? "");
					} else if (queryStr.length > 0) {
						matches =
							sym.name.toLowerCase().includes(queryStr) ||
							(sym.signature ? sym.signature.toLowerCase().includes(queryStr) : false);
					}
					if (!matches) continue;
				}

				const pathSlug = relPath.replace(/[^a-zA-Z0-9]/g, "-");
				const factId = `fact-symbol-${pathSlug}-${sym.name}`;

				const sigPart = sym.signature
					? sym.signature.startsWith(":") || sym.signature.startsWith("(")
						? sym.signature
						: ` ${sym.signature}`
					: "";
				const claim = `${sym.kind} ${sym.name}${sigPart}`.trim();

				const fact: RepositoryFact = {
					id: factId,
					claim,
					source: {
						uri: relPath,
						revision: options.revision,
					},
					scope: options.scope ?? {
						repositoryPath: relPath,
					},
					confidence: 1.0,
					invalidation: {
						kind: "revision-change",
						revision: options.revision,
					},
					createdAt: new Date().toISOString(),
				};

				if (this.factStore) {
					this.factStore.register(fact);
				}
				results.push(fact);
			}
		}

		return results;
	}

	extractSymbols(sourceCode: string): ExtractedSymbol[] {
		const symbols: ExtractedSymbol[] = [];
		const lines = sourceCode.split("\n");

		// Regex patterns for TypeScript and JavaScript declarations
		const patterns: Array<{
			kind: ExtractedSymbol["kind"];
			regex: RegExp;
		}> = [
			// export (async) function name(params): returnType
			{
				kind: "function",
				regex: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*(\([^)]*\)(?:\s*:\s*[^{]+)?)/,
			},
			// export class Name (extends Base)?
			{
				kind: "class",
				regex: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?(?:\s+extends\s+[^{]+)?(?:\s+implements\s+[^{]+)?/,
			},
			// export interface Name<T>? (extends Base)?
			{
				kind: "interface",
				regex: /^(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?(?:\s+extends\s+[^{]+)?/,
			},
			// export type Name<T>? = ...
			{
				kind: "type",
				regex: /^(?:export\s+)?type\s+([a-zA-Z0-9_$]+)(?:\s*<[^>]+>)?\s*=/,
			},
			// export const name(: Type)? = ...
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

	private walkDirectory(dir: string, extensions: string[], fileList: string[]): void {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}

		for (const entry of entries) {
			if (IGNORED_DIRS.has(entry)) continue;
			const fullPath = join(dir, entry);
			try {
				const stat = statSync(fullPath);
				if (stat.isDirectory()) {
					this.walkDirectory(fullPath, extensions, fileList);
				} else if (stat.isFile()) {
					if (extensions.some((ext) => entry.endsWith(ext))) {
						fileList.push(fullPath);
					}
				}
			} catch {
				// Ignore unreadable paths
			}
		}
	}
}
