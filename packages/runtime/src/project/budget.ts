/**
 * Plan 09 (slice 09.2) project budget ledger types and pure balance logic.
 *
 * Money is recorded in integer currency units with a pricing-version
 * reference. Token counts and elapsed time are tracked separately and never
 * converted implicitly. Unknown pricing or usage is unknown (null), never
 * zero: a reservation without a defensible upper bound is refused, and usage
 * without a known cost is excluded from spend totals while still counted.
 *
 * Durable state lives in the shared runtime SQLite database in the same
 * transaction boundary as project events (see ProjectStore); this module owns
 * the shapes, the refusal semantics, and the pure availability math. Later
 * slices (runner, integration, lifecycle) consume the view types.
 */

export type BudgetReservationStatus = "reserved" | "settled" | "released";
export type BudgetUsageOutcome = "completed" | "failed" | "aborted";

export interface BudgetAllocation {
	projectId: string;
	/** Integer minor currency units (e.g. cents). Never fractional. */
	amountMinor: number;
	currency: string;
	/** Pricing table version the allocation was computed against. */
	pricingVersion: string;
	updatedAt: string;
}

export interface BudgetReservation {
	reservationId: string;
	projectId: string;
	/** Defensible upper bound in integer minor units. Always known: unknown cost is refused. */
	upperBoundMinor: number;
	status: BudgetReservationStatus;
	operationDigest?: string;
	createdAt: string;
	updatedAt: string;
}

export interface BudgetUsageRecord {
	usageId: string;
	projectId: string;
	reservationId: string;
	/** Integer minor units, or null when the cost is unknown (unknown, not zero). */
	amountMinor: number | null;
	tokensInput?: number;
	tokensOutput?: number;
	elapsedMs?: number;
	outcome: BudgetUsageOutcome;
	recordedAt: string;
}

/**
 * Input for recording usage incrementally under a reservation. Usage IDs are
 * stable: the same ID with the same payload returns the existing record,
 * while a conflicting payload is rejected.
 */
export interface RecordUsageInput {
	usageId: string;
	reservationId: string;
	/** Integer minor units, or null when the cost is unknown (unknown, not zero). */
	amountMinor?: number | null;
	tokensInput?: number;
	tokensOutput?: number;
	elapsedMs?: number;
	outcome: BudgetUsageOutcome;
}

export interface BudgetSettlement {
	reservationId: string;
	projectId: string;
	/** Sum of known usage amounts. Unknown usage is excluded, never zero-filled. */
	spentMinor: number;
	unknownCount: number;
	/** Upper bound released back to the available allocation. */
	releasedMinor: number;
	settledAt: string;
}

export interface BudgetDisclosure {
	availableMinor: number;
	requestedUpperBoundMinor: number | null;
	inFlightMinor: number;
	settledSpentMinor: number;
	unknownUsageCount: number;
	pricingVersion: string | null;
	limitNote: string;
}

export interface ProjectBudgetView {
	projectId: string;
	allocationMinor: number | null;
	currency: string | null;
	pricingVersion: string | null;
	activeReservedMinor: number;
	inFlightCount: number;
	settledSpentMinor: number;
	unknownUsageCount: number;
	/** Null when no allocation exists (unknown availability, never zero). */
	availableMinor: number | null;
}

export type BudgetRefusalCode = "no-allocation" | "unknown-upper-bound" | "exceeds-available";

/**
 * Thrown when spend is refused. Carries a bounded-estimate disclosure instead
 * of an overspend guarantee: what remains, what is already in flight, and the
 * limits of the estimate.
 */
export class InsufficientBudgetError extends Error {
	readonly code: BudgetRefusalCode;
	readonly disclosure: BudgetDisclosure;

	constructor(code: BudgetRefusalCode, disclosure: BudgetDisclosure) {
		super(
			`Budget refused (${code}): requested upper bound ` +
				`${disclosure.requestedUpperBoundMinor === null ? "unknown" : disclosure.requestedUpperBoundMinor} ` +
				`exceeds available ${disclosure.availableMinor} ` +
				`(in-flight ${disclosure.inFlightMinor}, settled ${disclosure.settledSpentMinor}). ` +
				disclosure.limitNote,
		);
		this.name = "InsufficientBudgetError";
		this.code = code;
		this.disclosure = disclosure;
	}
}

export function isIntegerMinorUnits(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Pure availability computation. Unknown usage never contributes to spend.
 */
export function computeAvailability(input: {
	allocationMinor: number | null;
	activeReservedMinor: number;
	settledSpentMinor: number;
}): number | null {
	if (input.allocationMinor === null) return null;
	return input.allocationMinor - input.activeReservedMinor - input.settledSpentMinor;
}

export function formatLimitNote(input: {
	inFlightMinor: number;
	unknownUsageCount: number;
	pricingVersion: string | null;
}): string {
	const parts = [
		`A request already in flight accounts for ${input.inFlightMinor} minor units against the remaining allocation.`,
	];
	if (input.unknownUsageCount > 0) {
		parts.push(
			`${input.unknownUsageCount} usage record(s) have unknown cost and are excluded from spend totals; ` +
				`actual spend may be higher than reported.`,
		);
	}
	parts.push(
		input.pricingVersion === null
			? "No pricing version is on record; no defensible upper bound can be estimated."
			: `Estimates are bounded by pricing version '${input.pricingVersion}' and cover only recorded usage; ` +
					`this disclosure states estimate limits and offers no guarantee against overspend beyond them.`,
	);
	return parts.join(" ");
}
