import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	type ArtifactStore,
	computeWorkspaceTreeDigest,
	redactSecretsText,
	type VerificationExecutor,
	type VerificationRequest,
	type VerificationRun,
	type VerificationRunStatus,
} from "@engineering-runtime/runtime";

/**
 * Standard allowlisted environment variable keys passed to supervised check processes.
 * Prevents host credential leaks (API keys, tokens, SSH keys, sentinel secrets).
 */
export const DEFAULT_VERIFIER_ENV_KEYS = [
	"PATH",
	"HOME",
	"TMPDIR",
	"TEMP",
	"TMP",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"NODE",
	"NODE_PATH",
	"TERM",
];

export function buildSupervisedEnv(
	descriptor: Record<string, string> = {},
	allowedKeys: string[] = DEFAULT_VERIFIER_ENV_KEYS,
): NodeJS.ProcessEnv {
	const safeEnv: NodeJS.ProcessEnv = {
		ENGINEERING_RUNTIME_VERIFICATION: "1",
	};
	for (const key of allowedKeys) {
		const val = process.env[key];
		if (val !== undefined) {
			safeEnv[key] = val;
		}
	}
	for (const [k, v] of Object.entries(descriptor)) {
		safeEnv[k] = v;
	}
	return safeEnv;
}

export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		if (process.platform !== "win32") {
			process.kill(-pid, signal);
		} else {
			process.kill(pid, signal);
		}
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Already terminated
		}
	}
}

/**
 * Finds the largest byte offset <= limit in buf that ends on a complete UTF-8 character boundary.
 * Prevents truncating multibyte characters in half.
 */
export function findUtf8Boundary(buf: Buffer, limit: number): number {
	if (limit <= 0) return 0;
	if (limit >= buf.length) return buf.length;

	let i = limit;
	while (i > 0 && (buf[i - 1] & 0xc0) === 0x80) {
		i--;
	}
	if (i > 0) {
		const startByte = buf[i - 1];
		let charLen = 1;
		if ((startByte & 0xe0) === 0xc0) charLen = 2;
		else if ((startByte & 0xf0) === 0xe0) charLen = 3;
		else if ((startByte & 0xf8) === 0xf0) charLen = 4;

		if (i - 1 + charLen > limit) {
			return i - 1;
		}
	}
	return limit;
}

/**
 * Supervised process executor for trusted project verification.
 * Runs check commands in supervised child processes with timeouts, process-tree termination,
 * environment allowlisting, multibyte-safe stream bounds, and secret-redacted artifacts.
 */
export class SupervisedVerificationExecutor implements VerificationExecutor {
	private readonly artifactStore: ArtifactStore;
	private readonly maxOutputBytes: number;

	constructor(artifactStore: ArtifactStore, maxOutputBytes = 2 * 1024 * 1024) {
		this.artifactStore = artifactStore;
		this.maxOutputBytes = maxOutputBytes;
	}

