/**
 * Workbench mutation client for the Plan 10.5 command route (10.5 core).
 *
 * Typed envelopes for accept, run, pause/resume/cancel, approve/deny, and
 * observe go through `POST {origin}/api/projects/:id/commands` — the same command
 * envelope, validation, policy, and CAS as the CLI. The adapter supplies the
 * actor identity server-side; the browser never does.
 *
 * Interaction contract (enforced by `mutation-commands.test.ts` against the
 * real server, no mocks):
 * - a retry/reconnect reuses the command ID and receives the byte-identical
 *   acknowledgement with no new events;
 * - a changed payload reusing a consenting command ID is rejected (409) and
 *   surfaced as a CommandFailedError, never a result;
 * - results render only after the authoritative acknowledgement returns.
 *
 * Transport note: the client uses global fetch. In the browser, cookies ride
 * automatically (same-origin); in tests the session cookie is attached
 * explicitly. Nothing here invents revisions or results.
 */

export type CommandKind = "accept" | "run" | "pause" | "resume" | "cancel" | "approve" | "deny" | "observe";

export interface CommandEnvelope {
	commandId: string;
	expectedRevision: number;
	kind: CommandKind;
	input: Record<string, unknown>;
}

export interface CommandAck {
	commandId: string;
	projectId: string;
	revision: number;
	eventIds: string[];
	result: unknown;
}

export interface WorkbenchSession {
	origin: string;
	csrfToken: string;
	cookie?: string;
}

/** Failure of a command round-trip. Non-2xx responses never yield results. */
export class CommandFailedError extends Error {
	readonly status: number;
	readonly detail: string;

	constructor(status: number, detail: string) {
		super(`command failed with status ${status}: ${detail}`);
		this.name = "CommandFailedError";
		this.status = status;
		this.detail = detail;
	}
}

/** Fresh command identity for a first attempt. Retries reuse the same envelope. */
export function createCommandId(): string {
	return globalThis.crypto.randomUUID();
}

function requireOrigin(origin: string): string {
	const trimmed = origin.trim().replace(/\/+$/, "");
	if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(trimmed) && !/^http:\/\/\[::1\]:\d+$/.test(trimmed)) {
		throw new CommandFailedError(0, "refusing non-loopback command origin");
	}
	return trimmed;
}

/**
 * Redeem the CLI-printed one-time code for an owner session. The code travels
 * in the POST body only — never in a URL — and burns on first use.
 */
export async function openOwnerSession(origin: string, code: string): Promise<WorkbenchSession> {
	const base = requireOrigin(origin);
	const res = await fetch(`${base}/api/handshake`, {
		method: "POST",
		credentials: "same-origin",
		// Browsers attach Origin on POST automatically and ignore a manual
		// value (forbidden header); node needs it set explicitly for the
		// server's exact-origin check.
		headers: { "content-type": "application/json", origin: base },
		body: JSON.stringify({ code }),
	});
	if (!res.ok) {
		throw new CommandFailedError(res.status, "handshake refused");
	}
	const parsed = (await res.json()) as { csrfToken: string };
	if (typeof parsed.csrfToken !== "string" || !parsed.csrfToken) {
		throw new CommandFailedError(res.status, "handshake returned no token");
	}
	// Undici exposes Set-Cookie explicitly; browsers keep HttpOnly cookies in
	// the jar and hide them here. Either way the session stays usable: tests
	// attach the cookie header, browsers send the jar automatically.
	const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
	const setCookies =
		typeof getSetCookie === "function"
			? getSetCookie.call(res.headers)
			: res.headers.get("set-cookie")
				? [res.headers.get("set-cookie") as string]
				: [];
	const cookieLine = setCookies.length > 0 ? (setCookies[0] ?? "").split(";")[0]?.trim() : "";
	return {
		origin: base,
		csrfToken: parsed.csrfToken,
		...(cookieLine ? { cookie: cookieLine } : {}),
	};
}

/**
 * Send one command envelope and resolve with the authoritative
 * acknowledgement. The caller must render results only from this ack —
 * nothing is returned (or thrown as a result) before the server commits.
 */
