import type { TurnStreamFn } from "./types.ts";

let defaultTurnStreamFn: TurnStreamFn | undefined;

/**
 * Configure the fallback used by TurnEngine and low-level loops when callers omit streamFn.
 *
 * Hosts that provide a default model runtime can install its stream function here
 * without making the turn engine depend on a provider catalog.
 */
export function setDefaultTurnStreamFn(streamFn: TurnStreamFn | undefined): void {
	defaultTurnStreamFn = streamFn;
}

export function getDefaultTurnStreamFn(): TurnStreamFn {
	if (!defaultTurnStreamFn) {
		throw new Error(
			"No default stream function configured. Pass streamFn explicitly or call setDefaultTurnStreamFn().",
		);
	}
	return defaultTurnStreamFn;
}
