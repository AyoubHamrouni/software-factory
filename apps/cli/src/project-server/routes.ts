import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize, sep } from "node:path";
import {
	type ArtifactStore,
	CommandConflictError,
	type ObservationInput,
	ProjectAlreadyExistsError,
	ProjectNotFoundError,
	type ProjectService,
	ProjectStateError,
	RevisionConflictError,
	ValidationError,
} from "@engineering-runtime/runtime";
import type { OwnerSession, SessionManager } from "./session.ts";

/**
 * Authenticated routes for the Plan 10.5 loopback server.
 *
 * Reads: GET /api/projects/:id/view (revision/cursor support),
 * GET /api/projects/:id/events (bounded polling from a sequence cursor),
 * GET /api/projects/:id/artifacts/:sha (authorized IDs only, never paths),
 * GET /api/projects/:id/preview (sandboxed, opaque origin, no command path).
 *
 * Writes: POST /api/projects/:id/commands with a typed allowlist
 * (accept, run, pause, resume, cancel, approve, deny, observe) using the same command
 * envelope, validation, policy, and CAS as the CLI. The adapter supplies the
 * actor identity; the browser never does.
 *
 * Gate order on writes: live owner session (401) -> exact Host (403) ->
 * exact Origin (403) -> per-session header token (403) -> allowlist (400).
 */

export interface RouteContext {
	service: ProjectService;
	sessions: SessionManager;
	artifacts: ArtifactStore;
	actor: string;
	origin: string;
	hostPort: string;
	previewOrigin: string;
	workbenchDir?: string;
	onLog: (line: string) => void;
}

const SESSION_COOKIE = "wb_session";
const TOKEN_HEADER = "x-csrf-token";
const SHA_HEX = /^[0-9a-f]{64}$/;
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 1000;

const ALLOWLISTED_KINDS = new Set(["accept", "run", "pause", "resume", "cancel", "approve", "deny", "observe"]);

const STATIC_CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

const MAX_STATIC_BYTES = 5 * 1024 * 1024;

/**
 * Serve one built workbench asset. Static code only, never data: the path
 * stays inside workbenchDir (traversal fails closed) and unknown paths 404.
 */
function serveWorkbenchAsset(
	req: IncomingMessage,
	res: ServerResponse,
	ctx: RouteContext,
	pathname: string,
	origin: string | undefined,
): void {
	const method = (req.method ?? "GET").toUpperCase();
	if (method !== "GET") {
		sendJson(res, 405, { error: "method not allowed" }, origin);
		return;
	}
	const dir = ctx.workbenchDir;
	if (!dir) {
		sendJson(res, 404, { error: "not found" }, origin);
		return;
	}
	const relative = pathname === "/workbench" ? "index.html" : pathname.slice("/workbench/".length);
	let decoded = "";
	try {
		decoded = decodeURIComponent(relative);
	} catch {
		sendJson(res, 400, { error: "invalid asset path" }, origin);
		return;
	}
	if (!decoded || decoded.includes("\0")) {
		sendJson(res, 404, { error: "not found" }, origin);
		return;
	}
	const normalized = normalize(decoded);
	if (normalized.startsWith("..") || normalized.startsWith(sep) || /^\.\.(?:$|[\\/])/.test(normalized)) {
		sendJson(res, 404, { error: "not found" }, origin);
		return;
	}
	const absolute = join(dir, normalized);
	if (absolute !== dir && !absolute.startsWith(`${dir}${sep}`)) {
		sendJson(res, 404, { error: "not found" }, origin);
		return;
	}
	try {
		if (!existsSync(absolute) || !statSync(absolute).isFile()) {
			sendJson(res, 404, { error: "not found" }, origin);
			return;
		}
		if (statSync(absolute).size > MAX_STATIC_BYTES) {
			sendJson(res, 404, { error: "not found" }, origin);
			return;
		}
		const dot = absolute.lastIndexOf(".");
		const ext = dot === -1 ? "" : absolute.slice(dot).toLowerCase();
		const contentType = STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream";
		const body = readFileSync(absolute);
		const headers: Record<string, string> = {
			...baseHeaders(contentType),
			"cache-control": "no-store",
		};
		applyCors(headers, origin);
		res.writeHead(200, headers);
		res.end(body);
	} catch {
		sendJson(res, 404, { error: "not found" }, origin);
	}
}

