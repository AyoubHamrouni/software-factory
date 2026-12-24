import { describe, expect, it } from "vitest";
import { FactStore } from "../src/knowledge/fact-store.ts";
import type { RepositoryFact } from "../src/knowledge/types.ts";

describe("FactStore - Repository-fact lifecycle", () => {
	it("rejects a fact without source, scope, or invalidation rule", () => {
		const store = new FactStore();

		// Missing source
		expect(() => {
			store.register({
				id: "fact-1",
				claim: "Missing source",
				scope: { repositoryPath: "src/index.ts" },
				confidence: 0.9,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			} as unknown as RepositoryFact);
		}).toThrow(/source/i);

		// Source with empty uri or revision
		expect(() => {
			store.register({
				id: "fact-2",
				claim: "Invalid source uri",
				source: { uri: "", revision: "rev-1" },
				scope: { repositoryPath: "src/index.ts" },
				confidence: 0.9,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			} as RepositoryFact);
		}).toThrow(/source/i);

		expect(() => {
			store.register({
				id: "fact-3",
				claim: "Invalid source revision",
				source: { uri: "file://src/index.ts", revision: "" },
				scope: { repositoryPath: "src/index.ts" },
				confidence: 0.9,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			} as RepositoryFact);
		}).toThrow(/source/i);

		// Missing scope
		expect(() => {
			store.register({
				id: "fact-4",
				claim: "Missing scope",
				source: { uri: "file://src/index.ts", revision: "rev-1" },
				confidence: 0.9,
				invalidation: { kind: "revision-change", revision: "rev-1" },
				createdAt: new Date().toISOString(),
			} as unknown as RepositoryFact);
		}).toThrow(/scope/i);

		// Missing invalidation rule
		expect(() => {
			store.register({
				id: "fact-5",
				claim: "Missing invalidation rule",
				source: { uri: "file://src/index.ts", revision: "rev-1" },
				scope: { repositoryPath: "src/index.ts" },
				confidence: 0.9,
				createdAt: new Date().toISOString(),
			} as unknown as RepositoryFact);
		}).toThrow(/invalidation/i);

		// Missing claim or id
		expect(() => {
			store.register({
				id: "",
				claim: "Empty id",
				source: { uri: "file://src/index.ts", revision: "rev-1" },
				scope: {},
				confidence: 0.9,
				invalidation: { kind: "revision-change" },
				createdAt: new Date().toISOString(),
			} as RepositoryFact);
		}).toThrow(/id/i);

		expect(() => {
			store.register({
				id: "fact-6",
				claim: "",
				source: { uri: "file://src/index.ts", revision: "rev-1" },
				scope: {},
				confidence: 0.9,
				invalidation: { kind: "revision-change" },
				createdAt: new Date().toISOString(),
			} as RepositoryFact);
		}).toThrow(/claim/i);

		// Invalid confidence
		expect(() => {
			store.register({
				id: "fact-7",
				claim: "Invalid confidence",
				source: { uri: "file://src/index.ts", revision: "rev-1" },
				scope: {},
				confidence: 1.5,
				invalidation: { kind: "revision-change" },
				createdAt: new Date().toISOString(),
			} as RepositoryFact);
		}).toThrow(/confidence/i);
	});

	it("invalidates facts when their source revision changes", () => {
		const store = new FactStore();

		store.register({
			id: "fact-rev-1",
			claim: "Exported function foo() returns number",
			source: { uri: "file://src/foo.ts", revision: "commit-aaa" },
			scope: { repositoryPath: "src/foo.ts" },
			confidence: 1.0,
			invalidation: { kind: "revision-change", revision: "commit-aaa" },
			createdAt: new Date().toISOString(),
		});

		store.register({
			id: "fact-rev-2",
			claim: "Exported function bar() returns string",
			source: { uri: "file://src/bar.ts", revision: "commit-bbb" },
			scope: { repositoryPath: "src/bar.ts" },
			confidence: 0.8,
			invalidation: { kind: "revision-change", revision: "commit-bbb" },
			createdAt: new Date().toISOString(),
		});

		expect(store.factsFor()).toHaveLength(2);

		// When queried for revision commit-bbb, fact-rev-1 is not active
		const bbbFacts = store.factsFor(undefined, { revision: "commit-bbb" });
		expect(bbbFacts.map((f) => f.id)).toEqual(["fact-rev-2"]);

		// When onRevisionChange is triggered for commit-aaa -> commit-ccc
		store.onRevisionChange("commit-aaa", "commit-ccc");

		// fact-rev-1 is invalidated and dropped from active facts
		const remainingFacts = store.factsFor();
		expect(remainingFacts.map((f) => f.id)).toEqual(["fact-rev-2"]);
	});

	it("respects TTL expiration", () => {
		const store = new FactStore();
		const now = Date.now();

		const expiredFact: RepositoryFact = {
			id: "fact-expired",
			claim: "Cached test result passing",
			source: { uri: "test://suite/unit", revision: "rev-1" },
			scope: { repositoryPath: "test/unit" },
			confidence: 0.9,
			invalidation: {
				kind: "ttl",
				expiresAt: new Date(now - 10_000).toISOString(),
			},
			createdAt: new Date(now - 20_000).toISOString(),
		};

		const activeFact: RepositoryFact = {
			id: "fact-active",
			claim: "Lint rule enforced",
			source: { uri: "file://biome.json", revision: "rev-1" },
			scope: { repositoryPath: "biome.json" },
			confidence: 1.0,
			invalidation: {
				kind: "ttl",
				expiresAt: new Date(now + 60_000).toISOString(),
			},
			createdAt: new Date(now).toISOString(),
		};

		store.register(expiredFact);
		store.register(activeFact);

		const facts = store.factsFor();
		expect(facts.map((f) => f.id)).toEqual(["fact-active"]);
	});

	it("respects access policy / task scoping", () => {
		const store = new FactStore();

		// Task-scoped fact
		store.register({
			id: "fact-task-scoped",
			claim: "Task local decision: use SQLite journal mode WAL",
			source: { uri: "task://task-123/journal", revision: "rev-1" },
			scope: { taskId: "task-123" },
			confidence: 1.0,
			invalidation: { kind: "explicit-revoke" },
			createdAt: new Date().toISOString(),
		});

		// Restricted access policy fact
		store.register({
			id: "fact-policy-restricted",
			claim: "Internal secret rotation cadence",
			source: { uri: "policy://security", revision: "rev-1" },
			scope: { organization: "eng-org" },
			confidence: 1.0,
			invalidation: { kind: "explicit-revoke" },
			accessPolicy: {
				allowedTasks: ["task-security", "task-admin"],
			},
			createdAt: new Date().toISOString(),
		});

		// Global fact
		store.register({
			id: "fact-global",
			claim: "Repo uses TypeScript 5.9",
			source: { uri: "file://package.json", revision: "rev-1" },
			scope: {},
			confidence: 1.0,
			invalidation: { kind: "explicit-revoke" },
			createdAt: new Date().toISOString(),
		});

		// Query with no task context: only global fact is accessible
		const publicFacts = store.factsFor();
		expect(publicFacts.map((f) => f.id)).toEqual(["fact-global"]);

		// Query for task-123: gets task-scoped fact + global fact
		const task123Facts = store.factsFor(undefined, { taskId: "task-123" });
		expect(task123Facts.map((f) => f.id).sort()).toEqual(["fact-global", "fact-task-scoped"]);

		// Query for task-other: gets global fact only
		const taskOtherFacts = store.factsFor(undefined, { taskId: "task-other" });
		expect(taskOtherFacts.map((f) => f.id)).toEqual(["fact-global"]);

		// Query for task-security: gets policy-restricted fact + global fact
		const taskSecFacts = store.factsFor(undefined, { taskId: "task-security" });
		expect(taskSecFacts.map((f) => f.id).sort()).toEqual(["fact-global", "fact-policy-restricted"]);
	});

	it("rebuilds derived state from canonical artifacts after disposal", () => {
		const store = new FactStore();

		store.register({
			id: "fact-original",
			claim: "Initial architecture fact",
			source: { uri: "file://context/architecture/context-knowledge.md", revision: "rev-10" },
			scope: { repositoryPath: "context/architecture" },
			confidence: 1.0,
			invalidation: { kind: "revision-change", revision: "rev-10" },
			createdAt: new Date().toISOString(),
		});

		expect(store.factsFor()).toHaveLength(1);

		// Dispose/clear drops all derived in-memory facts
		store.dispose();
		expect(store.factsFor()).toEqual([]);

		// Canonical artifacts stored in canonical storage
		const canonicalArtifacts = [
			{
				id: "art-1",
				path: "context/architecture/context-knowledge.md",
				revision: "rev-11",
				content:
					"Every durable claim needs source, scope, confidence, freshness/invalidation rule, and access policy.",
			},
			{
				id: "art-2",
				path: "packages/runtime/package.json",
				revision: "rev-11",
				content: JSON.stringify({
					claim: "Runtime workspace depends on typebox",
					confidence: 0.95,
				}),
			},
		];

		// Re-derive facts from canonical artifacts
		store.rebuildFromCanonical(canonicalArtifacts);

		const rebuiltFacts = store.factsFor();
		expect(rebuiltFacts).toHaveLength(2);

		const textFact = rebuiltFacts.find((f) => f.source.uri === "context/architecture/context-knowledge.md");
		expect(textFact).toBeDefined();
		expect(textFact?.claim).toContain("Every durable claim needs source");
		expect(textFact?.source.revision).toBe("rev-11");
		expect(textFact?.invalidation.kind).toBe("revision-change");

		const jsonFact = rebuiltFacts.find((f) => f.source.uri === "packages/runtime/package.json");
		expect(jsonFact).toBeDefined();
		expect(jsonFact?.claim).toBe("Runtime workspace depends on typebox");
		expect(jsonFact?.confidence).toBe(0.95);
	});

	it("supports explicit revocation of facts", () => {
		const store = new FactStore();

		store.register({
			id: "fact-to-revoke",
			claim: "Experimental feature flag enabled",
			source: { uri: "config://flags", revision: "rev-1" },
			scope: {},
			confidence: 0.5,
			invalidation: { kind: "explicit-revoke" },
			createdAt: new Date().toISOString(),
		});

		expect(store.factsFor()).toHaveLength(1);

		store.revoke("fact-to-revoke");
		expect(store.factsFor()).toEqual([]);
	});
});
