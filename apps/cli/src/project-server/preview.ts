import { createServer, type Server } from "node:http";
import type { ArtifactStore } from "@engineering-runtime/runtime";

/**
 * Separate-origin preview listener (Plan 10.5, controller ruling).
 *
 * Untrusted repository HTML/previews render on their own loopback-bound
 * listener (own ephemeral port = separate origin). This listener serves
 * preview documents ONLY: no owner session, no cookies read or written, no
 * handshake, no command routes, no auth of any kind. A page loaded here
 * holds no ambient authority and cannot reach the main app's routes.
 */

const SHA_HEX = /^[0-9a-f]{64}$/;

export interface PreviewListenerOptions {
	artifacts: ArtifactStore;
	port?: number;
	onLog?: (line: string) => void;
}

export interface PreviewListener {
	port: number;
	host: string;
	hostPort: string;
	origin: string;
	close(): Promise<void>;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function isLoopbackAddress(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1";
}

/** Start the preview-only loopback listener over live artifact storage. */
export async function createPreviewListener(options: PreviewListenerOptions): Promise<PreviewListener> {
	const log = options.onLog ?? ((): void => {});
	const server: Server = createServer((req, res) => {
		void (async (): Promise<void> => {
			const method = (req.method ?? "GET").toUpperCase();
			const url = new URL(req.url ?? "/", "http://loopback");
			// The Cookie header is never read here; no Set-Cookie is ever
			// written. There is no session concept on this listener.
			if (url.pathname !== "/preview") {
				res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "not found" }));
				return;
			}
			if (method !== "GET") {
				res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "method not allowed" }));
				return;
			}
			const ref = url.searchParams.get("ref") ?? "";
			let excerpt = "Preview unavailable — no bound artifact was found for this reference.";
			if (SHA_HEX.test(ref)) {
				try {
					if (options.artifacts.has(ref)) {
						const inspected = await options.artifacts.inspect(ref, { limit: 20 });
						excerpt = inspected.lines.join("\n").slice(0, 4000) || "(empty artifact)";
					}
				} catch {
					excerpt = "Preview unavailable — the referenced artifact could not be read.";
				}
			}
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
				"cache-control": "no-store",
				// Opaque sandbox: no scripts, no same-origin access, so this
				// document can neither run code nor address the main origin.
				"content-security-policy": "sandbox; frame-ancestors 'none'; base-uri 'none'",
			});
			res.end(
				`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Untrusted preview</title></head><body><main><h1>Untrusted preview (sandboxed, separate origin)</h1><pre>${escapeHtml(excerpt)}</pre></main></body></html>`,
			);
		})().catch(() => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			}
			res.end(JSON.stringify({ error: "request failed" }));
		});
	});

	const port = options.port ?? 0;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		// Explicit loopback bind only. There is no host option on purpose.
		server.listen(port, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const host = typeof address === "object" && address !== null ? address.address : "";
	const boundPort = typeof address === "object" && address !== null ? address.port : 0;
	if (!isLoopbackAddress(host) || !boundPort) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		throw new Error(`refusing non-loopback bind: ${host}`);
	}
	const hostPort = `${host}:${boundPort}`;
	const origin = `http://${host}:${boundPort}`;
	log(`preview listener listening on ${origin}`);

	let closed = false;
	return {
		port: boundPort,
		host,
		hostPort,
		origin,
		close: async () => {
			if (closed) return;
			closed = true;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			log("preview listener stopped");
		},
	};
}
