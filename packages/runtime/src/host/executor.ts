import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { ArtifactStore } from "../artifact-store.ts";
import { computeWorkspaceTreeDigest } from "../verification/manifest.ts";
import type {
	VerificationExecutor,
	VerificationRequest,
	VerificationRun,
	VerificationRunStatus,
} from "../verification/types.ts";
import { ExecutionHostClient } from "./client.ts";
import type { HostMountSpec } from "./types.ts";

export interface IsolatedVerificationExecutorOptions {
	client?: ExecutionHostClient;
	artifactStore: ArtifactStore;
	allowNetwork?: boolean;
	/** Host paths visible read-only at the same path inside the sandbox (installed dependencies). */
	readOnlyMounts?: string[];
	signal?: AbortSignal;
}

export class IsolatedVerificationExecutor implements VerificationExecutor {
	private readonly client: ExecutionHostClient;
	private readonly artifactStore: ArtifactStore;
	private readonly allowNetwork: boolean;
	private readonly readOnlyMounts: string[];
	private readonly signal?: AbortSignal;

	constructor(options: IsolatedVerificationExecutorOptions) {
		this.client = options.client ?? new ExecutionHostClient();
		this.artifactStore = options.artifactStore;
		this.allowNetwork = options.allowNetwork ?? false;
		this.readOnlyMounts = options.readOnlyMounts ?? [];
		this.signal = options.signal;
	}

	async executeCheck(request: VerificationRequest): Promise<VerificationRun> {
		const startedAt = new Date().toISOString();
		const candidateRoot = request.candidateRoot ?? request.workingDirectory;

		// 1. Capture candidate digest before execution
		const candidateDigestBefore = await computeWorkspaceTreeDigest(candidateRoot);

		// 2. Prepare isolated scratch directory
		const scratchDir = mkdtempSync(join(tmpdir(), "eng-isolated-scratch-"));

		let stdoutBuf = "";
		let stderrBuf = "";

		try {
			// Mount candidate directory as read-only, scratch as read-write
			const mounts: HostMountSpec[] = [
				{
					host_path: candidateRoot,
					guest_path: "/workspace",
					mode: "ro",
				},
				{
					host_path: scratchDir,
					guest_path: "/scratch",
					mode: "rw",
				},
				...this.readOnlyMounts.map((path): HostMountSpec => ({ host_path: path, guest_path: path, mode: "ro" })),
			];
			const checkDirectory = relative(candidateRoot, request.workingDirectory).split(sep).join("/");
			if (checkDirectory === ".." || checkDirectory.startsWith("../")) {
				throw new Error(`Check directory '${request.workingDirectory}' is outside '${candidateRoot}'`);
			}

			const terminal = await this.client.execute(
				{
					request_id: request.requestId ?? randomUUID(),
					task_id: request.taskId,
					attempt: request.attempt,
					authority_digest: request.authority,
					argv: [request.command, ...request.args],
					cwd: checkDirectory ? `/workspace/${checkDirectory}` : "/workspace",
					env: {
						...request.environmentDescriptor,
						TMPDIR: "/scratch",
						HOME: "/scratch",
					},
					mounts,
					limits: {
						timeout_ms: request.timeoutMs || 30000,
						max_output_bytes: 10 * 1024 * 1024,
						allow_network: this.allowNetwork,
					},
				},
				(stream, chunk) => {
					if (stream === "stdout") stdoutBuf += chunk;
					else if (stream === "stderr") stderrBuf += chunk;
				},
				this.signal,
			);

			const completedAt = new Date().toISOString();

			// 3. Capture candidate digest after execution (proves candidate was untouched)
			const candidateDigestAfter = await computeWorkspaceTreeDigest(candidateRoot);

			// 4. Save artifacts
			let stdoutArtifactHash: string | null = null;
			let stderrArtifactHash: string | null = null;

			if (stdoutBuf.length > 0) {
				const stdoutArt = this.artifactStore.putText(stdoutBuf, "text/plain");
				stdoutArtifactHash = stdoutArt.sha256;
			}

			if (stderrBuf.length > 0) {
				const stderrArt = this.artifactStore.putText(stderrBuf, "text/plain");
				stderrArtifactHash = stderrArt.sha256;
			}

			// 5. Determine run status
			let status: VerificationRunStatus = "failed";
			if (terminal.error?.includes("timed out")) {
				status = "timeout";
			} else if (terminal.error?.includes("cancelled")) {
				status = "cancelled";
			} else if (terminal.error || (terminal.exit_code === 1 && stderrBuf.startsWith("bwrap: "))) {
				// The sandbox or the command never started: that says nothing about the candidate.
				status = "inconclusive";
			} else if (terminal.exit_code === 0) {
				status = "passed";
			} else {
				status = "failed";
			}

			const run: VerificationRun = {
				runId: randomUUID(),
				request,
				status,
				exitCode: status === "inconclusive" ? null : terminal.exit_code,
				signal: terminal.signal,
				stdoutArtifactHash,
				stderrArtifactHash,
				candidateDigestBefore,
				candidateDigestAfter,
				startedAt,
				completedAt,
				producerIdentity: "host:enforced-isolation",
				supervised: true,
			};

			return run;
		} finally {
			// Clean up scratch dir
			try {
				rmSync(scratchDir, { recursive: true, force: true });
			} catch {}
		}
	}
}