function bootPage(previewOrigin: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Project workbench (local)</title>
</head>
<body>
<main>
<h1>Project workbench (local loopback session)</h1>
<p>This page talks only to the loopback server that printed your one-time code.</p>
<p>Untrusted previews open on a separate local origin: ${escapeHtml(previewOrigin)}/preview?ref=&lt;artifact-id&gt; — that origin holds no session and cannot run commands.</p>
<form id="handshake-form">
<label for="code">One-time code from the CLI:</label>
<input id="code" name="code" type="text" autocomplete="off" spellcheck="false">
<button type="submit">Start owner session</button>
</form>
<p id="status" role="status">No session yet.</p>
<script>
document.getElementById("handshake-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const code = document.getElementById("code").value;
	const status = document.getElementById("status");
	try {
		const response = await fetch("/api/handshake", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
		});
		if (!response.ok) throw new Error("handshake refused");
		status.textContent = "Owner session established. Use the command route from this origin only.";
	} catch (error) {
		status.textContent = "Handshake failed: " + (error instanceof Error ? error.message : "unknown error");
	}
});
</script>
</main>
</body>
</html>`;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function baseHeaders(contentType: string): Record<string, string> {
	return {
		"content-type": contentType,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	};
}

function sendJson(res: ServerResponse, status: number, body: unknown, origin: string | undefined): void {
	const headers: Record<string, string> = { ...baseHeaders("application/json; charset=utf-8") };
	applyCors(headers, origin);
	res.writeHead(status, headers);
	res.end(JSON.stringify(body));
}

function applyCors(headers: Record<string, string>, origin: string | undefined): void {
	// Restrictive CORS: echo back exactly our own origin and nothing else.
	// Foreign origins and "*" are never emitted.
	if (origin !== undefined) {
		headers["access-control-allow-origin"] = origin;
		headers.vary = "Origin";
		headers["access-control-allow-credentials"] = "true";
	}
}

function parseCookies(header: string | undefined): Record<string, string> {
	const cookies: Record<string, string> = {};
	if (!header) return cookies;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index === -1) continue;
		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (name && cookies[name] === undefined) cookies[name] = value;
	}
	return cookies;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function statusFor(error: unknown): number {
	if (error instanceof ValidationError) return 400;
	if (error instanceof ProjectNotFoundError) return 404;
	if (error instanceof RevisionConflictError) return 409;
	if (error instanceof CommandConflictError) return 409;
	if (error instanceof ProjectStateError) return 409;
	if (error instanceof ProjectAlreadyExistsError) return 409;
	return 500;
}

function messageFor(error: unknown): string {
	return error instanceof Error ? error.message : "request failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ValidationError(`${field} is required and must be a non-empty string`);
	}
	return value.trim();
}

function requireRevision(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new ValidationError("expectedRevision is required and must be a non-negative integer");
	}
	return value;
}

async function dispatchCommand(
	ctx: RouteContext,
	projectId: string,
	body: unknown,
): Promise<{ revision: number; eventIds: number[]; result: unknown }> {
	if (!isRecord(body)) throw new ValidationError("command body must be a JSON object");
	const commandId = requireNonEmptyString(body.commandId, "commandId");
	const expectedRevision = requireRevision(body.expectedRevision);
	const kind = requireNonEmptyString(body.kind, "kind");
	if (!ALLOWLISTED_KINDS.has(kind)) {
		throw new ValidationError(`unknown command kind '${kind}'`);
	}
	const input = body.input === undefined ? {} : body.input;
	if (!isRecord(input)) throw new ValidationError("input must be a JSON object");
	const { service, actor } = ctx;

	switch (kind) {
		case "accept": {
			const outcome = await service.acceptRevision({
				commandId,
				expectedRevision,
				actor,
				projectId,
				proposalId: requireNonEmptyString(input.proposalId, "input.proposalId"),
				...(typeof input.expectedPayloadDigest === "string" && input.expectedPayloadDigest.trim()
					? { expectedPayloadDigest: input.expectedPayloadDigest.trim() }
					: {}),
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "run": {
			const outcome = await service.startMilestone({
				commandId,
				expectedRevision,
				actor,
				projectId,
				milestoneId: requireNonEmptyString(input.milestoneId, "input.milestoneId"),
				input: {
					...(typeof input.candidateBase === "string" && input.candidateBase.trim()
						? { candidateBase: input.candidateBase.trim() }
						: {}),
				},
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "pause": {
			const outcome = await service.pauseRun({
				commandId,
				expectedRevision,
				actor,
				projectId,
				runId: requireNonEmptyString(input.runId, "input.runId"),
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "resume": {
			const outcome = await service.resumeRun({
				commandId,
				expectedRevision,
				actor,
				projectId,
				runId: requireNonEmptyString(input.runId, "input.runId"),
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "cancel": {
			const outcome = await service.cancelRun({
				commandId,
				expectedRevision,
				actor,
				projectId,
				runId: requireNonEmptyString(input.runId, "input.runId"),
				...(typeof input.reason === "string" && input.reason.trim()
					? { input: { reason: input.reason.trim() } }
					: {}),
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "approve":
		case "deny": {
			const operations = input.operations;
			if (!Array.isArray(operations) || operations.length === 0) {
				throw new ValidationError("input.operations must be a non-empty array");
			}
			const outcome = await service.recordApproval({
				commandId,
				expectedRevision,
				actor,
				projectId,
				input: {
					operationDigest: requireNonEmptyString(input.operationDigest, "input.operationDigest"),
					operations: operations.map((entry) => requireNonEmptyString(entry, "input.operations[]")),
					approved: kind === "approve",
					...(typeof input.planRevision === "number" ? { planRevision: input.planRevision } : {}),
					...(typeof input.candidateRevision === "number" ? { candidateRevision: input.candidateRevision } : {}),
					...(typeof input.reason === "string" && input.reason.trim() ? { reason: input.reason.trim() } : {}),
					...(typeof input.policyReference === "string" && input.policyReference.trim()
						? { policyReference: input.policyReference.trim() }
						: {}),
					...(typeof input.expiresAt === "string" && input.expiresAt.trim()
						? { expiresAt: input.expiresAt.trim() }
						: {}),
				},
			});
			return { revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result };
		}
		case "observe": {
			// Plan 11.4: the workbench observe form submits through the same
			// service path as the CLI (`project observe`) behind the same
			// envelope, actor, idempotency, and CAS governance. The
			// observation ledger carries no aggregate events, so the ack
			// reports the current aggregate revision with no new event ids.
			// INTENTIONAL (11.4 fix review): the check-then-record below is
			// best-effort, not atomic — the revision is re-read for the ack
			// after a plan-orthogonal ledger write that bumps no aggregate
			// revision. Observations are additive ledger entries, not plan
			// mutations, so concurrent observes never conflict with each
			// other; a strict transactional CAS on the write would
			// manufacture spurious conflicts with every observation.
			if (!isRecord(input.observation)) {
				throw new ValidationError("input.observation must be the observation contract object");
			}
			const snapshot = await service.getProject(projectId);
			if (!snapshot) {
				throw new ProjectNotFoundError(`Project '${projectId}' not found`);
			}
			if (snapshot.aggregateRevision !== expectedRevision) {
				throw new RevisionConflictError(
					`Revision conflict for project '${projectId}': expected ${expectedRevision} but found ${snapshot.aggregateRevision}`,
				);
			}
			const outcome = await service.recordObservation({
				commandId,
				actor,
				projectId,
				observation: input.observation as unknown as ObservationInput,
			});
			const current = await service.getProject(projectId);
			return { revision: current?.aggregateRevision ?? expectedRevision, eventIds: [], result: outcome };
		}
		default:
			throw new ValidationError(`unknown command kind '${kind}'`);
	}
}

function checkHost(req: IncomingMessage, ctx: RouteContext): boolean {
	return req.headers.host === ctx.hostPort;
}

function checkOrigin(req: IncomingMessage, ctx: RouteContext): boolean {
	const origin = req.headers.origin;
	return typeof origin === "string" && origin === ctx.origin;
}

function sessionFrom(req: IncomingMessage, ctx: RouteContext): OwnerSession | undefined {
	const cookies = parseCookies(req.headers.cookie);
	return ctx.sessions.getSession(cookies[SESSION_COOKIE]);
}

/** Dispatch one HTTP exchange. Never logs tokens, bodies, or headers. */
export async function dispatchProjectRequest(
	req: IncomingMessage,
	res: ServerResponse,
	ctx: RouteContext,
): Promise<void> {
	const method = (req.method ?? "GET").toUpperCase();
	const url = new URL(req.url ?? "/", "http://loopback");
	const pathname = url.pathname;
	const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
	const ownOrigin = originHeader === ctx.origin ? ctx.origin : undefined;

	if (method === "OPTIONS") {
		const headers: Record<string, string> = { ...baseHeaders("text/plain; charset=utf-8") };
		if (originHeader === ctx.origin) {
			applyCors(headers, ownOrigin);
			headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
			headers["access-control-allow-headers"] = "content-type, x-csrf-token";
			headers["access-control-max-age"] = "600";
		}
		res.writeHead(204, headers);
		res.end();
		return;
	}

	if (pathname === "/") {
		if (method !== "GET") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		const headers: Record<string, string> = {
			...baseHeaders("text/html; charset=utf-8"),
			"content-security-policy":
				"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
		};
		applyCors(headers, ownOrigin);
		res.writeHead(200, headers);
		res.end(bootPage(ctx.previewOrigin));
		return;
	}

	if (!pathname.startsWith("/api/")) {
		if (pathname === "/workbench" || pathname.startsWith("/workbench/")) {
			serveWorkbenchAsset(req, res, ctx, pathname, ownOrigin);
			return;
		}
		sendJson(res, 404, { error: "not found" }, ownOrigin);
		return;
	}

	if (pathname === "/api/handshake") {
		if (method === "GET") {
			// The one-time code is body-only; it is never accepted in a URL.
			sendJson(res, 404, { error: "not found" }, ownOrigin);
			return;
		}
		if (method !== "POST") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		if (!checkHost(req, ctx) || !checkOrigin(req, ctx)) {
			sendJson(res, 403, { error: "forbidden origin" }, ownOrigin);
			return;
		}
		let body: unknown;
		try {
			body = JSON.parse(await readBody(req)) as unknown;
		} catch {
			sendJson(res, 400, { error: "invalid JSON body" }, ownOrigin);
			return;
		}
		const session = ctx.sessions.redeemHandshake(isRecord(body) ? body.code : undefined);
		if (!session) {
			sendJson(res, 401, { error: "handshake refused" }, ownOrigin);
			return;
		}
		const headers: Record<string, string> = { ...baseHeaders("application/json; charset=utf-8") };
		applyCors(headers, ownOrigin);
		headers["set-cookie"] = `${SESSION_COOKIE}=${session.id}; Path=/; HttpOnly; SameSite=Strict`;
		headers["cache-control"] = "no-store";
		res.writeHead(200, headers);
		res.end(JSON.stringify({ csrfToken: session.token, expiresAt: new Date(session.expiresAt).toISOString() }));
		return;
	}

	// Every other /api route needs a live owner session first.
	const session = sessionFrom(req, ctx);
	if (!session) {
		sendJson(res, 401, { error: "owner session required" }, ownOrigin);
		return;
	}
	if (!checkHost(req, ctx)) {
		sendJson(res, 403, { error: "forbidden host" }, ownOrigin);
		return;
	}

	const projectMatch = /^\/api\/projects\/([^/]+)\/(view|events|commands|artifacts|preview)$/.exec(pathname);
	const artifactMatch = /^\/api\/projects\/([^/]+)\/artifacts\/([^/]+)$/.exec(pathname);
	if (!projectMatch && !artifactMatch) {
		sendJson(res, 404, { error: "not found" }, ownOrigin);
		return;
	}
	const projectId = decodeURIComponent((projectMatch ?? artifactMatch)?.[1] ?? "");
	if (!projectId || projectId === "." || projectId === "..") {
		sendJson(res, 404, { error: "not found" }, ownOrigin);
		return;
	}

	if (artifactMatch) {
		if (method !== "GET") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		let rawSha = "";
		try {
			rawSha = decodeURIComponent(artifactMatch[2] ?? "");
		} catch {
			sendJson(res, 400, { error: "invalid artifact id" }, ownOrigin);
			return;
		}
		// Authorized IDs only: strict hex, no paths, no traversal survivors.
		// Double-encoded ".." decodes to literal text here and fails the hex test.
		if (!SHA_HEX.test(rawSha)) {
			sendJson(res, 404, { error: "artifact not found" }, ownOrigin);
			return;
		}
		try {
			if (!ctx.artifacts.has(rawSha)) {
				sendJson(res, 404, { error: "artifact not found" }, ownOrigin);
				return;
			}
			const text = ctx.artifacts.readText(rawSha);
			const headers: Record<string, string> = {
				...baseHeaders("text/plain; charset=utf-8"),
				// Defense in depth: the body is inert text, and the sandbox
				// CSP keeps it inert even if a client sniffs otherwise.
				"content-security-policy": "sandbox; frame-ancestors 'none'; base-uri 'none'",
			};
			applyCors(headers, ownOrigin);
			res.writeHead(200, headers);
			res.end(text);
		} catch {
			sendJson(res, 404, { error: "artifact not found" }, ownOrigin);
		}
		return;
	}

	const route = projectMatch?.[2];
	if (route === "view") {
		if (method !== "GET") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		try {
			const snapshot = await ctx.service.getProject(projectId);
			if (!snapshot) {
				sendJson(res, 404, { error: "project not found" }, ownOrigin);
				return;
			}
			const [overview, plan, work, evidence, events] = await Promise.all([
				ctx.service.getProjectOverview(projectId),
				ctx.service.getProjectPlan(projectId),
				ctx.service.getProjectWork(projectId),
				ctx.service.getProjectEvidence(projectId, { artifactStore: ctx.artifacts }),
				ctx.service.getProjectEvents(projectId),
			]);
			const lastSequence = events.length > 0 ? (events[events.length - 1]?.sequence ?? 0) : 0;
			sendJson(
				res,
				200,
				{
					projectId,
					revision: snapshot.aggregateRevision,
					lastSequence,
					// Untrusted previews live on this separate origin, which
					// holds no session and serves no command routes.
					previewOrigin: ctx.previewOrigin,
					overview,
					plan,
					work,
					evidence,
				},
				ownOrigin,
			);
		} catch (error) {
			sendJson(res, statusFor(error), { error: messageFor(error) }, ownOrigin);
		}
		return;
	}

	if (route === "events") {
		if (method !== "GET") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		try {
			const snapshot = await ctx.service.getProject(projectId);
			if (!snapshot) {
				sendJson(res, 404, { error: "project not found" }, ownOrigin);
				return;
			}
			const sinceRaw = url.searchParams.get("since") ?? "0";
			const limitRaw = url.searchParams.get("limit") ?? String(DEFAULT_PAGE_LIMIT);
			const since = Number(sinceRaw);
			const limit = Number(limitRaw);
			if (!Number.isInteger(since) || since < 0) {
				// Invalid cursors never fast-forward: demand a full resnapshot.
				const events = await ctx.service.getProjectEvents(projectId);
				const currentSequence = events.length > 0 ? (events[events.length - 1]?.sequence ?? 0) : 0;
				sendJson(
					res,
					200,
					{
						events: [],
						currentSequence,
						currentRevision: snapshot.aggregateRevision,
						truncated: false,
						resnapshot: true,
					},
					ownOrigin,
				);
				return;
			}
			const pageLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_PAGE_LIMIT) : DEFAULT_PAGE_LIMIT;
			const all = await ctx.service.getProjectEvents(projectId);
			const fresh = all.filter((event) => event.sequence > since);
			const page = fresh.slice(0, pageLimit);
			const currentSequence = all.length > 0 ? (all[all.length - 1]?.sequence ?? 0) : 0;
			sendJson(
				res,
				200,
				{
					events: page,
					currentSequence,
					currentRevision: snapshot.aggregateRevision,
					truncated: fresh.length > page.length,
					resnapshot: false,
				},
				ownOrigin,
			);
		} catch (error) {
			sendJson(res, statusFor(error), { error: messageFor(error) }, ownOrigin);
		}
		return;
	}

	if (route === "preview") {
		if (method !== "GET") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		// Untrusted content renders only inside a sandboxed document with an
		// opaque origin (no allow-same-origin): it keeps no session ambient
		// authority and any fetch it attempts presents `Origin: null`, which
		// the command route refuses.
		let excerpt = "Preview unavailable — no bound artifact was found for this reference.";
		const ref = url.searchParams.get("ref") ?? "";
		if (SHA_HEX.test(ref)) {
			try {
				if (ctx.artifacts.has(ref)) {
					const inspected = await ctx.artifacts.inspect(ref, { limit: 20 });
					excerpt = inspected.lines.join("\n").slice(0, 4000) || "(empty artifact)";
				}
			} catch {
				excerpt = "Preview unavailable — the referenced artifact could not be read.";
			}
		}
		const headers: Record<string, string> = {
			...baseHeaders("text/html; charset=utf-8"),
			"content-security-policy": "sandbox; frame-ancestors 'none'; base-uri 'none'",
		};
		applyCors(headers, ownOrigin);
		res.writeHead(200, headers);
		res.end(
			`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Untrusted preview</title></head><body><main><h1>Untrusted preview (sandboxed)</h1><pre>${escapeHtml(excerpt)}</pre></main></body></html>`,
		);
		return;
	}

	if (route === "commands") {
		if (method !== "POST") {
			sendJson(res, 405, { error: "method not allowed" }, ownOrigin);
			return;
		}
		if (!checkOrigin(req, ctx)) {
			sendJson(res, 403, { error: "forbidden origin" }, ownOrigin);
			return;
		}
		if (!ctx.sessions.checkToken(session, req.headers[TOKEN_HEADER] as string | undefined)) {
			sendJson(res, 403, { error: "forbidden token" }, ownOrigin);
			return;
		}
		let body: unknown;
		try {
			body = JSON.parse(await readBody(req)) as unknown;
		} catch {
			sendJson(res, 400, { error: "invalid JSON body" }, ownOrigin);
			return;
		}
		try {
			// The service commits atomically; the ack below is the only place
			// a result becomes visible. Nothing is shown before this returns.
			const outcome = await dispatchCommand(ctx, projectId, body);
			const commandId = isRecord(body) && typeof body.commandId === "string" ? body.commandId.trim() : "";
			sendJson(
				res,
				200,
				{ commandId, projectId, revision: outcome.revision, eventIds: outcome.eventIds, result: outcome.result },
				ownOrigin,
			);
		} catch (error) {
			sendJson(res, statusFor(error), { error: messageFor(error) }, ownOrigin);
		}
		return;
	}

	sendJson(res, 404, { error: "not found" }, ownOrigin);
}
