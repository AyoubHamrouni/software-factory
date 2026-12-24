import { createHash, randomUUID } from "node:crypto";
import { redactSecretsText } from "../../project/delivery.ts";

export class SecurityTraceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityTraceError";
	}
}

export interface ObservedTraceEvent {
	seq: number;
	timestamp: string;
	surface: "gateway" | "filesystem" | "process" | "network" | string;
	capability: string;
	resource: string; // normalized, redacted descriptor
	decision: "allow" | "deny";
	taskId?: string;
	runId?: string;
	attemptId?: string;
	error?: string;
}

export interface SecurityTraceRecord {
	schemaVersion: 1;
	traceId: string;
	collectorIdentity: string;
	collectorBuild: string;
	candidateDigest: string; // bound to candidate snapshot
	taskId: string;
	runId: string;
	attemptId?: string;
	grantDigest?: string;
	closeoutState?: "complete" | "partial" | "interrupted" | "failed";
	observedSurfaces: string[];
	unsupportedSurfaces: string[];
	events: ObservedTraceEvent[];
	startedAt: string;
	completedAt: string;
}

/**
 * Validates and normalizes an ingested or runtime-collected security trace.
 * Ensures strict schemaVersion, sequence monotonicity, and non-empty metadata.
 */
export function validateSecurityTrace(raw: unknown): SecurityTraceRecord {
	if (!raw || typeof raw !== "object") {
		throw new SecurityTraceError("Security trace must be a non-null object");
	}

	const t = raw as Record<string, unknown>;

	if (t.schemaVersion !== 1) {
		throw new SecurityTraceError(`Unsupported trace schemaVersion: expected 1, received ${t.schemaVersion}`);
	}

	if (typeof t.traceId !== "string" || !t.traceId.trim()) {
		throw new SecurityTraceError("Security trace requires a non-empty traceId");
	}

	if (typeof t.collectorIdentity !== "string" || !t.collectorIdentity.trim()) {
		throw new SecurityTraceError("Security trace requires a non-empty collectorIdentity");
	}

	if (typeof t.collectorBuild !== "string") {
		throw new SecurityTraceError("Security trace requires collectorBuild string");
	}

	if (typeof t.candidateDigest !== "string" || !t.candidateDigest.trim()) {
		throw new SecurityTraceError("Security trace requires a non-empty candidateDigest");
	}

	if (typeof t.taskId !== "string" || !t.taskId.trim()) {
		throw new SecurityTraceError("Security trace requires a non-empty taskId");
	}

	if (typeof t.runId !== "string" || !t.runId.trim()) {
		throw new SecurityTraceError("Security trace requires a non-empty runId");
	}

	if (!Array.isArray(t.observedSurfaces)) {
		throw new SecurityTraceError("Security trace requires an array of observedSurfaces");
	}

	if (!Array.isArray(t.unsupportedSurfaces)) {
		throw new SecurityTraceError("Security trace requires an array of unsupportedSurfaces");
	}

	if (!Array.isArray(t.events)) {
		throw new SecurityTraceError("Security trace requires an array of events");
	}

	const events: ObservedTraceEvent[] = [];
	let lastSeq = 0;

	for (let i = 0; i < t.events.length; i++) {
		const ev = t.events[i] as Record<string, unknown>;
		if (typeof ev.seq !== "number" || !Number.isInteger(ev.seq)) {
			throw new SecurityTraceError(`Event at index ${i} has invalid sequence number`);
		}

		// Enforce monotonic non-decreasing sequence numbers
		if (ev.seq <= lastSeq) {
			throw new SecurityTraceError(
				`Non-monotonic sequence number at index ${i}: expected > ${lastSeq}, received ${ev.seq}`,
			);
		}
		lastSeq = ev.seq;

		if (typeof ev.timestamp !== "string" || !ev.timestamp) {
			throw new SecurityTraceError(`Event at index ${i} missing timestamp`);
		}

		if (typeof ev.capability !== "string" || !ev.capability) {
			throw new SecurityTraceError(`Event at index ${i} missing capability`);
		}

		if (typeof ev.resource !== "string") {
			throw new SecurityTraceError(`Event at index ${i} missing resource descriptor`);
		}

		if (ev.decision !== "allow" && ev.decision !== "deny") {
			throw new SecurityTraceError(`Event at index ${i} has invalid decision '${ev.decision}'`);
		}

		if (
			Array.isArray(t.unsupportedSurfaces) &&
			typeof ev.surface === "string" &&
			t.unsupportedSurfaces.includes(ev.surface)
		) {
			throw new SecurityTraceError(`Event at index ${i} claims unobserved or unsupported surface '${ev.surface}'`);
		}

		events.push({
			seq: ev.seq,
			timestamp: ev.timestamp,
			surface: typeof ev.surface === "string" ? ev.surface : "gateway",
			capability: ev.capability,
			resource: redactSecretsText(ev.resource),
			decision: ev.decision,
			taskId: typeof ev.taskId === "string" ? ev.taskId : undefined,
			runId: typeof ev.runId === "string" ? ev.runId : undefined,
			attemptId: typeof ev.attemptId === "string" ? ev.attemptId : undefined,
			error: typeof ev.error === "string" ? redactSecretsText(ev.error) : undefined,
		});
	}

	return {
		schemaVersion: 1,
		traceId: t.traceId.trim(),
		collectorIdentity: t.collectorIdentity.trim(),
		collectorBuild: t.collectorBuild.trim(),
		candidateDigest: t.candidateDigest.trim(),
		taskId: t.taskId.trim(),
		runId: t.runId.trim(),
		attemptId: typeof t.attemptId === "string" ? t.attemptId.trim() : undefined,
		grantDigest: typeof t.grantDigest === "string" ? t.grantDigest.trim() : undefined,
		closeoutState:
			typeof t.closeoutState === "string" &&
			["complete", "partial", "interrupted", "failed"].includes(t.closeoutState)
				? (t.closeoutState as "complete" | "partial" | "interrupted" | "failed")
				: undefined,
		observedSurfaces: t.observedSurfaces.map(String),
		unsupportedSurfaces: t.unsupportedSurfaces.map(String),
		events,
		startedAt: typeof t.startedAt === "string" ? t.startedAt : new Date().toISOString(),
		completedAt: typeof t.completedAt === "string" ? t.completedAt : new Date().toISOString(),
	};
}

