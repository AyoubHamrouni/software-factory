import type { ArtifactStore } from "../artifact-store.ts";
import { FactStore } from "../knowledge/fact-store.ts";
import type { RepositoryFact } from "../knowledge/types.ts";
import type { ProjectSnapshot } from "./types.ts";

export interface ProjectSourceItem {
	id: string;
	uri: string;
	digest: string;
	provenance: string;
	accessScope: string;
	collectedAt: string;
	revoked: boolean;
	content?: string;
}

export interface ProjectSourceContext {
	projectId: string;
	aggregateRevision: number;
	sources: ProjectSourceItem[];
	activeSources: ProjectSourceItem[];
	unresolvedAssumptions: string[];
	constraints: string[];
	nonGoals: string[];
}

/**
 * Projects durable project sources into a disposable, derived FactStore view.
 * Revoked sources are excluded.
 * Reconstructing from immutable project events yields an identical FactStore.
 */
export function projectSourcesToFactStore(
	project: ProjectSnapshot,
	options: { artifactStore?: ArtifactStore } = {},
): FactStore {
	const factStore = new FactStore();

	for (const source of Object.values(project.sources)) {
		if (source.revoked) {
			continue;
		}

		let claim = source.uri;
		if (options.artifactStore?.has(source.digest)) {
			claim = options.artifactStore.getText({ sha256: source.digest });
		}

		const fact: RepositoryFact = {
			id: source.id,
			claim,
			source: {
				uri: source.uri,
				revision: source.digest,
			},
			scope: {
				repositoryPath: source.accessScope,
			},
			invalidation: {
				kind: "explicit-revoke",
			},
			confidence: 1.0,
			createdAt: source.collectedAt,
		};

		factStore.register(fact);
	}

	return factStore;
}

/**
 * Compiles active sources, loaded content, and brief assumptions into a structured planning context.
 */
export function buildSourceContext(
	project: ProjectSnapshot,
	options: { artifactStore?: ArtifactStore; includeRevoked?: boolean } = {},
): ProjectSourceContext {
	const sourceItems: ProjectSourceItem[] = [];

	for (const source of Object.values(project.sources)) {
		if (source.revoked && !options.includeRevoked) {
			continue;
		}

		let content: string | undefined;
		if (options.artifactStore?.has(source.digest)) {
			content = options.artifactStore.getText({ sha256: source.digest });
		}

		sourceItems.push({
			...source,
			content,
		});
	}

	return {
		projectId: project.id,
		aggregateRevision: project.aggregateRevision,
		sources: sourceItems,
		activeSources: sourceItems.filter((s) => !s.revoked),
		unresolvedAssumptions: project.brief?.unresolvedAssumptions ? [...project.brief.unresolvedAssumptions] : [],
		constraints: project.brief?.constraints ? [...project.brief.constraints] : [],
		nonGoals: project.brief?.nonGoals ? [...project.brief.nonGoals] : [],
	};
}
