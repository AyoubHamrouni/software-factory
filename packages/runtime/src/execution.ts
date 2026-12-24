import {
	type Capability,
	type CapabilityDecision,
	type CapabilityGrant,
	type CapabilityPolicy,
	freezeCapabilityGrant,
	type ScopedCapabilityRequest,
} from "./capability-policy.ts";
import { redactSecretsText } from "./project/delivery.ts";
import type { TraceCollector } from "./verification/security/trace.ts";

export interface ExecutionRequest<TInput = unknown> {
	taskId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	capability: Capability;
	input: TInput;
	signal?: AbortSignal;
}

export interface ExecutionResult<TOutput = unknown> {
	output: TOutput;
	decision: CapabilityDecision;
	startedAt: string;
	completedAt: string;
}

export interface ToolExecutor<TInput = unknown, TOutput = unknown> {
	execute(request: ExecutionRequest<TInput>): Promise<TOutput>;
}

export interface ExecutionGatewayOptions {
	traceCollector?: TraceCollector;
}

/**
 * Mandatory admission and audit choke point for runtime-routed tool effects.
 *
 * NOTE ON SECURITY LIMITATIONS:
 * ExecutionGateway and CapabilityPolicy provide deterministic admission filtering,
 * task identity validation, and audit recording. They operate at the application
 * policy level (lexical path checks, command token matching, host allowlists).
 * They do NOT provide kernel/OS-level isolation. Containing arbitrary shell syntax
 * or symlink escapes on disk requires an isolated host execution boundary / sandbox.
 */
export class ExecutionGateway {
	private readonly policy: CapabilityPolicy;
	private readonly grant: CapabilityGrant;
	private readonly traceCollector?: TraceCollector;

	constructor(policy: CapabilityPolicy, grant: CapabilityGrant, options?: ExecutionGatewayOptions) {
		this.policy = policy;
		this.grant = freezeCapabilityGrant(grant);
		this.traceCollector = options?.traceCollector;
	}

	get taskId(): string {
		return this.grant.taskId;
	}

	get capabilityGrant(): CapabilityGrant {
		return this.grant;
	}

	get collector(): TraceCollector | undefined {
		return this.traceCollector;
	}

	async execute<TInput, TOutput>(
		request: ExecutionRequest<TInput>,
		executor: ToolExecutor<TInput, TOutput>,
	): Promise<ExecutionResult<TOutput>> {
		const safeResource = this.extractSafeDescriptor(request);

		if (request.taskId !== this.grant.taskId) {
			const errorMsg = `Execution denied for ${request.toolName}: Request task '${request.taskId}' does not match grant task '${this.grant.taskId}'`;
			this.traceCollector?.record({
				surface: "gateway",
				capability: request.capability,
				resource: safeResource,
				decision: "deny",
				error: errorMsg,
			});
			throw new Error(errorMsg);
		}

		if (request.signal?.aborted) {
			const cancelError = new Error(`Execution cancelled for ${request.toolName}`);
			this.traceCollector?.record({
				surface: "gateway",
				capability: request.capability,
				resource: safeResource,
				decision: "deny",
				error: "Execution cancelled before admission",
			});
			throw cancelError;
		}

		const scopedRequest = this.buildScopedRequest(request);
		const decision = this.policy.evaluate(this.grant, scopedRequest);
		if (!decision.allowed) {
			const errorMsg = `Execution denied for ${request.toolName}: ${decision.reason}`;
			this.traceCollector?.record({
				surface: "gateway",
				capability: request.capability,
				resource: safeResource,
				decision: "deny",
				error: errorMsg,
			});
			throw new Error(errorMsg);
		}

		// Admitted effect: record admission event
		this.traceCollector?.record({
			surface: "gateway",
			capability: request.capability,
			resource: safeResource,
			decision: "allow",
		});

		const startedAt = new Date().toISOString();
		try {
			if (request.signal?.aborted) {
				const cancelError = new Error(`Execution cancelled for ${request.toolName}`);
				this.traceCollector?.record({
					surface: "gateway",
					capability: request.capability,
					resource: safeResource,
					decision: "deny",
					error: "Execution cancelled before execution started",
				});
				throw cancelError;
			}
			const output = await executor.execute(request);
			return { output, decision, startedAt, completedAt: new Date().toISOString() };
		} catch (err: unknown) {
			const isCancelled = request.signal?.aborted;
			this.traceCollector?.record({
				surface: "gateway",
				capability: request.capability,
				resource: safeResource,
				decision: "deny",
				error: isCancelled ? "Execution cancelled" : err instanceof Error ? err.message : String(err),
			});
			throw err;
		}
	}

	private extractSafeDescriptor<TInput>(
		request: ExecutionRequest<TInput>,
		scopedRequest?: ScopedCapabilityRequest,
	): string {
		if (scopedRequest?.path) return redactSecretsText(scopedRequest.path);
		if (scopedRequest?.command) return redactSecretsText(scopedRequest.command);
		if (scopedRequest?.host) return redactSecretsText(scopedRequest.host);

		let descriptor = "";
		if (typeof request.input === "string") {
			descriptor = request.input;
		} else if (request.input && typeof request.input === "object") {
			const obj = request.input as Record<string, unknown>;
			const candidate =
				obj.path ??
				obj.targetPath ??
				obj.filePath ??
				obj.file ??
				obj.TargetFile ??
				obj.AbsolutePath ??
				obj.file_path ??
				obj.target_path ??
				obj.command ??
				obj.cmd ??
				obj.CommandLine ??
				obj.host ??
				obj.url ??
				obj.Url;
			if (typeof candidate === "string") {
				descriptor = candidate;
			}
		}
		if (!descriptor.trim()) {
			descriptor = request.toolName;
		}
		return redactSecretsText(descriptor);
	}

	private buildScopedRequest<TInput>(request: ExecutionRequest<TInput>): ScopedCapabilityRequest {
		const scoped: ScopedCapabilityRequest = {
			capability: request.capability,
		};

		if (typeof request.input === "string") {
			if (request.capability === "process.execute") {
				scoped.command = request.input;
			} else if (request.capability === "filesystem.read" || request.capability === "filesystem.write") {
				scoped.path = request.input;
			} else if (request.capability === "network.request") {
				scoped.host = request.input;
			}
		} else if (request.input && typeof request.input === "object") {
			const inputObj = request.input as Record<string, unknown>;
			const filePath =
				inputObj.path ??
				inputObj.targetPath ??
				inputObj.filePath ??
				inputObj.file ??
				inputObj.TargetFile ??
				inputObj.AbsolutePath ??
				inputObj.file_path ??
				inputObj.target_path;
			if (typeof filePath === "string") {
				scoped.path = filePath;
			}

			const cmd = inputObj.command ?? inputObj.cmd ?? inputObj.CommandLine;
			if (typeof cmd === "string") {
				scoped.command = cmd;
			}

			const net = inputObj.host ?? inputObj.url ?? inputObj.Url ?? inputObj.Host;
			if (typeof net === "string") {
				scoped.host = net;
			}
		}

		return scoped;
	}
}