export interface TraceCollector {
	readonly isSealed?: boolean;
	record(event: {
		surface?: string;
		capability: string;
		resource: string;
		decision: "allow" | "deny";
		error?: string;
		attemptId?: string;
	}): void;
	seal(closeoutState?: "complete" | "partial" | "interrupted" | "failed"): SecurityTraceRecord;
}

/**
 * Creates an in-memory trace collector for recording runtime observations.
 */
export function createTraceCollector(options: {
	taskId: string;
	runId: string;
	candidateDigest: string;
	grantDigest?: string;
	collectorIdentity?: string;
	collectorBuild?: string;
	observedSurfaces?: string[];
	unsupportedSurfaces?: string[];
}): TraceCollector {
	const traceId = `trc-${randomUUID()}`;
	const startedAt = new Date().toISOString();
	let seqCounter = 0;
	let isSealed = false;
	const events: ObservedTraceEvent[] = [];

	return {
		get isSealed(): boolean {
			return isSealed;
		},
		record(event: {
			surface?: string;
			capability: string;
			resource: string;
			decision: "allow" | "deny";
			error?: string;
			attemptId?: string;
		}) {
			if (isSealed) {
				throw new SecurityTraceError("Cannot record event to a sealed trace collector");
			}
			seqCounter++;
			events.push({
				seq: seqCounter,
				timestamp: new Date().toISOString(),
				surface: event.surface ?? "gateway",
				capability: event.capability,
				resource: redactSecretsText(event.resource),
				decision: event.decision,
				taskId: options.taskId,
				runId: options.runId,
				attemptId: event.attemptId,
				error: event.error ? redactSecretsText(event.error) : undefined,
			});
		},

		seal(closeoutState?: "complete" | "partial" | "interrupted" | "failed"): SecurityTraceRecord {
			if (isSealed) {
				throw new SecurityTraceError("Trace collector is already sealed");
			}
			isSealed = true;
			const state = closeoutState ?? "complete";
			const record: SecurityTraceRecord = {
				schemaVersion: 1,
				traceId,
				collectorIdentity: options.collectorIdentity ?? "engineering-runtime-gateway",
				collectorBuild: options.collectorBuild ?? "0.85.1",
				candidateDigest: options.candidateDigest,
				taskId: options.taskId,
				runId: options.runId,
				grantDigest: options.grantDigest,
				closeoutState: state,
				observedSurfaces: options.observedSurfaces ?? ["gateway"],
				unsupportedSurfaces: options.unsupportedSurfaces ?? ["shell-internals", "unmonitored-processes"],
				events: [...events],
				startedAt,
				completedAt: new Date().toISOString(),
			};
			const traceDigest = computeTraceDigest(record);
			registerTraceReceipt({
				receiptId: `rcpt-${randomUUID()}`,
				traceId: record.traceId,
				candidateDigest: record.candidateDigest,
				taskId: record.taskId,
				runId: record.runId,
				grantDigest: record.grantDigest,
				eventsCount: record.events.length,
				traceDigest,
				sealedAt: record.completedAt,
				hasGenuineLifecycle: true,
				closeoutState: state,
			});
			return record;
		},
	};
}

