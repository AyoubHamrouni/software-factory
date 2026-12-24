import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { FactStore } from "./fact-store.ts";
import type { FactScope, RepositoryFact } from "./types.ts";

export interface LexicalSearchOptions {
	/** Root directory containing source files to search. */
	directory?: string;
	rootPath?: string;
	/** Explicit list of file paths to search. */
	files?: string[];
	/** Pinned revision to associate with retrieved facts. */
	revision: string;
	/** Query string or RegExp pattern to search for in file contents. */
	query: string | RegExp;
	/** File extensions to inspect when traversing directories. Defaults to [".ts", ".js", ".json", ".md"]. */
	fileExtensions?: string[];
	/** Maximum number of facts to return. */
	maxResults?: number;
	/** Optional scope override. */
	scope?: FactScope;
	/** Base directory for relative URIs. Defaults to directory/rootPath. */
	basePath?: string;
}

const DEFAULT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".json", ".md"];
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".artifacts", ".system_generated"]);

/**
 * Lexical retriever searching source content at a pinned revision.
 * Returns provenance-bearing RepositoryFact items with file URI, line numbers, and snippet claims.
 */
export class LexicalRetriever {
	private readonly factStore?: FactStore;

	constructor(factStore?: FactStore) {
		this.factStore = factStore;
	}

	search(options: LexicalSearchOptions): RepositoryFact[] {
		const root = options.directory ?? options.rootPath ?? process.cwd();
		const basePath = options.basePath ?? root;
		const extensions = options.fileExtensions ?? DEFAULT_EXTENSIONS;
		const maxResults = options.maxResults ?? 50;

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
		const queryStr = typeof options.query === "string" ? options.query.toLowerCase() : "";

		for (const filePath of targetFiles) {
			if (results.length >= maxResults) break;

			let content: string;
			try {
				content = readFileSync(filePath, "utf-8");
			} catch {
				continue;
			}

			const relPath = relative(basePath, filePath).replace(/\\/g, "/");
			const lines = content.split("\n");

			for (let i = 0; i < lines.length; i++) {
				if (results.length >= maxResults) break;
				const line = lines[i]!;
				const trimmed = line.trim();
				if (!trimmed) continue;

				let matches = false;
				if (isRegex) {
					matches = (options.query as RegExp).test(line);
				} else {
					matches = line.toLowerCase().includes(queryStr);
				}

				if (matches) {
					const lineNum = i + 1;
					const pathSlug = relPath.replace(/[^a-zA-Z0-9]/g, "-");
					const factId = `fact-lexical-${pathSlug}-L${lineNum}`;

					const fact: RepositoryFact = {
						id: factId,
						claim: `${relPath}:${lineNum}: ${trimmed}`,
						source: {
							uri: relPath,
							revision: options.revision,
						},
						scope: options.scope ?? {
							repositoryPath: relPath,
						},
						confidence: 0.95,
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
		}

		return results;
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
