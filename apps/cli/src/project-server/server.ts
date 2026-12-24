import { existsSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { ArtifactStore, ProjectService } from "@engineering-runtime/runtime";
import { createPreviewListener } from "./preview.ts";
import { dispatchProjectRequest, type RouteContext } from "./routes.ts";
import { SessionManager } from "./session.ts";

/**
 * Loopback-only authenticated project server (Plan 10.5).
 *
 * `engineering-runtime project serve` binds ONLY to an explicit loopback
 * address, opens the chosen local runtime database, and prints a one-time
 * launch code. There is no remote-access flag in this release.
 */

export interface ProjectServerOptions {
	databasePath: string;
	actor: string;
	artifactDir?: string;
	workbenchDir?: string;
	port?: number;
	sessionTtlMs?: number;
	handshakeTtlMs?: number;
	onLog?: (line: string) => void;
}

export interface ProjectServer {
	port: number;
	host: string;
	hostPort: string;
	origin: string;
	previewPort: number;
	previewOrigin: string;
	handshakeCode: string;
	close(): Promise<void>;
}

function isLoopbackAddress(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1";
}

/** Start the authenticated loopback listener over a local runtime database. */
export async function createProjectServer(options: ProjectServerOptions): Promise<ProjectServer> {
	if (!options.databasePath || !options.databasePath.trim()) {
		throw new Error("createProjectServer requires a databasePath");
	}
	if (!options.actor || !options.actor.trim()) {
		throw new Error("createProjectServer requires an actor identity");
	}
	const databasePath = options.databasePath.trim();
	const actor = options.actor.trim();
	const parent = dirname(databasePath);
	if (!existsSync(parent)) {
		mkdirSync(parent, { recursive: true });
	}
	const artifactDir = options.artifactDir ?? join(parent, "artifacts");
	if (!existsSync(artifactDir)) {
		mkdirSync(artifactDir, { recursive: true });
	}

	const log = options.onLog ?? ((): void => {});
	const sessions = new SessionManager({
		actor,
		...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
		...(options.handshakeTtlMs !== undefined ? { handshakeTtlMs: options.handshakeTtlMs } : {}),
	});
	const service = await ProjectService.open(databasePath);
	const artifacts = new ArtifactStore(artifactDir);
	const handshakeCode = sessions.issueHandshake();

	let ctx: RouteContext | undefined;
	const server: Server = createServer((req, res) => {
		if (!ctx) {
			res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: "server starting" }));
			return;
		}
		dispatchProjectRequest(req, res, ctx).catch(() => {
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
		service.close();
		sessions.clear();
		throw new Error(`refusing non-loopback bind: ${host}`);
	}
	const hostPort = `${host}:${boundPort}`;
	const origin = `http://${host}:${boundPort}`;
	// Second loopback-bound listener for untrusted previews: its own
	// ephemeral port makes it a separate origin with no session, no cookies,
	// and no command routes. The main app points preview links there.
	let preview: Awaited<ReturnType<typeof createPreviewListener>>;
	try {
		preview = await createPreviewListener({ artifacts, onLog: log });
	} catch (error: unknown) {
		sessions.clear();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		service.close();
		throw error;
	}
	ctx = { service, sessions, artifacts, actor, origin, hostPort, previewOrigin: preview.origin, onLog: log };
	if (options.workbenchDir) {
		ctx.workbenchDir = options.workbenchDir;
	}
	log(`project server listening on ${origin}`);

	let closed = false;
	return {
		port: boundPort,
		host,
		hostPort,
		origin,
		previewPort: preview.port,
		previewOrigin: preview.origin,
		handshakeCode,
		close: async () => {
			if (closed) return;
			closed = true;
			sessions.clear();
			await preview.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			service.close();
			log("project server stopped");
		},
	};
}
