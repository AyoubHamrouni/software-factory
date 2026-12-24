/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 * - Admitted execution path under ExecutionGateway and CapabilityPolicy
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import type {
	EngineeringRuntimeSession,
	ExecutionGateway,
	ExecutionRequest,
	TaskRunDecision,
	ToolExecutor,
} from "@engineering-runtime/runtime";
import { stripAnsi } from "../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { DEFAULT_MAX_BYTES, truncateTail } from "./tools/truncate.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
}

export interface AdmittedBashOptions extends BashExecutorOptions {
	gateway?: ExecutionGateway;
	taskId?: string;
	runId?: string;
	workspaceRoot?: string;
	timeoutMs?: number;
	runtimeSession?: EngineeringRuntimeSession;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold) */
	fullOutputPath?: string;
}

// ============================================================================
// Path Validation Helpers
// ============================================================================

export function isPathWithin(targetPath: string, rootDir: string): boolean {
	const resolvedTarget = path.resolve(rootDir, targetPath);
	const resolvedRoot = path.resolve(rootDir);

	if (resolvedTarget === resolvedRoot) {
		return true;
	}

	const relative = path.relative(resolvedRoot, resolvedTarget);
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function splitCommandSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;

	for (let i = 0; i < command.length; i++) {
		const char = command[i];

		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}

		if (char === "\\" && !inSingle) {
			escaped = true;
			current += char;
			continue;
		}

		if (char === "'" && !inDouble) {
			inSingle = !inSingle;
			current += char;
			continue;
		}

		if (char === '"' && !inSingle) {
			inDouble = !inDouble;
			current += char;
			continue;
		}

		if (!inSingle && !inDouble) {
			if (char === ";" || char === "\n") {
				segments.push(current);
				current = "";
				continue;
			}
			if (char === "&") {
				if (command[i + 1] === "&") {
					segments.push(current);
					current = "";
					i++;
					continue;
				}
				segments.push(current);
				current = "";
				continue;
			}
			if (char === "|") {
				if (command[i + 1] === "|") {
					segments.push(current);
					current = "";
					i++;
					continue;
				}
				segments.push(current);
				current = "";
				continue;
			}
		}

		current += char;
	}

	if (current.trim()) {
		segments.push(current);
	}

	return segments.map((s) => s.trim()).filter(Boolean);
}

export function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;

	for (let i = 0; i < segment.length; i++) {
		const char = segment[i];

		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}

		if (char === "\\" && !inSingle) {
			escaped = true;
			current += char;
			continue;
		}

		if (char === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}

		if (char === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}

		if (!inSingle && !inDouble && /\s/.test(char)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}

		if (!inSingle && !inDouble && (char === ">" || char === "<")) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			while (i + 1 < segment.length && (segment[i + 1] === ">" || segment[i + 1] === "&")) {
				i++;
			}
			continue;
		}

		current += char;
	}

	if (current.length > 0) {
		tokens.push(current);
	}

	return tokens;
}

