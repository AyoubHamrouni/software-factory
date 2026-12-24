import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExecutionHostClient } from "../host/client.ts";
import type { HostMountSpec } from "../host/types.ts";
import {
	validateHandoffPackage,
	validateWorkerTrust,
	type WorkerArtifactItem,
	type WorkerClient,
	type WorkerExecutionLimits,
	type WorkerExecutionOptions,
	type WorkerHandoffPackage,
	type WorkerResultPackage,
} from "./protocol.ts";

export const DEFAULT_MAX_OUTPUT_BYTES = 1048576; // 1MB

export const DEFAULT_ALLOWED_AMBIENT_ENV_KEYS = ["PATH", "HOME", "USER", "TMPDIR", "LANG", "TERM", "SHELL"] as const;

export function buildIsolatedEnv(
	ambient: Record<string, string | undefined> = process.env,
	explicitEnv: Record<string, string> = {},
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of DEFAULT_ALLOWED_AMBIENT_ENV_KEYS) {
		const val = ambient[key];
		if (val !== undefined) {
			env[key] = val;
		}
	}
	if (!env.PATH) {
		env.PATH = "/usr/local/bin:/usr/bin:/bin";
	}
	env.NODE_ENV = "production";
	for (const [k, v] of Object.entries(explicitEnv)) {
		if (v !== undefined) {
			env[k] = v;
		}
	}
	return env;
}

export interface ExternalExecutorLimits extends WorkerExecutionLimits {
	maxOutputBytes?: number;
}

export interface ExternalExecutorAdapterOptions {
	cliBinary: string;
	workingDirectory?: string;
	args?: string[];
	env?: Record<string, string>;
	limits?: ExternalExecutorLimits;
	executionHost?: ExecutionHostClient;
}

export interface ExternalExecutorExecutionOptions extends WorkerExecutionOptions {
	limits?: ExternalExecutorLimits;
	executionHost?: ExecutionHostClient;
	env?: Record<string, string>;
}

export interface ExternalExecutorUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	totalTokens: number | null;
	costUsd: number | null;
	durationMs: number | null;
}

export interface ExternalParsedEvent {
	type?: string;
	[key: string]: unknown;
}

export interface UnparsedEvent {
	type: "unparsed";
	raw: string;
}

export type ExternalOutputEvent = ExternalParsedEvent | UnparsedEvent;

export interface ExternalExecutorOutputMetadata {
	exitCode: number | null;
	signal: string | null;
	rawStdoutLength: number;
	rawStderrLength: number;
	truncated: boolean;
	truncatedBytes: number;
	events: ExternalOutputEvent[];
	usage: ExternalExecutorUsage;
}

export function parseNdjsonEvents(rawOutput: string): {
	events: ExternalOutputEvent[];
	usage: ExternalExecutorUsage;
} {
	const events: ExternalOutputEvent[] = [];
	const usage: ExternalExecutorUsage = {
		inputTokens: null,
		outputTokens: null,
		totalTokens: null,
		costUsd: null,
		durationMs: null,
	};

	const lines = rawOutput.split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;

		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "object" && parsed !== null) {
				events.push(parsed as ExternalParsedEvent);
				extractUsageFromEvent(parsed as Record<string, unknown>, usage);
			} else {
				events.push({ type: "primitive", value: parsed } as ExternalParsedEvent);
			}
		} catch {
			events.push({ type: "unparsed", raw: trimmed });
		}
	}

	return { events, usage };
}

