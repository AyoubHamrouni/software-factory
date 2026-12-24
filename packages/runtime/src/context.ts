import type { ContextPurpose, RepositoryFact } from "./knowledge/types.ts";
import type {
	EngineeringTaskSnapshot,
	OpaqueProviderContinuation,
	TaskContentPart,
	TaskObservation,
} from "./task-store.ts";

export type { ContextPurpose };
export interface ContextBudget {
	maxTokens: number;
	reservedOutputTokens?: number;
}
export interface ProviderCapabilityProfile {
	provider: string;
	model: string;
	capabilities?: readonly string[];
	revision?: string;
}
/** A provider-neutral item selected for one inference. */
export interface CompiledContextItem {
	id: string;
	role: "user" | "assistant" | "tool" | "extension" | "system";
	content: TaskContentPart[];
	sourceObservationId?: string;
	sourceFactId?: string;
	toolCall?: TaskObservation["toolCall"];
	toolResult?: TaskObservation["toolResult"];
}
export interface ContextProvenance {
	selectedObservationIds: string[];
	omittedObservationIds: string[];
	selectedFactIds?: string[];
	omittedFactIds?: string[];
	artifactIds: string[];
	compactionIds: string[];
	capabilityAssumptions: string[];
	opaqueContinuation: { status: "used" | "rejected" | "unavailable"; id?: string; reason?: string };
}
/** Output of the runtime-owned compiler. Provider adapters translate this plan at the edge. */
export interface CompiledContextPlan {
	compiler: "runtime-context-v1";
	taskId: string;
	purpose: ContextPurpose;
	budget: ContextBudget;
	items: CompiledContextItem[];
	provenance: ContextProvenance;
	opaqueContinuation?: OpaqueProviderContinuation;
}
export interface ContextCompilationRequest {
	task: EngineeringTaskSnapshot;
	purpose: ContextPurpose;
	budget: ContextBudget;
	provider: ProviderCapabilityProfile;
	repositoryFacts?: RepositoryFact[];
	revision?: string;
	signal?: AbortSignal;
}
export interface ContextCompilation {
	compiler: string;
	plan: CompiledContextPlan;
	selectedObservationIds: string[];
	rejectedObservationIds: string[];
	inputCount: number;
	outputCount: number;
}
export interface ContextCompiler {
	compile(request: ContextCompilationRequest): Promise<ContextCompilation>;
}

function selectOpaqueContinuation(task: EngineeringTaskSnapshot, provider: ProviderCapabilityProfile) {
	const candidates = Object.values(task.opaqueContinuations);
	if (candidates.length === 0) return { provenance: { status: "unavailable" as const, reason: "none recorded" } };
	const continuation = candidates.find(
		(value) =>
			value.provider === provider.provider &&
			value.model === provider.model &&
			(value.capabilities.length === 0 ||
				value.capabilities.every((capability) => provider.capabilities?.includes(capability))),
	);
	return continuation
		? { continuation, provenance: { status: "used" as const, id: continuation.id } }
		: { provenance: { status: "rejected" as const, reason: "provider, model, or capability mismatch" } };
}

function estimateItemTokens(item: CompiledContextItem): number {
	let chars = 0;
	for (const part of item.content) {
		if (part.type === "text") chars += part.text.length;
		else if (part.type === "artifact") chars += 30;
	}
	if (item.toolCall) {
		chars += item.toolCall.name.length;
		if (item.toolCall.arguments) {
			try {
				chars += JSON.stringify(item.toolCall.arguments).length;
			} catch {
				chars += 20;
			}
		}
	}
	if (item.toolResult) {
		chars += item.toolResult.toolName.length + 10;
		if (item.toolResult.details) {
			try {
				chars += JSON.stringify(item.toolResult.details).length;
			} catch {
				chars += 20;
			}
		}
	}
	return Math.max(1, Math.ceil(chars / 4));
}

