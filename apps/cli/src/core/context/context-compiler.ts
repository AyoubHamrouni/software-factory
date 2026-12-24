import type { Model } from "@engineering-runtime/providers/compat";
import type { RuntimeMessage } from "@engineering-runtime/runtime";
import {
	type CompiledContextPlan,
	type ContextCompilation,
	type ContextCompiler,
	createRuntimeContextCompiler,
	type EngineeringTaskSnapshot,
} from "@engineering-runtime/runtime";

export type TurnContextCompiler = ContextCompiler;
export type TurnContextCompilation = ContextCompilation;
export type ContextCompilationObserver = (compilation: TurnContextCompilation) => void;

export interface LegacyContextCompilerOptions {
	emitContext?: (messages: RuntimeMessage[]) => Promise<RuntimeMessage[]>;
}

/** Provider-message projection and legacy extension hook are isolated at the CLI edge. */
export function createLegacyContextCompiler(_options: LegacyContextCompilerOptions): TurnContextCompiler {
	return createRuntimeContextCompiler();
}

export async function projectContextPlan(
	plan: CompiledContextPlan,
	model: Model<any>,
	emitContext?: (messages: RuntimeMessage[]) => Promise<RuntimeMessage[]>,
): Promise<RuntimeMessage[]> {
	const messages = plan.items.flatMap((item, index): RuntimeMessage[] => {
		const content = item.content.map((part) =>
			part.type === "text"
				? { type: "text" as const, text: part.text }
				: {
						type: "text" as const,
						text: `[Artifact ${part.artifactId}: ${part.mediaType}${part.label ? ` (${part.label})` : ""}]`,
					},
		);
		if (item.role === "user" || item.role === "extension" || item.role === "system")
			return [{ role: "user", content, timestamp: index }];
		if (item.role === "tool") {
			return [
				{
					role: "toolResult",
					toolCallId: item.toolResult?.toolCallId ?? item.id,
					toolName: item.toolResult?.toolName ?? "unknown",
					content,
					isError: item.toolResult?.isError ?? false,
					timestamp: index,
				},
			];
		}
		return [
			{
				role: "assistant",
				content: item.toolCall
					? [
							...content,
							{
								type: "toolCall" as const,
								id: item.toolCall.id,
								name: item.toolCall.name,
								arguments: item.toolCall.arguments ?? {},
							},
						]
					: content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: index,
			},
		];
	});
	return emitContext ? emitContext(messages) : messages;
}

function emptyUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function createEphemeralTaskSnapshot(cwd: string, sessionId: string): EngineeringTaskSnapshot {
	const now = new Date().toISOString();
	return {
		schemaVersion: 2,
		id: `ephemeral:${sessionId}`,
		objective: undefined,
		status: "active",
		workspace: { cwd },
		version: 0,
		createdAt: now,
		updatedAt: now,
		sessions: [{ kind: "compatibility-transcript", workspaceCwd: cwd, sessionId }],
		inputs: [],
		runs: {},
		artifacts: {},
		executions: {},
		verifications: {},
		context: [],
		observations: [],
		compactions: {},
		runDecisions: {},
		extensionObservations: {},
		opaqueContinuations: {},
	};
}