function extractUsageFromEvent(event: Record<string, unknown>, usage: ExternalExecutorUsage): void {
	const part = typeof event.part === "object" && event.part !== null ? (event.part as Record<string, unknown>) : null;
	const target =
		typeof event.usage === "object" && event.usage !== null
			? (event.usage as Record<string, unknown>)
			: typeof event.telemetry === "object" && event.telemetry !== null
				? (event.telemetry as Record<string, unknown>)
				: typeof part?.tokens === "object" && part.tokens !== null
					? (part.tokens as Record<string, unknown>)
					: typeof event.tokens === "object" && event.tokens !== null
						? (event.tokens as Record<string, unknown>)
						: (part ?? event);

	const num = (v: unknown): number | null => (typeof v === "number" && !Number.isNaN(v) ? v : null);

	const inTok = num(
		target.inputTokens ?? target.input_tokens ?? target.promptTokens ?? target.prompt_tokens ?? target.input,
	);
	if (inTok !== null) {
		usage.inputTokens = (usage.inputTokens ?? 0) + inTok;
	}

	const outTok = num(
		target.outputTokens ??
			target.output_tokens ??
			target.completionTokens ??
			target.completion_tokens ??
			target.output,
	);
	if (outTok !== null) {
		usage.outputTokens = (usage.outputTokens ?? 0) + outTok;
	}

	const totTok = num(target.totalTokens ?? target.total_tokens ?? target.total);
	if (totTok !== null) {
		usage.totalTokens = (usage.totalTokens ?? 0) + totTok;
	}

	const cost = num(
		target.costUsd ?? target.cost_usd ?? target.cost ?? target.totalCost ?? target.total_cost ?? part?.cost,
	);
	if (cost !== null) {
		usage.costUsd = (usage.costUsd ?? 0) + cost;
	}

	const dur = num(target.durationMs ?? target.duration_ms ?? target.duration);
	if (dur !== null) {
		usage.durationMs = (usage.durationMs ?? 0) + dur;
	}
}

export interface CliProbeResult {
	available: boolean;
	binaryPath: string;
	version: string | null;
	error?: string;
}

export async function probeCliCapabilities(cliBinary: string): Promise<CliProbeResult> {
	if (cliBinary.includes("/") || cliBinary.includes("\\")) {
		if (!existsSync(cliBinary)) {
			return {
				available: false,
				binaryPath: cliBinary,
				version: null,
				error: `External executor CLI binary not found: ${cliBinary}`,
			};
		}
	}

	return new Promise<CliProbeResult>((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;

		const child = spawn(cliBinary, ["--version"], {
			stdio: ["ignore", "pipe", "pipe"],
			env: buildIsolatedEnv(),
		});

		const timeout = setTimeout(() => {
			if (!settled) {
				settled = true;
				try {
					child.kill("SIGKILL");
				} catch {}
				resolve({
					available: false,
					binaryPath: cliBinary,
					version: null,
					error: "Timed out probing CLI version",
				});
			}
		}, 5000);

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});

		child.on("error", (err) => {
			clearTimeout(timeout);
			if (!settled) {
				settled = true;
				resolve({
					available: false,
					binaryPath: cliBinary,
					version: null,
					error: err.message,
				});
			}
		});

		child.on("close", (code) => {
			clearTimeout(timeout);
			if (!settled) {
				settled = true;
				if (code === 0) {
					const versionRaw = (stdout || stderr).trim();
					resolve({
						available: true,
						binaryPath: cliBinary,
						version: versionRaw.length > 0 ? versionRaw : null,
					});
				} else {
					resolve({
						available: false,
						binaryPath: cliBinary,
						version: null,
						error: `CLI exited with code ${code}: ${stderr.trim()}`,
					});
				}
			}
		});
	});
}

export class ExternalExecutorAdapter implements WorkerClient {
	private readonly cliBinary: string;
	private readonly defaultWorkingDir?: string;
	private readonly extraArgs: string[];
	private readonly extraEnv: Record<string, string>;
	private readonly defaultLimits?: ExternalExecutorLimits;
	private readonly defaultExecutionHost?: ExecutionHostClient;

	constructor(options: ExternalExecutorAdapterOptions) {
		this.cliBinary = options.cliBinary;
		this.defaultWorkingDir = options.workingDirectory;
		this.extraArgs = options.args ?? [];
		this.extraEnv = options.env ?? {};
		this.defaultLimits = options.limits;
		this.defaultExecutionHost = options.executionHost;
	}

	async probeCapabilities(): Promise<CliProbeResult> {
		return probeCliCapabilities(this.cliBinary);
	}