/** Conservative deterministic compiler: task observations and artifact references, never a transcript. */
export function createRuntimeContextCompiler(): ContextCompiler {
	return {
		async compile(request) {
			const allObservations = request.task.observations ?? [];
			const compactions = Object.values(request.task.compactions ?? {});
			const compactedObsIdSet = new Set<string>();
			const compactionItems: CompiledContextItem[] = [];
			const activeCompactionIds: string[] = [];

			for (const compaction of compactions) {
				activeCompactionIds.push(compaction.id);
				let compactedIds: string[] = [];
				if (
					compaction.firstKeptObservationId &&
					compaction.inputObservationIds.includes(compaction.firstKeptObservationId)
				) {
					const idx = compaction.inputObservationIds.indexOf(compaction.firstKeptObservationId);
					compactedIds = compaction.inputObservationIds.slice(0, idx);
				} else {
					compactedIds = [...compaction.inputObservationIds];
				}
				for (const id of compactedIds) {
					compactedObsIdSet.add(id);
				}
				compactionItems.push({
					id: compaction.id,
					role: "system",
					content: [{ type: "text", text: compaction.summary }],
					sourceObservationId: compaction.id,
				});
			}

			// Filter out compacted observations and internal extension observations
			const validObservations = allObservations.filter(
				(observation) =>
					(observation.kind !== "extension-observation" || observation.role === "extension") &&
					!compactedObsIdSet.has(observation.id),
			);

			// Older dual-write events may carry a text projection and its richer observation
			// with the same source id; the semantic observation wins deterministically.
			const dedupedObservations = [
				...new Map(validObservations.map((observation) => [observation.id, observation])).values(),
			];

			const observationItems = dedupedObservations.map(
				(observation): CompiledContextItem => ({
					id: observation.id,
					role: observation.role,
					content: observation.content,
					sourceObservationId: observation.id,
					...(observation.toolCall ? { toolCall: observation.toolCall } : {}),
					...(observation.toolResult ? { toolResult: observation.toolResult } : {}),
				}),
			);

			// Determine revision context from request, task, provider, or observation sources
			const targetRevision =
				request.revision ??
				(request.task as any).revision ??
				request.provider.revision ??
				(request.task.observations ?? [])
					.map((o) => (o.source as any)?.revision)
					.find((r): r is string => typeof r === "string");

			const now = Date.now();
			const candidateFactItems: { item: CompiledContextItem; factId: string }[] = [];
			const omittedFactIds: string[] = [];
			const selectedFactIds: string[] = [];

			for (const fact of request.repositoryFacts ?? []) {
				// Exclude expired facts via expiresAt
				if (fact.invalidation?.expiresAt) {
					const expiresAtMs = Date.parse(fact.invalidation.expiresAt);
					if (!Number.isNaN(expiresAtMs) && expiresAtMs <= now) {
						omittedFactIds.push(fact.id);
						continue;
					}
				}

				// Exclude invalid facts if invalidation.kind === "revision-change" and fact.source.revision does not match task/provider revision
				if (fact.invalidation?.kind === "revision-change") {
					const boundRevision = fact.source?.revision ?? fact.invalidation.revision;
					if (targetRevision && boundRevision !== targetRevision) {
						omittedFactIds.push(fact.id);
						continue;
					}
				}

				const factItem: CompiledContextItem = {
					id: fact.id.startsWith("fact-") ? fact.id : `fact-${fact.id}`,
					role: "system",
					content: [
						{
							type: "text",
							text: `[Repository Fact: ${fact.claim}] (source: ${fact.source.uri}@${fact.source.revision})`,
						},
					],
					sourceFactId: fact.id,
				};
				candidateFactItems.push({ item: factItem, factId: fact.id });
			}

			let candidateItems = [...compactionItems, ...observationItems];

			// Apply budget pressure: if items exceed effective budget, drop from oldest
			// while preserving tool call / tool result pairing.
			const maxTokens = request.budget.maxTokens;
			const reserved = request.budget.reservedOutputTokens ?? 0;
			const effectiveBudget = maxTokens > 0 ? Math.max(1, maxTokens - reserved) : Infinity;

			let totalTokens = candidateItems.reduce((sum, item) => sum + estimateItemTokens(item), 0);

			if (totalTokens > effectiveBudget && candidateItems.length > 1) {
				const toolCallToResult = new Map<string, string>();
				const toolResultToCall = new Map<string, string>();
				for (const item of candidateItems) {
					if (item.toolCall) {
						const result = candidateItems.find((other) => other.toolResult?.toolCallId === item.toolCall?.id);
						if (result) {
							toolCallToResult.set(item.id, result.id);
							toolResultToCall.set(result.id, item.id);
						}
					}
				}

				const droppedIds = new Set<string>();
				// Drop oldest items first (compaction items at index 0 are preserved if possible)
				const droppableOrder = [
					...candidateItems.filter((item) => !compactionItems.some((c) => c.id === item.id)),
					...compactionItems,
				];

				for (const item of droppableOrder) {
					if (totalTokens <= effectiveBudget) break;
					if (droppedIds.has(item.id)) continue;

					// If part of a pair, drop both
					const pairedId = toolCallToResult.get(item.id) ?? toolResultToCall.get(item.id);
					const pairedItem = pairedId ? candidateItems.find((c) => c.id === pairedId) : undefined;

					droppedIds.add(item.id);
					totalTokens -= estimateItemTokens(item);

					if (pairedItem && !droppedIds.has(pairedItem.id)) {
						droppedIds.add(pairedItem.id);
						totalTokens -= estimateItemTokens(pairedItem);
					}
				}

				candidateItems = candidateItems.filter((item) => !droppedIds.has(item.id));
			}

			// Apply budgeting to fact items so they fit within effectiveBudget without displacing existing compactions/observations
			let availableForFacts = effectiveBudget - totalTokens;
			const selectedFactItems: CompiledContextItem[] = [];

			for (const { item, factId } of candidateFactItems) {
				const itemTokens = estimateItemTokens(item);
				if (itemTokens <= availableForFacts) {
					selectedFactItems.push(item);
					selectedFactIds.push(factId);
					availableForFacts -= itemTokens;
					totalTokens += itemTokens;
				} else {
					omittedFactIds.push(factId);
				}
			}

			// Combine items: compactions, then repository facts, then kept observations
			const keptCompactions = candidateItems.filter((item) => compactionItems.some((c) => c.id === item.id));
			const keptObservations = candidateItems.filter((item) => !compactionItems.some((c) => c.id === item.id));
			candidateItems = [...keptCompactions, ...selectedFactItems, ...keptObservations];

			const opaque = selectOpaqueContinuation(request.task, request.provider);
			const selectedObservationIds = candidateItems
				.map((item) => item.sourceObservationId)
				.filter((id): id is string => typeof id === "string" && !id.startsWith("compaction:"));

			const omittedObservationIds = allObservations
				.filter((observation) => !selectedObservationIds.includes(observation.id))
				.map((observation) => observation.id);

			const plan: CompiledContextPlan = {
				compiler: "runtime-context-v1",
				taskId: request.task.id,
				purpose: request.purpose,
				budget: request.budget,
				items: candidateItems,
				provenance: {
					selectedObservationIds,
					omittedObservationIds,
					selectedFactIds,
					omittedFactIds,
					artifactIds: candidateItems.flatMap((item) =>
						item.content.flatMap((part) => (part.type === "artifact" ? [part.artifactId] : [])),
					),
					compactionIds: activeCompactionIds,
					capabilityAssumptions: [...(request.provider.capabilities ?? [])],
					opaqueContinuation: opaque.provenance,
				},
				...(opaque.continuation ? { opaqueContinuation: opaque.continuation } : {}),
			};

			return {
				compiler: plan.compiler,
				plan,
				selectedObservationIds: plan.provenance.selectedObservationIds,
				rejectedObservationIds: plan.provenance.omittedObservationIds,
				inputCount: allObservations.length,
				outputCount: candidateItems.length,
			};
		},
	};
}
