/**
 * Plan 11 (slice 11.2) GitHub PR delivery adapter (CLI-side).
 *
 * Opens a pull request for a prepared local delivery behind explicit
 * configuration (repository + base/head branches) and a standing or
 * one-off scoped durable approval for operation `delivery.github-pr`.
 *
 * Split of duties with the runtime delivery module:
 * - the runtime owns outbox state, retry bounds, receipt persistence, and
 *   reconciliation (`packages/runtime/src/project/delivery.ts`);
 * - this adapter owns provider transport over HTTP, credential resolution
 *   from the authorized credential store, and request/send/reconcile
 *   orchestration. The runtime never imports this module.
 *
 * Token discipline: tokens are resolved at send time from the authorized
 * credential store, travel in memory to the Authorization header only, and
 * never enter project source context, artifacts, the durable ledger, or
 * pull request content. Tests seed decoy tokens and assert their absence
 * everywhere except the header.
 *
 * The adapter exposes exactly two remote capabilities — opening a pull
 * request and querying pull requests by marker. There are no code paths
 * for anything beyond those two operations.
 */

import {
	type DeliveryOutboxEntry,
	type GitHubPrTransport,
	type ProjectService,
	type RemotePrIdentity,
	ValidationError,
	validateGitHubPrTarget,
} from "@engineering-runtime/runtime";

export class GitHubDeliveryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubDeliveryError";
	}
}

/** Minimal structural credential reader (satisfied by the app credential stores). */
export interface GitHubCredentialReader {
	read(providerId: string): Promise<{ type?: string; key?: string; access?: string } | undefined>;
}

export interface RequestGitHubPrDeliveryOptions {
	commandId: string;
	actor: string;
	receipt: string;
	repository: string;
	baseBranch: string;
	headBranch: string;
	/** Explicit credential id in the authorized store; resolved at send time, never persisted. */
	credentialId: string;
	candidateWorkspaceDir?: string;
	candidateTreeDigest?: string;
	title?: string;
}

export interface SendGitHubPrDeliveryOptions {
	commandId: string;
	actor: string;
	outboxId: string;
	credentialId: string;
	transport?: GitHubPrTransport;
}

export interface ReconcileGitHubPrDeliveryOptions {
	commandId: string;
	actor: string;
	outboxId: string;
	transport?: GitHubPrTransport;
}

/**
 * Resolves the bearer token for a credential id from the authorized
 * store. Supports api-key credentials (`key`) and OAuth credentials
 * (`access`). Anything else — missing entry, empty secret — is an
 * actionable refusal, never completion, and consumes no attempt.
 */
export async function resolveGitHubToken(credentials: GitHubCredentialReader, credentialId: string): Promise<string> {
	if (typeof credentialId !== "string" || !credentialId.trim()) {
		throw new ValidationError(
			"credentialId is required and must be explicit: remote delivery never infers which credential to use.",
		);
	}
	const id = credentialId.trim();
	const credential = await credentials.read(id);
	const token = credential?.type === "oauth" ? credential.access?.trim() : credential?.key?.trim();
	if (!token) {
		throw new ValidationError(
			`Missing credential '${id}': no usable token in the authorized credential store. ` +
				`Store a token for '${id}' (standing) or write a one-off credential first, then retry. ` +
				`Delivery pauses here with no remote effect and no attempt consumed — this is not completion.`,
		);
	}
	return token;
}

export interface GitHubFetchResponse {
	status: number;
	headers: { get(name: string): string | null };
	json(): Promise<unknown>;
	text(): Promise<string>;
}