export function validateCommandPaths(command: string, cwd: string, workspaceRoot: string): void {
	if (!isPathWithin(cwd, workspaceRoot)) {
		throw new Error(`Execution denied: working directory '${cwd}' is outside workspace root '${workspaceRoot}'`);
	}

	const segments = splitCommandSegments(command);
	for (const segment of segments) {
		const tokens = tokenizeSegment(segment);
		if (tokens.length === 0) continue;

		const commandName = tokens[0];
		if (commandName === "cd") {
			if (tokens.length === 1) {
				const target = process.env.HOME || "/";
				if (!isPathWithin(target, workspaceRoot)) {
					throw new Error(`Execution denied: path 'cd' escapes workspace root '${workspaceRoot}'`);
				}
			} else {
				const target = tokens[1];
				const resolved = path.resolve(cwd, target);
				if (!isPathWithin(resolved, workspaceRoot)) {
					throw new Error(`Execution denied: path '${target}' escapes workspace root '${workspaceRoot}'`);
				}
			}
		}

		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			let checkValue = token;
			if (token.startsWith("--") && token.includes("=")) {
				checkValue = token.split("=", 2)[1];
			}

			if (/(^|[/\\])\.\.([/\\]|$)/.test(checkValue)) {
				const resolved = path.resolve(cwd, checkValue);
				if (!isPathWithin(resolved, workspaceRoot)) {
					throw new Error(`Execution denied: path '${token}' escapes workspace root '${workspaceRoot}'`);
				}
			}

			if (i > 0 && checkValue.startsWith("/") && !checkValue.startsWith("/dev/")) {
				const resolved = path.resolve(checkValue);
				if (!isPathWithin(resolved, workspaceRoot)) {
					throw new Error(`Execution denied: path '${token}' escapes workspace root '${workspaceRoot}'`);
				}
			}

			if (checkValue.startsWith("~/") || checkValue === "~") {
				const resolved = path.resolve(process.env.HOME || "/", checkValue.replace(/^~(?:\/|$)/, ""));
				if (!isPathWithin(resolved, workspaceRoot)) {
					throw new Error(`Execution denied: path '${token}' escapes workspace root '${workspaceRoot}'`);
				}
			}
		}
	}
}

// ============================================================================
// Implementation
// ============================================================================

async function executeRawBash(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: AdmittedBashOptions,
): Promise<BashResult> {
	const outputChunks: string[] = [];
	let outputBytes = 0;
	const maxOutputBytes = DEFAULT_MAX_BYTES * 2;

	let tempFilePath: string | undefined;
	let tempFileStream: WriteStream | undefined;
	let totalBytes = 0;

	const ensureTempFile = () => {
		if (tempFilePath) {
			return;
		}
		const id = randomBytes(8).toString("hex");
		tempFilePath = join(tmpdir(), `engineering-runtime-bash-${id}.log`);
		tempFileStream = createWriteStream(tempFilePath);
		for (const chunk of outputChunks) {
			tempFileStream.write(chunk);
		}
	};

	const decoder = new TextDecoder();

	const onData = (data: Buffer) => {
		totalBytes += data.length;

		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(decoder.decode(data, { stream: true }))).replace(/\r/g, "");

		// Start writing to temp file if exceeds threshold
		if (totalBytes > DEFAULT_MAX_BYTES) {
			ensureTempFile();
		}

		if (tempFileStream) {
			tempFileStream.write(text);
		}

		// Keep rolling buffer
		outputChunks.push(text);
		outputBytes += text.length;
		while (outputBytes > maxOutputBytes && outputChunks.length > 1) {
			const removed = outputChunks.shift()!;
			outputBytes -= removed.length;
		}

		// Stream to callback
		if (options?.onChunk) {
			options.onChunk(text);
		}
	};

	let timedOut = false;
	let timeoutHandle: NodeJS.Timeout | undefined;
	const internalAbortController = new AbortController();

	if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
		timeoutHandle = setTimeout(() => {
			timedOut = true;
			internalAbortController.abort();
		}, options.timeoutMs);
	}

	const onUserAbort = () => {
		internalAbortController.abort();
	};

	if (options?.signal) {
		if (options.signal.aborted) {
			internalAbortController.abort();
		} else {
			options.signal.addEventListener("abort", onUserAbort, { once: true });
		}
	}

	const recordCancellation = (isTimeout: boolean) => {
		if (options?.runtimeSession) {
			const runId = options.runId ?? `run-${randomBytes(6).toString("hex")}`;
			const decisionId = `run-decision:${runId}:${isTimeout ? "timeout" : "cancellation"}`;
			try {
				const decision: TaskRunDecision = {
					id: decisionId,
					runId,
					kind: "cancellation",
					decision: "cancelled",
					reason: isTimeout ? `Command timed out after ${options.timeoutMs}ms` : "Command was cancelled",
					source: {
						command,
						cwd,
						timedOut: isTimeout,
						...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
					},
				};
				options.runtimeSession.recordRunDecision(decision);
			} catch {
				// Defer or ignore if recording fails
			}
		}
	};

	try {
		const result = await operations.exec(command, cwd, {
			onData,
			signal: internalAbortController.signal,
		});

		const fullOutput = outputChunks.join("");
		const truncationResult = truncateTail(fullOutput);
		if (truncationResult.truncated) {
			ensureTempFile();
		}
		if (tempFileStream) {
			tempFileStream.end();
		}
		const cancelled = timedOut || (options?.signal?.aborted ?? false) || internalAbortController.signal.aborted;
		if (cancelled) {
			recordCancellation(timedOut);
		}

		return {
			output: truncationResult.truncated ? truncationResult.content : fullOutput,
			exitCode: cancelled ? undefined : (result.exitCode ?? undefined),
			cancelled,
			truncated: truncationResult.truncated,
			fullOutputPath: tempFilePath,
		};
	} catch (err) {
		const cancelled = timedOut || (options?.signal?.aborted ?? false) || internalAbortController.signal.aborted;
		if (cancelled) {
			const fullOutput = outputChunks.join("");
			const truncationResult = truncateTail(fullOutput);
			if (truncationResult.truncated) {
				ensureTempFile();
			}
			if (tempFileStream) {
				tempFileStream.end();
			}
			recordCancellation(timedOut);
			return {
				output: truncationResult.truncated ? truncationResult.content : fullOutput,
				exitCode: undefined,
				cancelled: true,
				truncated: truncationResult.truncated,
				fullOutputPath: tempFilePath,
			};
		}

		if (tempFileStream) {
			tempFileStream.end();
		}

		throw err;
	} finally {
		if (timeoutHandle) {
			clearTimeout(timeoutHandle);
		}
		if (options?.signal) {
			options.signal.removeEventListener("abort", onUserAbort);
		}
	}
}

