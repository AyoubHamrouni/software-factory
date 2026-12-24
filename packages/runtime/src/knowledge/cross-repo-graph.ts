import { type AccessClassification, isAccessPermitted, type RepositoryFact } from "./types.ts";

export interface RepoNode {
	repositoryId: string;
	organization?: string;
	accessClassification?: AccessClassification;
	packagesProvided: Set<string>;
	symbolsProvided: Set<string>;
	dependenciesRequired: Map<string, { sourceFile?: string }>;
}

export interface ImpactedNode {
	repositoryId: string;
	organization?: string;
	target: string;
	depth: number;
	reason: string;
}

export interface UnknownDependency {
	status: "unknown";
	name: string;
	referencingRepositoryId: string;
}

export interface CrossRepoImpactResult {
	target: string;
	sourceRepositoryId: string;
	impactedRepositories: ImpactedNode[];
	unknownDependencies: UnknownDependency[];
	accessible: boolean;
	totalNodesTraversed: number;
}

export interface ImpactQueryOptions {
	callerClassification?: AccessClassification;
	callerOrg?: string;
	callerAllowedRepos?: string[];
	maxDepth?: number;
}

/**
 * Cross-repository dependency and symbol graph.
 * Built entirely from sourced facts as a recomputable projection.
 * Enforces organization and repository access boundaries on traversal.
 */
export class CrossRepositoryGraph {
	private readonly repos = new Map<string, RepoNode>();

	/**
	 * Register a repository and project its facts into graph nodes and edges.
	 */
	addRepositoryFacts(
		repositoryId: string,
		facts: RepositoryFact[],
		metadata?: {
			organization?: string;
			accessClassification?: AccessClassification;
			packagesProvided?: string[];
		},
	): void {
		let node = this.repos.get(repositoryId);
		if (!node) {
			node = {
				repositoryId,
				organization: metadata?.organization,
				accessClassification: metadata?.accessClassification ?? "public",
				packagesProvided: new Set(metadata?.packagesProvided ?? []),
				symbolsProvided: new Set(),
				dependenciesRequired: new Map(),
			};
			this.repos.set(repositoryId, node);
		} else {
			if (metadata?.organization) node.organization = metadata.organization;
			if (metadata?.accessClassification) node.accessClassification = metadata.accessClassification;
			if (metadata?.packagesProvided) {
				for (const pkg of metadata.packagesProvided) {
					node.packagesProvided.add(pkg);
				}
			}
		}

		// Self-package detection: repositoryId itself can be a package name (e.g. @org/repo or repo)
		node.packagesProvided.add(repositoryId);

		for (const fact of facts) {
			if (fact.category === "dependency") {
				const depName = this.extractDependencyName(fact.claim);
				if (depName) {
					node.dependenciesRequired.set(depName, { sourceFile: fact.source.uri });
				}
			} else if (fact.category === "symbol") {
				const symName = this.extractSymbolName(fact.claim, fact.id);
				if (symName) {
					node.symbolsProvided.add(symName);
				}
			}
		}
	}

	/**
	 * Associate a provided package name with a repository.
	 */
	registerPackage(repositoryId: string, packageName: string): void {
		const node = this.repos.get(repositoryId);
		if (node) {
			node.packagesProvided.add(packageName);
		}
	}