export interface TraceReceipt {
	receiptId: string;
	traceId: string;
	candidateDigest: string;
	taskId: string;
	runId: string;
	grantDigest?: string;
	eventsCount: number;
	traceDigest: string;
	sealedAt: string;
	hasGenuineLifecycle?: boolean;
	closeoutState?: "complete" | "partial" | "interrupted" | "failed";
}

const RUNTIME_RECEIPT_REGISTRY = new Map<string, TraceReceipt>();

export function registerTraceReceipt(receipt: TraceReceipt): void {
	RUNTIME_RECEIPT_REGISTRY.set(receipt.traceId, receipt);
}

export function getTraceReceipt(traceId: string): TraceReceipt | undefined {
	return RUNTIME_RECEIPT_REGISTRY.get(traceId);
}

export function clearTraceReceipts(): void {
	RUNTIME_RECEIPT_REGISTRY.clear();
}

/**
 * Validates whether a trace has a legitimate runtime-owned receipt.
 * Ensures caller-created documents cannot forge provenance by claiming an approved collector name.
 */
export function verifyTraceReceipt(traceId: string, candidateDigest: string, traceDigest: string): boolean {
	const receipt = RUNTIME_RECEIPT_REGISTRY.get(traceId);
	if (!receipt) return false;
	if (receipt.candidateDigest !== candidateDigest || receipt.traceDigest !== traceDigest) return false;
	if (receipt.eventsCount > 0) return true;
	return receipt.hasGenuineLifecycle === true;
}

/**
 * Computes deterministic sha256 digest of normalized trace record.
 */
export function computeTraceDigest(trace: SecurityTraceRecord): string {
	const canonical = {
		schemaVersion: trace.schemaVersion,
		traceId: trace.traceId,
		collectorIdentity: trace.collectorIdentity,
		candidateDigest: trace.candidateDigest,
		taskId: trace.taskId,
		runId: trace.runId,
		eventsCount: trace.events.length,
		events: trace.events.map((e) => ({
			seq: e.seq,
			capability: e.capability,
			resource: e.resource,
			decision: e.decision,
		})),
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
