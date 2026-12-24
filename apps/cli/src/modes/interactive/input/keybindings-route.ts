import type { ThinkingLevel } from "@engineering-runtime/runtime";

export const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = ["off", "low", "medium", "high"] as const;

export function getNextThinkingLevel(current: ThinkingLevel): ThinkingLevel {
	const idx = THINKING_LEVEL_ORDER.indexOf(current);
	if (idx === -1 || idx === THINKING_LEVEL_ORDER.length - 1) {
		return THINKING_LEVEL_ORDER[0]!;
	}
	return THINKING_LEVEL_ORDER[idx + 1]!;
}