export type GitHubFetchFn = (
	url: string,
	init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<GitHubFetchResponse>;

function defaultFetchFn(): GitHubFetchFn {
	return async (url, init) => {
		const response = await fetch(url, {
			method: init.method,
			headers: init.headers,
			body: init.body,
		});
		return {
			status: response.status,
			headers: { get: (name: string) => response.headers.get(name) },
			json: async () => (await response.json()) as unknown,
			text: async () => response.text(),
		};
	};
}

function responseMessage(body: unknown, fallback: string): string {
	if (body && typeof body === "object") {
		const message = (body as Record<string, unknown>).message;
		if (typeof message === "string" && message.trim()) return message.trim();
	}
	if (typeof body === "string" && body.trim()) return body.trim().slice(0, 500);
	return fallback;
}

function parsePrIdentity(body: unknown): RemotePrIdentity {
	if (!body || typeof body !== "object") {
		throw new GitHubDeliveryError("GitHub API returned a malformed pull request payload");
	}
	const record = body as Record<string, unknown>;
	if (typeof record.number !== "number" || typeof record.html_url !== "string") {
		throw new GitHubDeliveryError("GitHub API returned a pull request without number/html_url");
	}
	const head = record.head as Record<string, unknown> | undefined;
	const headSha = typeof head?.sha === "string" ? head.sha : undefined;
	return {
		prNumber: record.number,
		prUrl: record.html_url,
		...(headSha !== undefined ? { headSha } : {}),
	};
}

const DELIVERY_MARKER_PATTERN = /<!-- engineering-runtime-delivery receipt:(\S+) outbox:(\S+) -->/;

function extractMarker(body: string): string | undefined {
	const match = DELIVERY_MARKER_PATTERN.exec(body);
	if (!match) return undefined;
	return match[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * HTTP transport for GitHub pull requests over the REST API. Protocol
 * mapping only: creates map 201 to created, duplicate-422 to
 * already-exists (adopted via a head-branch query), 401/403 to auth-error,
 * 404 to not-found, 429 to rate-limited (Retry-After honored), 5xx to
 * server-error, and other 4xx to validation-error. Network failures
 * propagate so the runtime can mark the effect uncertain.
 */
export function createGitHubPrHttpTransport(options?: {
	fetchFn?: GitHubFetchFn;
	apiBaseUrl?: string;
	authToken?: string;
}): GitHubPrTransport {
	const fetchFn = options?.fetchFn ?? defaultFetchFn();
	const apiBase = (options?.apiBaseUrl?.trim() || "https://api.github.com").replace(/\/+$/, "");
	const configuredToken = options?.authToken;

	function headersFor(token?: string): Record<string, string> {
		const active = token?.trim() ? token.trim() : configuredToken;
		return {
			accept: "application/vnd.github+json",
			"content-type": "application/json",
			"x-github-api-version": "2022-11-28",
			...(active ? { authorization: `Bearer ${active}` } : {}),
		};
	}

	async function listByHead(repository: string, headBranch: string): Promise<unknown> {
		const owner = repository.split("/")[0]!;
		const url =
			`${apiBase}/repos/${repository}/pulls?` +
			`head=${encodeURIComponent(`${owner}:${headBranch}`)}&state=all&per_page=100`;
		const response = await fetchFn(url, { method: "GET", headers: headersFor() });
		if (response.status < 200 || response.status >= 300) {
			throw new GitHubDeliveryError(
				`GitHub API query for head '${headBranch}' failed with status ${response.status}: ` +
					`${responseMessage(await response.json().catch(() => null), "no detail")}`,
			);
		}
		return response.json();
	}

	function findByMarker(prs: unknown, marker: string): RemotePrIdentity | undefined {
		if (!Array.isArray(prs)) return undefined;
		for (const pr of prs) {
			if (!isRecord(pr) || typeof pr.body !== "string") continue;
			if (!pr.body.includes(marker)) continue;
			try {
				return parsePrIdentity(pr);
			} catch {}
		}
		return undefined;
	}

	return {
		async createPullRequest(input) {
			const url = `${apiBase}/repos/${input.repository}/pulls`;
			const response = await fetchFn(url, {
				method: "POST",
				headers: headersFor(input.authToken),
				body: JSON.stringify({
					title: input.title,
					head: input.headBranch,
					base: input.baseBranch,
					body: input.body,
				}),
			});
			const payload = await response.json().catch(() => null);
			if (response.status === 200 || response.status === 201) {
				return { outcome: "created", identity: parsePrIdentity(payload) };
			}
			const message = responseMessage(payload, `status ${response.status}`);
			if (response.status === 401 || response.status === 403) {
				return { outcome: "auth-error", message };
			}
			if (response.status === 404) {
				return { outcome: "not-found", message };
			}
			if (response.status === 429) {
				return {
					outcome: "rate-limited",
					...(await readRetryAfterMs(response)),
					message,
				};
			}
			if (response.status >= 500) {
				return { outcome: "server-error", message };
			}
			if (response.status === 422 && /already exists/i.test(message)) {
				const marker = extractMarker(input.body);
				if (marker !== undefined) {
					const found = findByMarker(await listByHead(input.repository, input.headBranch), marker);
					if (found) return { outcome: "already-exists", identity: found };
				}
			}
			return { outcome: "validation-error", message };
		},

		async findPullRequestByMarker(input) {
			return findByMarker(await listByHead(input.repository, input.headBranch), input.marker);
		},
	};
}

async function readRetryAfterMs(response: GitHubFetchResponse): Promise<{ retryAfterMs?: number }> {
	const raw = response.headers.get("retry-after");
	if (raw === null) return {};
	const seconds = Number(raw.trim());
	if (!Number.isFinite(seconds) || seconds < 0) return {};
	return { retryAfterMs: Math.floor(seconds * 1000) };
}

/**
 * Persists a remote-delivery request for a prepared local delivery BEFORE
 * any remote work (queued, zero attempts). Gates on explicit target
 * configuration, the current candidate digest, and the scoped durable
 * approval — all checked by the runtime outbox.
 */
export async function requestGitHubPrDelivery(
	options: {
		service: ProjectService;
		credentials: GitHubCredentialReader;
	} & RequestGitHubPrDeliveryOptions,
): Promise<DeliveryOutboxEntry> {
	const target = validateGitHubPrTarget({
		repository: options.repository,
		baseBranch: options.baseBranch,
		headBranch: options.headBranch,
	});
	if (typeof options.credentialId !== "string" || !options.credentialId.trim()) {
		throw new ValidationError(
			"credentialId is required and must be explicit: remote delivery never infers which credential to use.",
		);
	}
	return options.service.enqueueRemoteDelivery({
		commandId: options.commandId,
		actor: options.actor,
		receipt: options.receipt,
		repository: target.repository,
		baseBranch: target.baseBranch,
		headBranch: target.headBranch,
		...(options.candidateWorkspaceDir !== undefined ? { candidateWorkspaceDir: options.candidateWorkspaceDir } : {}),
		...(options.candidateTreeDigest !== undefined ? { candidateTreeDigest: options.candidateTreeDigest } : {}),
		...(options.title !== undefined ? { title: options.title } : {}),
	});
}

/**
 * Attempts one remote send for a queued outbox entry. Resolves the token
 * from the authorized credential store at send time (in memory only) and
 * performs the send through the injected transport (mock HTTP in tests) or
 * the default HTTP transport. Uncertain outcomes persist for
 * reconcileGitHubPrDelivery.
 */
export async function sendGitHubPrDelivery(
	options: {
		service: ProjectService;
		credentials: GitHubCredentialReader;
	} & SendGitHubPrDeliveryOptions,
): Promise<DeliveryOutboxEntry> {
	const authToken = await resolveGitHubToken(options.credentials, options.credentialId);
	const transport = options.transport ?? createGitHubPrHttpTransport({});
	return options.service.attemptRemoteDelivery({
		commandId: options.commandId,
		actor: options.actor,
		outboxId: options.outboxId,
		authToken,
		transport,
	});
}

/**
 * Resolves an uncertain outbox entry by querying the remote for the
 * delivery marker: adopts an existing pull request or re-arms the entry.
 * Read-only against the remote except for the query itself.
 */
export async function reconcileGitHubPrDelivery(
	options: {
		service: ProjectService;
	} & ReconcileGitHubPrDeliveryOptions,
): Promise<DeliveryOutboxEntry> {
	const transport = options.transport ?? createGitHubPrHttpTransport({});
	return options.service.reconcileRemoteDelivery({
		commandId: options.commandId,
		actor: options.actor,
		outboxId: options.outboxId,
		transport,
	});
}