	async execute(
		rawHandoff: WorkerHandoffPackage,
		options?: ExternalExecutorExecutionOptions,
	): Promise<WorkerResultPackage> {
		const handoff = validateHandoffPackage(rawHandoff);

		// Validate monotonic authority containment
		if (handoff.contract.authority) {
			validateWorkerTrust(handoff);
		}

		if (!existsSync(this.cliBinary)) {
			return {
				subtaskId: handoff.taskId,
				status: "failed",
				artifacts: [],
				verifications: [],
				reason: `External executor CLI binary not found: ${this.cliBinary}`,
			};
		}

		const workingDir = this.defaultWorkingDir ?? process.cwd();
		const maxOutputBytes =
			options?.limits?.maxOutputBytes ?? this.defaultLimits?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
		const executionHost = options?.executionHost ?? this.defaultExecutionHost;

		const isolatedEnv = buildIsolatedEnv(process.env, {
			...this.extraEnv,
			...(options?.env ?? {}),
		});

		// Compile prompt from task objective and contract
		const promptLines = [`Task ID: ${handoff.taskId}`, `Objective: ${handoff.snapshot.objective}`];

		if (handoff.contract.expectedEvidence && handoff.contract.expectedEvidence.length > 0) {
			promptLines.push("Expected Evidence:");
			for (const e of handoff.contract.expectedEvidence) {
				promptLines.push(`- ${e}`);
			}
		}

		const compiledPrompt = promptLines.join("\n");

		// Build invocation arguments: non-interactive, pure mode
		const cmdArgs = [...this.extraArgs, "run", "--pure", "--format", "json", "--dir", workingDir, compiledPrompt];

		const abortController = new AbortController();
		let timedOut = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				abortController.abort(new Error(`External executor timed out after ${options.timeoutMs}ms`));
			}, options.timeoutMs);
		}

		if (options?.signal) {
			if (options.signal.aborted) {
				abortController.abort(options.signal.reason);
			} else {
				options.signal.addEventListener("abort", () => abortController.abort(options.signal?.reason), {
					once: true,
				});
			}
		}

		if (abortController.signal.aborted) {
			if (timeoutHandle) clearTimeout(timeoutHandle);
			return {
				subtaskId: handoff.taskId,
				status: "aborted",
				artifacts: [],
				verifications: [],
				reason: timedOut ? "Execution timed out" : "Execution aborted before spawn",
			};
		}

		let stdoutData = "";
		let stderrData = "";
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let truncated = false;
		let truncatedBytes = 0;

		const appendBuffer = (chunk: Buffer, stream: "stdout" | "stderr") => {
			const chunkBytes = chunk.length;
			const currentBytes = stream === "stdout" ? stdoutBytes : stderrBytes;

			if (currentBytes + chunkBytes <= maxOutputBytes) {
				if (stream === "stdout") {
					stdoutData += chunk.toString("utf8");
					stdoutBytes += chunkBytes;
				} else {
					stderrData += chunk.toString("utf8");
					stderrBytes += chunkBytes;
				}
			} else if (currentBytes < maxOutputBytes) {
				const allowedBytes = maxOutputBytes - currentBytes;
				const slice = chunk.subarray(0, allowedBytes).toString("utf8");
				if (stream === "stdout") {
					stdoutData += slice;
					stdoutBytes = maxOutputBytes;
				} else {
					stderrData += slice;
					stderrBytes = maxOutputBytes;
				}
				truncated = true;
				truncatedBytes += chunkBytes - allowedBytes;
			} else {
				truncated = true;
				truncatedBytes += chunkBytes;
			}
		};

		const appendChunk = (chunkStr: string, stream: "stdout" | "stderr") => {
			const chunkBytes = Buffer.byteLength(chunkStr, "utf8");
			const currentBytes = stream === "stdout" ? stdoutBytes : stderrBytes;

			if (currentBytes + chunkBytes <= maxOutputBytes) {
				if (stream === "stdout") {
					stdoutData += chunkStr;
					stdoutBytes += chunkBytes;
				} else {
					stderrData += chunkStr;
					stderrBytes += chunkBytes;
				}
			} else if (currentBytes < maxOutputBytes) {
				const allowedBytes = maxOutputBytes - currentBytes;
				const buf = Buffer.from(chunkStr, "utf8");
				const slice = buf.subarray(0, allowedBytes).toString("utf8");
				if (stream === "stdout") {
					stdoutData += slice;
					stdoutBytes = maxOutputBytes;
				} else {
					stderrData += slice;
					stderrBytes = maxOutputBytes;
				}
				truncated = true;
				truncatedBytes += chunkBytes - allowedBytes;
			} else {
				truncated = true;
				truncatedBytes += chunkBytes;
			}
		};

		if (executionHost) {
			const requestId = randomUUID();
			const authorityDigest =
				(handoff.contract.authority as { digest?: string })?.digest ?? `auth-${handoff.taskId}`;

			const mounts: HostMountSpec[] = [
				{
					host_path: workingDir,
					guest_path: workingDir,
					mode: "rw",
				},
			];

			try {
				const terminal = await executionHost.execute(
					{
						request_id: requestId,
						task_id: handoff.taskId,
						attempt: 1,
						authority_digest: authorityDigest,
						argv: [this.cliBinary, ...cmdArgs],
						cwd: workingDir,
						env: isolatedEnv,
						mounts,
						limits: {
							timeout_ms: options?.timeoutMs ?? 30000,
							max_output_bytes: maxOutputBytes,
							allow_network: false,
						},
					},
					(stream, chunk) => {
						appendChunk(chunk, stream);
					},
					abortController.signal,
				);

				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (terminal.output_truncated) {
					truncated = true;
				}

				if (
					abortController.signal.aborted ||
					terminal.error?.includes("timed out") ||
					terminal.error?.includes("cancelled")
				) {
					const artifacts: WorkerArtifactItem[] = [];
					if (stdoutData.length > 0) {
						artifacts.push({
							id: `artifact-${handoff.taskId}-stdout`,
							content: stdoutData,
							mediaType: "text/plain",
						});
					}
					const { events, usage } = parseNdjsonEvents(stdoutData);
					const outputMetadata: ExternalExecutorOutputMetadata = {
						exitCode: terminal.exit_code,
						signal: terminal.signal,
						rawStdoutLength: stdoutData.length,
						rawStderrLength: stderrData.length,
						truncated,
						truncatedBytes,
						events,
						usage,
					};
					return {
						subtaskId: handoff.taskId,
						status: "aborted",
						artifacts,
						verifications: [],
						reason: timedOut
							? `External executor timed out after ${options?.timeoutMs}ms`
							: (terminal.error ?? "Execution aborted"),
						output: outputMetadata,
					};
				}

				const artifacts: WorkerArtifactItem[] = [];
				if (stdoutData.length > 0) {
					artifacts.push({
						id: `artifact-${handoff.taskId}-stdout`,
						content: stdoutData,
						mediaType: "text/plain",
					});
				}

				const { events, usage } = parseNdjsonEvents(stdoutData);
				const outputMetadata: ExternalExecutorOutputMetadata = {
					exitCode: terminal.exit_code,
					signal: terminal.signal,
					rawStdoutLength: stdoutData.length,
					rawStderrLength: stderrData.length,
					truncated,
					truncatedBytes,
					events,
					usage,
				};

				if (terminal.exit_code === 0) {
					return {
						subtaskId: handoff.taskId,
						status: "completed",
						artifacts,
						verifications: [],
						output: outputMetadata,
					};
				}

				return {
					subtaskId: handoff.taskId,
					status: "failed",
					artifacts,
					verifications: [],
					reason: terminal.error
						? `Execution host error: ${terminal.error}`
						: `External executor exited with code ${terminal.exit_code} (signal: ${terminal.signal}). Stderr: ${stderrData.slice(
								0,
								500,
							)}`,
					output: outputMetadata,
				};
			} catch (err: unknown) {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				const message = err instanceof Error ? err.message : String(err);
				return {
					subtaskId: handoff.taskId,
					status: "failed",
					artifacts: [],
					verifications: [],
					reason: `Execution host client error: ${message}`,
				};
			}
		}

		return new Promise<WorkerResultPackage>((resolve) => {
			let resolved = false;

			const child = spawn(this.cliBinary, cmdArgs, {
				cwd: workingDir,
				env: isolatedEnv,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});

			child.stdout.on("data", (chunk: Buffer) => {
				appendBuffer(chunk, "stdout");
			});

			child.stderr.on("data", (chunk: Buffer) => {
				appendBuffer(chunk, "stderr");
			});

			const finish = (exitCode: number | null, signal: string | null) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (resolved) return;
				resolved = true;

				if (abortController.signal.aborted) {
					const artifacts: WorkerArtifactItem[] = [];
					if (stdoutData.length > 0) {
						artifacts.push({
							id: `artifact-${handoff.taskId}-stdout`,
							content: stdoutData,
							mediaType: "text/plain",
						});
					}
					const { events, usage } = parseNdjsonEvents(stdoutData);
					const outputMetadata: ExternalExecutorOutputMetadata = {
						exitCode,
						signal,
						rawStdoutLength: stdoutData.length,
						rawStderrLength: stderrData.length,
						truncated,
						truncatedBytes,
						events,
						usage,
					};
					resolve({
						subtaskId: handoff.taskId,
						status: "aborted",
						artifacts,
						verifications: [],
						reason: timedOut
							? `External executor timed out after ${options?.timeoutMs}ms`
							: "Execution aborted by parent signal",
						output: outputMetadata,
					});
					return;
				}

				const artifacts: WorkerArtifactItem[] = [];
				if (stdoutData.length > 0) {
					artifacts.push({
						id: `artifact-${handoff.taskId}-stdout`,
						content: stdoutData,
						mediaType: "text/plain",
					});
				}

				const { events, usage } = parseNdjsonEvents(stdoutData);
				const outputMetadata: ExternalExecutorOutputMetadata = {
					exitCode,
					signal,
					rawStdoutLength: stdoutData.length,
					rawStderrLength: stderrData.length,
					truncated,
					truncatedBytes,
					events,
					usage,
				};

				if (exitCode === 0) {
					resolve({
						subtaskId: handoff.taskId,
						status: "completed",
						artifacts,
						verifications: [],
						output: outputMetadata,
					});
				} else {
					resolve({
						subtaskId: handoff.taskId,
						status: "failed",
						artifacts,
						verifications: [],
						reason: `External executor exited with code ${exitCode} (signal: ${signal}). Stderr: ${stderrData.slice(
							0,
							500,
						)}`,
						output: outputMetadata,
					});
				}
			};

			const onAbort = () => {
				try {
					if (child.pid && process.platform !== "win32") {
						try {
							process.kill(-child.pid, "SIGTERM");
						} catch {}
						setTimeout(() => {
							try {
								if (child.pid) process.kill(-child.pid, "SIGKILL");
							} catch {}
						}, 100);
					} else {
						child.kill("SIGTERM");
						setTimeout(() => {
							try {
								child.kill("SIGKILL");
							} catch {}
						}, 100);
					}
					child.stdout?.destroy();
					child.stderr?.destroy();
					// Ensure we don't hang if stdio is held
					setTimeout(() => {
						finish(null, "SIGKILL");
					}, 200);
				} catch {}
			};

			abortController.signal.addEventListener("abort", onAbort, { once: true });

			child.on("close", (exitCode, signal) => {
				finish(exitCode, signal);
			});

			child.on("exit", (exitCode, signal) => {
				finish(exitCode, signal);
			});

			child.on("error", (err) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				resolve({
					subtaskId: handoff.taskId,
					status: "failed",
					artifacts: [],
					verifications: [],
					reason: `Spawn error: ${err.message}`,
				});
			});
		});
	}
}