export async function sendProjectCommand(
	session: WorkbenchSession,
	projectId: string,
	envelope: CommandEnvelope,
): Promise<CommandAck> {
	const base = requireOrigin(session.origin);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		origin: base,
		"x-csrf-token": session.csrfToken,
	};
	if (session.cookie) {
		headers.cookie = session.cookie;
	}
	const res = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/commands`, {
		method: "POST",
		credentials: "same-origin",
		headers,
		body: JSON.stringify(envelope),
	});
	const text = await res.text();
	let parsed: unknown;
	try {
		parsed = text ? (JSON.parse(text) as unknown) : undefined;
	} catch {
		parsed = undefined;
	}
	if (!res.ok) {
		const detail =
			typeof parsed === "object" && parsed !== null && "error" in parsed
				? String((parsed as Record<string, unknown>).error)
				: text.slice(0, 500);
		throw new CommandFailedError(res.status, detail);
	}
	const ack = parsed as Record<string, unknown>;
	if (typeof ack !== "object" || ack === null || typeof ack.revision !== "number" || !Array.isArray(ack.eventIds)) {
		throw new CommandFailedError(res.status, "malformed acknowledgement");
	}
	return {
		commandId: typeof ack.commandId === "string" ? ack.commandId : envelope.commandId,
		projectId: typeof ack.projectId === "string" ? ack.projectId : projectId,
		revision: ack.revision,
		eventIds: ack.eventIds as string[],
		result: (ack as { result?: unknown }).result,
	};
}

function baseEnvelope(commandId: string, expectedRevision: number, kind: CommandKind): CommandEnvelope {
	if (!commandId.trim()) throw new CommandFailedError(0, "commandId is required");
	if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
		throw new CommandFailedError(0, "expectedRevision must be a non-negative integer");
	}
	return { commandId, expectedRevision, kind, input: {} };
}

/** Accept a proposed revision (CAS on the aggregate revision). */
export function acceptEnvelope(commandId: string, expectedRevision: number, proposalId: string): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "accept");
	envelope.input = { proposalId };
	return envelope;
}

/** Start a durable serial run for a milestone. */
export function runEnvelope(
	commandId: string,
	expectedRevision: number,
	milestoneId: string,
	candidateBase?: string,
): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "run");
	envelope.input = candidateBase ? { milestoneId, candidateBase } : { milestoneId };
	return envelope;
}

/** Pause a run. */
export function pauseEnvelope(commandId: string, expectedRevision: number, runId: string): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "pause");
	envelope.input = { runId };
	return envelope;
}

/** Resume a paused run. */
export function resumeEnvelope(commandId: string, expectedRevision: number, runId: string): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "resume");
	envelope.input = { runId };
	return envelope;
}

/** Cancel a run. */
export function cancelEnvelope(
	commandId: string,
	expectedRevision: number,
	runId: string,
	reason?: string,
): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "cancel");
	envelope.input = reason ? { runId, reason } : { runId };
	return envelope;
}

function decisionEnvelope(
	commandId: string,
	expectedRevision: number,
	kind: "approve" | "deny",
	operationDigest: string,
	operations: string[],
	reason?: string,
	planRevision?: number,
): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, kind);
	envelope.input = {
		operationDigest,
		operations,
		...(reason ? { reason } : {}),
		...(planRevision !== undefined ? { planRevision } : {}),
	};
	return envelope;
}

/** Record a supplied-feedback/measurement observation (Plan 11.4, same service path as the CLI). */
export function observeEnvelope(
	commandId: string,
	expectedRevision: number,
	observation: Record<string, unknown>,
): CommandEnvelope {
	const envelope = baseEnvelope(commandId, expectedRevision, "observe");
	envelope.input = { observation };
	return envelope;
}

/** Record an approval decision (durable, identical envelope shape to deny). */
export function approveEnvelope(
	commandId: string,
	expectedRevision: number,
	operationDigest: string,
	operations: string[],
	reason?: string,
	planRevision?: number,
): CommandEnvelope {
	return decisionEnvelope(commandId, expectedRevision, "approve", operationDigest, operations, reason, planRevision);
}

/** Record a denial decision (durable, identical envelope shape to approve). */
export function denyEnvelope(
	commandId: string,
	expectedRevision: number,
	operationDigest: string,
	operations: string[],
	reason?: string,
	planRevision?: number,
): CommandEnvelope {
	return decisionEnvelope(commandId, expectedRevision, "deny", operationDigest, operations, reason, planRevision);
}