	/**
	 * Query downstream impact of changes to a package or symbol.
	 */
	queryImpact(
		sourceRepoId: string,
		targetPackageOrSymbol: string,
		options?: ImpactQueryOptions,
	): CrossRepoImpactResult {
		const sourceNode = this.repos.get(sourceRepoId);
		const callerClassification = options?.callerClassification ?? "public";
		const maxDepth = options?.maxDepth ?? 5;

		if (!sourceNode) {
			return {
				target: targetPackageOrSymbol,
				sourceRepositoryId: sourceRepoId,
				impactedRepositories: [],
				unknownDependencies: [],
				accessible: false,
				totalNodesTraversed: 0,
			};
		}

		// Enforce caller classification on source repository
		if (!isAccessPermitted(callerClassification, sourceNode.accessClassification ?? "public")) {
			return {
				target: targetPackageOrSymbol,
				sourceRepositoryId: sourceRepoId,
				impactedRepositories: [],
				unknownDependencies: [],
				accessible: false,
				totalNodesTraversed: 0,
			};
		}

		// Enforce org/allowed repos on source
		if (!this.isRepoAuthorized(sourceNode, options)) {
			return {
				target: targetPackageOrSymbol,
				sourceRepositoryId: sourceRepoId,
				impactedRepositories: [],
				unknownDependencies: [],
				accessible: false,
				totalNodesTraversed: 0,
			};
		}

		const impacted: ImpactedNode[] = [];
		const visitedRepos = new Set<string>([sourceRepoId]);
		const queue: Array<{ repoId: string; targetNames: Set<string>; depth: number }> = [];

		// Targets include the symbol/package itself and all packages provided by sourceRepo
		const initialTargets = new Set<string>([targetPackageOrSymbol]);
		if (sourceNode.packagesProvided.has(targetPackageOrSymbol)) {
			initialTargets.add(targetPackageOrSymbol);
		}

		queue.push({
			repoId: sourceRepoId,
			targetNames: initialTargets,
			depth: 1,
		});

		let nodesTraversed = 1;

		while (queue.length > 0) {
			const current = queue.shift()!;
			if (current.depth > maxDepth) continue;

			for (const [otherId, otherNode] of this.repos.entries()) {
				if (visitedRepos.has(otherId)) continue;

				// Access checks on traversal
				if (!isAccessPermitted(callerClassification, otherNode.accessClassification ?? "public")) {
					continue;
				}
				if (!this.isRepoAuthorized(otherNode, options)) {
					continue;
				}

				nodesTraversed++;

				// Check if otherNode depends on any of current.targetNames
				let matchedTarget: string | undefined;
				for (const target of current.targetNames) {
					if (otherNode.dependenciesRequired.has(target)) {
						matchedTarget = target;
						break;
					}
				}

				if (matchedTarget) {
					visitedRepos.add(otherId);
					impacted.push({
						repositoryId: otherId,
						organization: otherNode.organization,
						target: matchedTarget,
						depth: current.depth,
						reason: `${otherId} directly depends on ${matchedTarget}`,
					});

					// Enqueue downstream repositories depending on otherNode
					const downstreamTargets = new Set<string>([otherId, ...otherNode.packagesProvided]);
					queue.push({
						repoId: otherId,
						targetNames: downstreamTargets,
						depth: current.depth + 1,
					});
				}
			}
		}

		// Detect unknown dependencies for traversed repositories
		const unknownDependencies: UnknownDependency[] = [];
		const allKnownPackages = new Set<string>();
		for (const node of this.repos.values()) {
			allKnownPackages.add(node.repositoryId);
			for (const pkg of node.packagesProvided) {
				allKnownPackages.add(pkg);
			}
		}

		for (const visitedId of visitedRepos) {
			const visitedNode = this.repos.get(visitedId);
			if (!visitedNode) continue;

			for (const reqDep of visitedNode.dependenciesRequired.keys()) {
				if (!allKnownPackages.has(reqDep)) {
					unknownDependencies.push({
						status: "unknown",
						name: reqDep,
						referencingRepositoryId: visitedId,
					});
				}
			}
		}

		return {
			target: targetPackageOrSymbol,
			sourceRepositoryId: sourceRepoId,
			impactedRepositories: impacted,
			unknownDependencies,
			accessible: true,
			totalNodesTraversed: nodesTraversed,
		};
	}

	private isRepoAuthorized(node: RepoNode, options?: ImpactQueryOptions): boolean {
		if (options?.callerAllowedRepos && !options.callerAllowedRepos.includes(node.repositoryId)) {
			return false;
		}
		if (options?.callerOrg && node.organization && node.organization !== options.callerOrg) {
			return false;
		}
		return true;
	}

	private extractDependencyName(claim: string): string | undefined {
		const match =
			/Dependency\s+([^\s]+)/i.exec(claim) ||
			/Depends on\s+([^\s]+)/i.exec(claim) ||
			/require\(['"]([^'"]+)['"]\)/.exec(claim) ||
			/from\s+['"]([^'"]+)['"]/.exec(claim);
		return match ? match[1] : undefined;
	}

	private extractSymbolName(claim: string, factId: string): string | undefined {
		const parts = claim.split(/\s+/);
		if (parts.length >= 2 && ["function", "class", "interface", "type", "const"].includes(parts[0]!)) {
			const name = parts[1]!.split(/[(:<]/)[0];
			return name;
		}
		const idParts = factId.split("-");
		return idParts[idParts.length - 1];
	}
}
