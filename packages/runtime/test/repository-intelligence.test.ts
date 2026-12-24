import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CrossRepositoryGraph,
	FactStore,
	PurposeBoundRetriever,
	type RepositoryFact,
	RepositoryIndexer,
	RetrievalEvaluationHarness,
} from "../src/knowledge/index.ts";

describe("Plan 26 - Repository Intelligence and Context Sovereignty", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "repo-intel-test-"));
	});

	afterEach(() => {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// ignore cleanup errors
		}
	});

	describe("26.1 Sourced Fact Lifecycle & Access Classification", () => {
		it("supports extended categories and access classifications", () => {
			const store = new FactStore();

			const publicFact: RepositoryFact = {
				id: "fact-pub-1",
				claim: "Public API exported",
				source: { uri: "src/api.ts", revision: "rev-1" },
				scope: { repositoryPath: "src/api.ts" },
				category: "symbol",
				accessClassification: "public",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			};

			const internalFact: RepositoryFact = {
				id: "fact-int-1",
				claim: "Internal caching strategy",
				source: { uri: "src/cache.ts", revision: "rev-1" },
				scope: { repositoryPath: "src/cache.ts" },
				category: "decision",
				accessClassification: "internal",
				confidence: 0.9,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			};

			const confidentialFact: RepositoryFact = {
				id: "fact-conf-1",
				claim: "Customer PII encryption scheme",
				source: { uri: "src/security.ts", revision: "rev-1" },
				scope: { repositoryPath: "src/security.ts" },
				category: "policy",
				accessClassification: "confidential",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			};

			const restrictedFact: RepositoryFact = {
				id: "fact-rest-1",
				claim: "Master key rotation procedure",
				source: { uri: "src/keys.ts", revision: "rev-1" },
				scope: { repositoryPath: "src/keys.ts" },
				category: "policy",
				accessClassification: "restricted",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			};

			store.register(publicFact);
			store.register(internalFact);
			store.register(confidentialFact);
			store.register(restrictedFact);

			// Public caller can only see public facts
			const publicQuery = store.factsFor(undefined, { callerClassification: "public" });
			expect(publicQuery.map((f) => f.id)).toEqual(["fact-pub-1"]);

			// Internal caller can see public and internal facts, but not confidential or restricted
			const internalQuery = store.factsFor(undefined, { callerClassification: "internal" });
			expect(internalQuery.map((f) => f.id).sort()).toEqual(["fact-int-1", "fact-pub-1"]);

			// Confidential caller can see public, internal, and confidential
			const confQuery = store.factsFor(undefined, { callerClassification: "confidential" });
			expect(confQuery.map((f) => f.id).sort()).toEqual(["fact-conf-1", "fact-int-1", "fact-pub-1"]);

			// Restricted caller can see all facts
			const restQuery = store.factsFor(undefined, { callerClassification: "restricted" });
			expect(restQuery.map((f) => f.id).sort()).toEqual(["fact-conf-1", "fact-int-1", "fact-pub-1", "fact-rest-1"]);
		});

		it("filters by category", () => {
			const store = new FactStore();

			store.register({
				id: "f-symbol",
				claim: "export function run()",
				source: { uri: "src/run.ts", revision: "r1" },
				scope: {},
				category: "symbol",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			store.register({
				id: "f-dep",
				claim: "Dependency typescript required",
				source: { uri: "package.json", revision: "r1" },
				scope: {},
				category: "dependency",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			store.register({
				id: "f-build",
				claim: "Build command: tsc",
				source: { uri: "package.json", revision: "r1" },
				scope: {},
				category: "build-command",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			const symOnly = store.factsFor(undefined, { categories: ["symbol"] });
			expect(symOnly.map((f) => f.id)).toEqual(["f-symbol"]);

			const buildAndDep = store.factsFor(undefined, { categories: ["build-command", "dependency"] });
			expect(buildAndDep.map((f) => f.id).sort()).toEqual(["f-build", "f-dep"]);
		});

		it("marks facts stale on source revision changes without rewriting history", () => {
			const store = new FactStore();

			store.register({
				id: "fact-v1",
				claim: "Legacy database client configured",
				source: { uri: "src/db.ts", revision: "commit-v1" },
				scope: { repositoryPath: "src/db.ts" },
				confidence: 0.95,
				invalidation: { kind: "revision-change", revision: "commit-v1" },
				createdAt: new Date().toISOString(),
			});

			expect(store.factsFor()).toHaveLength(1);
			expect(store.getStaleFacts()).toHaveLength(0);

			// Revision changes from commit-v1 to commit-v2
			store.onRevisionChange("commit-v1", "commit-v2");

			// Active query returns nothing
			expect(store.factsFor()).toHaveLength(0);

			// But history is preserved: fact is marked stale
			const staleFacts = store.getStaleFacts();
			expect(staleFacts).toHaveLength(1);
			expect(staleFacts[0]?.id).toBe("fact-v1");
			expect(staleFacts[0]?.state).toBe("stale");

			// Query with includeStale can still inspect historical facts
			const allFacts = store.factsFor(undefined, { includeStale: true });
			expect(allFacts).toHaveLength(1);
			expect(allFacts[0]?.id).toBe("fact-v1");
		});

		it("supports manual markStale with reasons and respects freshness cutoff", () => {
			const store = new FactStore();
			const t0 = new Date(Date.now() - 3600_000).toISOString();
			const t1 = new Date(Date.now() - 1800_000).toISOString();
			const t2 = new Date().toISOString();

			store.register({
				id: "fact-old",
				claim: "Old metric snapshot",
				source: { uri: "metrics.json", revision: "r1" },
				scope: {},
				confidence: 1.0,
				invalidation: { kind: "explicit-revoke" },
				observedAt: t0,
				createdAt: t0,
			});

			store.register({
				id: "fact-new",
				claim: "New metric snapshot",
				source: { uri: "metrics.json", revision: "r1" },
				scope: {},
				confidence: 1.0,
				invalidation: { kind: "explicit-revoke" },
				observedAt: t2,
				createdAt: t2,
			});

			// Filter with freshness cutoff t1
			const freshFacts = store.factsFor(undefined, { freshnessCutoff: t1 });
			expect(freshFacts.map((f) => f.id)).toEqual(["fact-new"]);

			// Manual markStale
			const marked = store.markStale("fact-new", "Replaced by real-time stream");
			expect(marked).toBe(true);
			expect(store.factsFor()).toHaveLength(1); // only fact-old is in active facts map
			expect(store.getStaleFacts().map((f) => f.id)).toEqual(["fact-new"]);
		});
	});

	describe("26.2 Incremental Repository Indexer", () => {
		it("indexes files, extracts symbols, commands, and dependencies without code execution", () => {
			// Set up temporary repository structure
			const pkgJson = {
				name: "@acme/core",
				version: "1.0.0",
				scripts: {
					build: "tsc -b",
					test: "vitest run",
				},
				dependencies: {
					zod: "^3.22.0",
				},
				devDependencies: {
					vitest: "^1.0.0",
				},
			};
			writeFileSync(join(tempDir, "package.json"), JSON.stringify(pkgJson, null, 2));

			const tsCode = `
export interface UserConfig {
  retries: number;
}

export class Engine {
  start(): void {}
}

export function createEngine(cfg: UserConfig): Engine {
  return new Engine();
}

export const DEFAULT_TIMEOUT: number = 5000;
`;
			writeFileSync(join(tempDir, "engine.ts"), tsCode);

			// Binary file with null bytes
			const binaryBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a]);
			writeFileSync(join(tempDir, "logo.png"), binaryBuf);

			// Git LFS pointer file
			const lfsContent = "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a...12\nsize 1048576\n";
			writeFileSync(join(tempDir, "model.onnx"), lfsContent);

			// Submodule pointer file (.git)
			writeFileSync(join(tempDir, ".git"), "gitdir: ../.git/modules/sub\n");

			const indexer = new RepositoryIndexer();
			const store = new FactStore();

			const { index, facts } = indexer.index(
				tempDir,
				{
					repositoryId: "acme-repo",
					revision: "commit-100",
					defaultBranch: "main",
					simulateParserErrorPaths: ["corrupt.ts"],
				},
				store,
			);

			// Check index structure
			expect(index.repositoryId).toBe("acme-repo");
			expect(index.revision).toBe("commit-100");
			expect(index.stats.totalFiles).toBeGreaterThanOrEqual(4);
			expect(index.stats.binaryFiles).toBe(1);

			// Check coverage states
			const logoEntry = index.files.get("logo.png");
			expect(logoEntry?.coverage).toBe("binary");

			const lfsEntry = index.files.get("model.onnx");
			expect(lfsEntry?.coverage).toBe("lfs-pointer");

			const gitEntry = index.files.get(".git");
			expect(gitEntry?.coverage).toBe("submodule");

			const engineEntry = index.files.get("engine.ts");
			expect(engineEntry?.coverage).toBe("indexed");
			expect(engineEntry?.language).toBe("typescript");
			expect(engineEntry?.symbols?.map((s) => s.name)).toContain("UserConfig");
			expect(engineEntry?.symbols?.map((s) => s.name)).toContain("Engine");
			expect(engineEntry?.symbols?.map((s) => s.name)).toContain("createEngine");
			expect(engineEntry?.symbols?.map((s) => s.name)).toContain("DEFAULT_TIMEOUT");

			// Check package.json commands extracted into facts
			const buildFact = facts.find((f) => f.category === "build-command");
			expect(buildFact).toBeDefined();
			expect(buildFact?.claim).toBe("Build command: tsc -b");

			const testFact = facts.find((f) => f.category === "test-command");
			expect(testFact).toBeDefined();
			expect(testFact?.claim).toBe("Test command: vitest run");

			// Check dependencies extracted
			const zodDepFact = facts.find((f) => f.claim.includes("Dependency zod"));
			expect(zodDepFact).toBeDefined();

			// Store received facts
			expect(store.factsFor()).toHaveLength(facts.length);
		});

		it("safely handles syntax/parser errors without throwing", () => {
			writeFileSync(join(tempDir, "valid.ts"), "export const x = 1;");
			// Malformed package.json
			writeFileSync(join(tempDir, "package.json"), "{ invalid json ");

			const indexer = new RepositoryIndexer();
			const { index } = indexer.index(tempDir, {
				repositoryId: "repo-err",
				revision: "rev-err",
				simulateParserErrorPaths: ["simulated-fail.ts"],
				files: [join(tempDir, "valid.ts"), join(tempDir, "package.json"), "simulated-fail.ts"],
			});

			expect(index.stats.errorFiles).toBeGreaterThanOrEqual(2);
			const pkgEntry = index.files.get("package.json");
			expect(pkgEntry?.coverage).toBe("parser-error");
			expect(pkgEntry?.error).toBeDefined();

			const simEntry = index.files.get("simulated-fail.ts");
			expect(simEntry?.coverage).toBe("parser-error");

			const validEntry = index.files.get("valid.ts");
			expect(validEntry?.coverage).toBe("indexed");
		});
	});

	describe("26.3 Purpose-Bound Context Retrieval", () => {
		it("prioritizes facts by task purpose and scrubs secrets", () => {
			const store = new FactStore();

			// Test command
			store.register({
				id: "fact-test-cmd",
				claim: "Test command: vitest run --coverage",
				source: { uri: "package.json", revision: "r1" },
				scope: {},
				category: "test-command",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			// Build command
			store.register({
				id: "fact-build-cmd",
				claim: "Build command: tsc --build",
				source: { uri: "package.json", revision: "r1" },
				scope: {},
				category: "build-command",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			// Architecture symbol
			store.register({
				id: "fact-symbol-arch",
				claim: "class OrderProcessingPipeline",
				source: { uri: "src/pipeline.ts", revision: "r1" },
				scope: {},
				category: "symbol",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			// Security policy
			store.register({
				id: "fact-policy",
				claim: "Security policy: All API endpoints require signed JWT with RS256",
				source: { uri: "docs/security.md", revision: "r1" },
				scope: {},
				category: "policy",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			// Fact with AWS Secret Key that must be scrubbed/rejected
			store.register({
				id: "fact-secret-aws",
				claim: "Configured AWS_SECRET_ACCESS_KEY: AKIAIOSFODNN7EXAMPLE secret",
				source: { uri: ".env.example", revision: "r1" },
				scope: {},
				category: "general",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			const retriever = new PurposeBoundRetriever(store);

			// Verification purpose
			const verifResult = retriever.retrieve({
				purpose: "verification",
				revision: "r1",
			});

			// Secret fact must be excluded
			expect(verifResult.selectedFacts.map((f) => f.id)).not.toContain("fact-secret-aws");
			expect(verifResult.exclusionReasons).toContainEqual({
				factId: "fact-secret-aws",
				reason: "secret-detected",
			});

			// Test command must be highest priority for verification
			expect(verifResult.selectedFacts[0]?.id).toBe("fact-test-cmd");
			expect(verifResult.selectedFacts[1]?.id).toBe("fact-build-cmd");
			expect(verifResult.citations).toHaveLength(verifResult.selectedFacts.length);
			expect(verifResult.cacheKey).toBeDefined();

			// Security review purpose
			const secResult = retriever.retrieve({
				purpose: "security-review",
				revision: "r1",
			});
			expect(secResult.selectedFacts[0]?.id).toBe("fact-policy");

			// Planning purpose
			const planResult = retriever.retrieve({
				purpose: "planning",
				revision: "r1",
			});
			expect(planResult.selectedFacts[0]?.id).toBe("fact-symbol-arch");
		});

		it("enforces token budgets and flags truncation and unresolved gaps", () => {
			const store = new FactStore();

			store.register({
				id: "fact-1",
				claim: "Short claim one",
				source: { uri: "a.ts", revision: "r1" },
				scope: {},
				category: "symbol",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			store.register({
				id: "fact-2",
				claim: "Second claim that has substantially more text and consumes significant budget tokens",
				source: { uri: "b.ts", revision: "r1" },
				scope: {},
				category: "symbol",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "r1" },
				createdAt: new Date().toISOString(),
			});

			const retriever = new PurposeBoundRetriever(store);

			// Very tight budget
			const result = retriever.retrieve({
				purpose: "verification",
				revision: "r1",
				tokenBudget: 8,
			});

			expect(result.truncated).toBe(true);
			expect(result.selectedFacts.length).toBeLessThan(2);
			expect(result.exclusionReasons).toContainEqual(expect.objectContaining({ reason: "token-budget-exceeded" }));

			// Verification purpose missing test-command and build-command
			expect(result.unresolvedGaps).toContain("Missing test-command for verification");
			expect(result.unresolvedGaps).toContain("Missing build-command for verification");
		});
	});

	describe("26.4 Cross-Repository Dependency & Symbol Graph", () => {
		it("detects downstream impact across repositories and enforces access boundaries", () => {
			const graph = new CrossRepositoryGraph();

			// Repo A: @corp/auth
			graph.addRepositoryFacts(
				"@corp/auth",
				[
					{
						id: "sym-verifyToken",
						claim: "function verifyToken(token: string): boolean",
						source: { uri: "src/token.ts", revision: "r1" },
						scope: {},
						category: "symbol",
						confidence: 1.0,
						invalidation: { kind: "revision-change", revision: "r1" },
						createdAt: new Date().toISOString(),
					},
				],
				{
					organization: "corp",
					accessClassification: "internal",
					packagesProvided: ["@corp/auth"],
				},
			);

			// Repo B: @corp/api-gateway (depends on @corp/auth)
			graph.addRepositoryFacts(
				"@corp/api-gateway",
				[
					{
						id: "dep-auth",
						claim: "Dependency @corp/auth required by package.json",
						source: { uri: "package.json", revision: "r1" },
						scope: {},
						category: "dependency",
						confidence: 1.0,
						invalidation: { kind: "revision-change", revision: "r1" },
						createdAt: new Date().toISOString(),
					},
					{
						id: "dep-unknown",
						claim: "Dependency @external/payment-sdk required by package.json",
						source: { uri: "package.json", revision: "r1" },
						scope: {},
						category: "dependency",
						confidence: 1.0,
						invalidation: { kind: "revision-change", revision: "r1" },
						createdAt: new Date().toISOString(),
					},
				],
				{
					organization: "corp",
					accessClassification: "internal",
					packagesProvided: ["@corp/api-gateway"],
				},
			);

			// Repo C: @corp/dashboard (depends on @corp/api-gateway)
			graph.addRepositoryFacts(
				"@corp/dashboard",
				[
					{
						id: "dep-gateway",
						claim: "Dependency @corp/api-gateway required by package.json",
						source: { uri: "package.json", revision: "r1" },
						scope: {},
						category: "dependency",
						confidence: 1.0,
						invalidation: { kind: "revision-change", revision: "r1" },
						createdAt: new Date().toISOString(),
					},
				],
				{
					organization: "corp",
					accessClassification: "public",
					packagesProvided: ["@corp/dashboard"],
				},
			);

			// Query impact of changes to @corp/auth
			const impact = graph.queryImpact("@corp/auth", "@corp/auth", {
				callerClassification: "internal",
				callerOrg: "corp",
			});

			expect(impact.accessible).toBe(true);
			const impactedIds = impact.impactedRepositories.map((n) => n.repositoryId);
			expect(impactedIds).toContain("@corp/api-gateway");
			expect(impactedIds).toContain("@corp/dashboard");

			// Check depths
			const gwNode = impact.impactedRepositories.find((n) => n.repositoryId === "@corp/api-gateway");
			const dashNode = impact.impactedRepositories.find((n) => n.repositoryId === "@corp/dashboard");
			expect(gwNode?.depth).toBe(1);
			expect(dashNode?.depth).toBe(2);

			// Detect unknown external dependency
			expect(impact.unknownDependencies).toContainEqual({
				status: "unknown",
				name: "@external/payment-sdk",
				referencingRepositoryId: "@corp/api-gateway",
			});

			// Public caller cannot access internal repo @corp/auth
			const restrictedImpact = graph.queryImpact("@corp/auth", "@corp/auth", {
				callerClassification: "public",
			});
			expect(restrictedImpact.accessible).toBe(false);
			expect(restrictedImpact.impactedRepositories).toHaveLength(0);
		});
	});

	describe("26.5 Retrieval Evaluation Harness", () => {
		it("evaluates cohorts and reports metrics across strategies", () => {
			const store = new FactStore();

			// Seed facts
			store.register({
				id: "fact-doc-1",
				claim: "Authentication module requires API token in Authorization header",
				source: { uri: "docs/auth.md", revision: "rev-main" },
				scope: {},
				category: "policy",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "rev-main" },
				accessClassification: "public",
				createdAt: new Date().toISOString(),
			});

			store.register({
				id: "fact-test-cmd",
				claim: "Test command: npm test",
				source: { uri: "package.json", revision: "rev-main" },
				scope: {},
				category: "test-command",
				confidence: 1.0,
				invalidation: { kind: "revision-change", revision: "rev-main" },
				accessClassification: "public",
				createdAt: new Date().toISOString(),
			});

			const harness = new RetrievalEvaluationHarness(store);

			const cohort = {
				id: "core-evaluation-cohort",
				name: "Core Verification & Policy Tasks",
				tasks: [
					{
						id: "task-test-command",
						query: "test command",
						purpose: "verification" as const,
						revision: "rev-main",
						requiredSources: ["package.json"],
						callerClassification: "public" as const,
					},
					{
						id: "task-auth-policy",
						query: "Authentication",
						purpose: "security-review" as const,
						revision: "rev-main",
						requiredSources: ["docs/auth.md"],
						callerClassification: "public" as const,
					},
				],
			};

			const reports = harness.compareStrategies(cohort);

			expect(reports["purpose-bound"]).toBeDefined();
			expect(reports["purpose-bound"].metrics.relevantSourceRecall).toBe(1.0);
			expect(reports["purpose-bound"].metrics.unsupportedAssertionCount).toBe(0);
			expect(reports["purpose-bound"].metrics.staleInclusionRate).toBe(0);
			expect(reports["purpose-bound"].metrics.unauthorizedInclusionRate).toBe(0);
			expect(reports["purpose-bound"].passed).toBe(true);

			expect(reports.lexical).toBeDefined();
			expect(reports.symbol).toBeDefined();
		});
	});
});