	async executeCheck(request: VerificationRequest, abortSignal?: AbortSignal): Promise<VerificationRun> {
		const startedAt = new Date().toISOString();
		const candidateRoot = resolve(request.candidateRoot || request.workingDirectory);
		const checkCwd = resolve(request.workingDirectory);

		// Path confinement: check cwd must not escape candidate root
		if (!checkCwd.startsWith(`${candidateRoot}/`) && checkCwd !== candidateRoot) {
			return {
				runId: randomUUID(),
				request,
				status: "inconclusive",
				exitCode: null,
				signal: null,
				stdoutArtifactHash: null,
				stderrArtifactHash: null,
				candidateDigestBefore: "unverified",
				candidateDigestAfter: "unverified",
				startedAt,
				completedAt: new Date().toISOString(),
				producerIdentity: "host:supervised-process",
				supervised: true,
			};
		}

		// Reject empty or invalid command
		if (!request.command || typeof request.command !== "string" || !request.command.trim()) {
			return {
				runId: randomUUID(),
				request,
				status: "inconclusive",
				exitCode: null,
				signal: null,
				stdoutArtifactHash: null,
				stderrArtifactHash: null,
				candidateDigestBefore: "unverified",
				candidateDigestAfter: "unverified",
				startedAt,
				completedAt: new Date().toISOString(),
				producerIdentity: "host:supervised-process",
				supervised: true,
			};
		}

		let candidateDigestBefore: string;
		try {
			candidateDigestBefore = computeWorkspaceTreeDigest(candidateRoot);
		} catch {
			candidateDigestBefore = request.candidateTreeDigest;
		}

		let stdout = "";
		let stderr = "";
		let exitCode: number | null = null;
		let signal: string | null = null;
		let status: VerificationRunStatus = "passed";
		let timedOut = false;
		let cancelled = false;

		await new Promise<void>((resolvePromise) => {
			let child: ReturnType<typeof spawn>;
			let timer: NodeJS.Timeout | undefined;
			let cleanupAbort: (() => void) | undefined;

			try {
				const env = buildSupervisedEnv(request.environmentDescriptor);
				child = spawn(request.command, request.args, {
					cwd: checkCwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: process.platform !== "win32",
				});
			} catch (err: unknown) {
				status = "inconclusive";
				stderr = `Spawn error: ${err instanceof Error ? err.message : String(err)}`;
				resolvePromise();
				return;
			}

			if (abortSignal) {
				const onAbort = () => {
					cancelled = true;
					if (timer) clearTimeout(timer);
					if (child.pid) killProcessTree(child.pid, "SIGKILL");
				};
				if (abortSignal.aborted) {
					onAbort();
				} else {
					abortSignal.addEventListener("abort", onAbort, { once: true });
					cleanupAbort = () => abortSignal.removeEventListener("abort", onAbort);
				}
			}

			if (request.timeoutMs > 0) {
				timer = setTimeout(() => {
					timedOut = true;
					if (child.pid) {
						killProcessTree(child.pid, "SIGKILL");
					}
				}, request.timeoutMs);
			}

			const stdoutDecoder = new StringDecoder("utf8");
			let stdoutBytes = 0;
			let stdoutTruncated = false;

			child.stdout?.on("data", (chunk: Buffer) => {
				if (stdoutBytes < this.maxOutputBytes) {
					const remaining = this.maxOutputBytes - stdoutBytes;
					const allowed = findUtf8Boundary(chunk, Math.min(chunk.byteLength, remaining));
					if (allowed > 0) {
						stdout += stdoutDecoder.write(chunk.subarray(0, allowed));
						stdoutBytes += allowed;
					}
					if (chunk.byteLength >= remaining && !stdoutTruncated) {
						stdoutTruncated = true;
						stdout += stdoutDecoder.end();
						stdout += "\n[... stdout truncated by verification supervisor ...]\n";
					}
				}
			});

			const stderrDecoder = new StringDecoder("utf8");
			let stderrBytes = 0;
			let stderrTruncated = false;

			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderrBytes < this.maxOutputBytes) {
					const remaining = this.maxOutputBytes - stderrBytes;
					const allowed = findUtf8Boundary(chunk, Math.min(chunk.byteLength, remaining));
					if (allowed > 0) {
						stderr += stderrDecoder.write(chunk.subarray(0, allowed));
						stderrBytes += allowed;
					}
					if (chunk.byteLength >= remaining && !stderrTruncated) {
						stderrTruncated = true;
						stderr += stderrDecoder.end();
						stderr += "\n[... stderr truncated by verification supervisor ...]\n";
					}
				}
			});

			child.on("error", (err) => {
				if (timer) clearTimeout(timer);
				if (cleanupAbort) cleanupAbort();
				status = "inconclusive";
				stderr += `\nProcess error: ${err.message}`;
				resolvePromise();
			});

			child.on("close", (code, sig) => {
				if (timer) clearTimeout(timer);
				if (cleanupAbort) cleanupAbort();

				if (!stdoutTruncated) {
					stdout += stdoutDecoder.end();
				}
				if (!stderrTruncated) {
					stderr += stderrDecoder.end();
				}

				exitCode = code;
				signal = sig;

				if (timedOut) {
					status = "timeout";
				} else if (cancelled || signal === "SIGINT" || signal === "SIGTERM") {
					status = "cancelled";
				} else if (exitCode === 0) {
					status = "passed";
				} else {
					status = "failed";
				}
				resolvePromise();
			});
		});

		const completedAt = new Date().toISOString();
		let candidateDigestAfter: string;
		try {
			candidateDigestAfter = computeWorkspaceTreeDigest(candidateRoot);
		} catch {
			candidateDigestAfter = candidateDigestBefore;
		}

		// Keep raw sensitive output out of general artifacts via redactSecretsText
		let stdoutArtifactHash: string | null = null;
		if (stdout.trim().length > 0) {
			const sanitizedStdout = redactSecretsText(stdout);
			const ref = this.artifactStore.putText(sanitizedStdout, "text/plain; charset=utf-8");
			stdoutArtifactHash = ref.sha256;
		}

		let stderrArtifactHash: string | null = null;
		if (stderr.trim().length > 0) {
			const sanitizedStderr = redactSecretsText(stderr);
			const ref = this.artifactStore.putText(sanitizedStderr, "text/plain; charset=utf-8");
			stderrArtifactHash = ref.sha256;
		}

		return {
			runId: randomUUID(),
			request,
			status,
			exitCode,
			signal,
			stdoutArtifactHash,
			stderrArtifactHash,
			candidateDigestBefore,
			candidateDigestAfter,
			startedAt,
			completedAt,
			producerIdentity: "host:supervised-process",
			supervised: true,
		};
	}
}