/**
 * Execute a bash command using custom BashOperations, optionally admitted
 * under ExecutionGateway and CapabilityPolicy.
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: AdmittedBashOptions,
): Promise<BashResult> {
	if (options?.gateway) {
		const executor: ToolExecutor<{ command: string; path: string }, BashResult> = {
			execute: async () => {
				if (options.workspaceRoot) {
					validateCommandPaths(command, cwd, options.workspaceRoot);
				}
				return executeRawBash(command, cwd, operations, options);
			},
		};

		const request: ExecutionRequest<{ command: string; path: string }> = {
			taskId: options.taskId ?? options.runtimeSession?.taskId ?? options.gateway?.taskId ?? "admitted-bash-task",
			runId: options.runId ?? `run-${randomBytes(6).toString("hex")}`,
			toolCallId: `call-${randomBytes(6).toString("hex")}`,
			toolName: "bash",
			capability: "process.execute",
			input: {
				command,
				path: cwd,
			},
			signal: options.signal,
		};

		const executionResult = await options.gateway.execute(request, executor);
		return executionResult.output;
	}

	return executeRawBash(command, cwd, operations, options);
}

/**
 * Admitted execution path for bash commands under ExecutionGateway and CapabilityPolicy.
 * Falls back safely to standard local execution when no gateway is configured.
 */
export async function executeAdmittedBash(
	command: string,
	cwd: string,
	operationsOrOptions?: BashOperations | AdmittedBashOptions,
	maybeOptions?: AdmittedBashOptions,
): Promise<BashResult> {
	if (operationsOrOptions && typeof (operationsOrOptions as BashOperations).exec === "function") {
		return executeBashWithOperations(command, cwd, operationsOrOptions as BashOperations, maybeOptions);
	}
	return executeBashWithOperations(
		command,
		cwd,
		createLocalBashOperations(),
		operationsOrOptions as AdmittedBashOptions | undefined,
	);
}
