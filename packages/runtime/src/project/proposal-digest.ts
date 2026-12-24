import { createHash } from "node:crypto";
import type { PlanProposalDelta } from "./types.ts";

export function canonicalJsonStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	const entries = keys
		.filter((k) => obj[k] !== undefined)
		.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
	return `{${entries.join(",")}}`;
}

export function computeProposalPayloadDigest(proposal: {
	basedOnRevision: number;
	proposedDelta: PlanProposalDelta;
	rationale: string;
	estimates?: Record<string, unknown>;
}): string {
	const data = {
		basedOnRevision: proposal.basedOnRevision,
		proposedDelta: proposal.proposedDelta,
		rationale: proposal.rationale,
		...(proposal.estimates !== undefined ? { estimates: proposal.estimates } : {}),
	};
	return createHash("sha256").update(canonicalJsonStringify(data)).digest("hex");
}

/**
 * Collects source IDs cited by a proposal delta (top-level sourceReferences
 * plus per-criterion specification.sourceId entries).
 */
export function collectCitedSourceIds(delta: PlanProposalDelta): string[] {
	const cited = new Set<string>();
	const structured = delta as unknown as {
		sourceReferences?: unknown;
		milestones?: Array<{ criteria?: Array<{ specification?: unknown }> }>;
	};
	if (Array.isArray(structured.sourceReferences)) {
		for (const id of structured.sourceReferences) {
			if (typeof id === "string" && id.trim()) cited.add(id.trim());
		}
	}
	for (const m of structured.milestones ?? []) {
		for (const c of m.criteria ?? []) {
			const spec = c.specification as Record<string, unknown> | undefined;
			if (spec && typeof spec === "object" && "sourceId" in spec) {
				const sId = String(spec.sourceId);
				if (sId.trim()) cited.add(sId.trim());
			}
		}
	}
	return [...cited];
}
