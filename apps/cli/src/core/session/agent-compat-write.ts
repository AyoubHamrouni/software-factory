/**
 * AgentCompatWriteBase - runtime dual-write / compatibility mirror layer of AgentSession.
 *
 * Verbatim inheritance-split of apps/cli/src/core/session/agent-session.ts (no logic change).
 * Holds all instance state plus the compatibility-mirror writers (recordCompatibilityToolResult
 * paths), event-emit plumbing, and shared session types.
 */

import { createHash } from "node:crypto";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
} from "@engineering-runtime/providers/compat";
import { streamSimple } from "@engineering-runtime/providers/compat";
import type {
	CompatibilityEventSource,
	EngineeringRuntimeSession,
	RuntimeMessage,
	RuntimeTool,
	TaskContentPart,
	TaskExtensionObservation,
	TaskObservation,
	ThinkingLevel,
	TurnEngine,
	TurnEngineState,
	TurnEvent,
} from "@engineering-runtime/runtime";
import { VERSION } from "../../config.ts";

import { formatNoApiKeyFoundMessage } from "../auth-guidance.ts";
import { type CompactionResult, estimateTokens } from "../compaction/index.ts";
import type { SettingsManager } from "../config/settings-manager.ts";
import type { PromptTemplate } from "../context/prompt-templates.ts";
import type { BuildSystemPromptOptions } from "../context/system-prompt.ts";
import type {
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionErrorListener,
	ExtensionMode,
	ExtensionRunner,
	ExtensionUIContext,
	InputSource,
	MessageEndEvent,
	MessageStartEvent,
	MessageUpdateEvent,
	SessionCompactFailedEvent,
	SessionStartEvent,
	ShutdownHandler,
	ToolDefinition,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "../extensions/index.ts";
import type { BashExecutionMessage, CustomMessage } from "../messages.ts";
import type { ModelRuntime } from "../models/model-runtime.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import type { SourceInfo } from "../source-info.ts";
import type { SessionEntry, SessionManager } from "./session-manager.ts";

/** Runtime task producer identity for facts settled by AgentSession. */
const RUNTIME_PRODUCER = "cli-agent-session";
/**
 * Extension identity used when the merged hook pipeline settles a result.
 * Per-extension attribution is unavailable at these points (the runner merges
 * handler outputs), so the pipeline itself is the honest producer label.
 */
const RUNTIME_EXTENSION_PIPELINE = "extension-runner";

/** Stable artifact identity for one image part of a settled message. */
function runtimeImageArtifactId(entryId: string, index: number): string {
	return `${entryId}:image:${index}`;
}

export type MessageContentPart = { type: string; text?: string };

function collectImageParts(content: string | readonly MessageContentPart[] | undefined): ImageContent[] {
	if (!Array.isArray(content)) return [];
	return content.filter((part): part is ImageContent => part.type === "image");
}

function collectTextParts(
	content: string | readonly MessageContentPart[] | undefined,
): { type: "text"; text: string }[] {
	if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const texts: { type: "text"; text: string }[] = [];
	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			texts.push({ type: "text", text: part.text });
		}
	}
	return texts;
}

export function toTaskObservation(
	message: RuntimeMessage,
	id: string,
	source: Record<string, unknown>,
): TaskObservation {
	if (message.role === "assistant") {
		const toolCall = message.content.find((part) => part.type === "toolCall");
		return {
			id,
			kind: "assistant-observation",
			role: "assistant",
			content: message.content
				.filter((part) => part.type === "text")
				.map((part) => ({ type: "text", text: part.text })),
			source,
			createdAt: new Date().toISOString(),
			...(toolCall ? { toolCall: { id: toolCall.id, name: toolCall.name, arguments: toolCall.arguments } } : {}),
		};
	}
	if (message.role === "toolResult") {
		// Image bytes are never inlined in observations: each image part is
		// persisted via the artifact path and referenced here instead.
		const imageRefs = collectImageParts(message.content).map((part, index) => ({
			type: "artifact" as const,
			artifactId: runtimeImageArtifactId(id, index),
			mediaType: part.mimeType,
			label: message.toolName,
		}));
		return {
			id,
			kind: "tool-result",
			role: "tool",
			content: [
				...message.content
					.filter((part) => part.type === "text")
					.map((part) => ({ type: "text" as const, text: part.text })),
				...imageRefs,
				{
					type: "artifact" as const,
					artifactId: id,
					mediaType: "text/plain; charset=utf-8",
					label: message.toolName,
				},
			],
			source,
			createdAt: new Date().toISOString(),
			toolResult: {
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				details: message.details,
			},
		};
	}
	throw new Error(`Cannot convert ${message.role} to a continuation observation`);
}
export type AgentSessionEvent =
	| Exclude<TurnEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: RuntimeMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled" }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;
function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}
export interface AgentSessionConfig {
	turnEngine: TurnEngine;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain RuntimeTool instances.
	 */
	baseToolsOverride?: Record<string, RuntimeTool>;
	/** Mutable ref used by TurnEngine to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Runtime-owned task state attached to this compatibility session. */
	runtimeSession?: EngineeringRuntimeSession;
	runtimeRun?: { id: string | undefined };
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}
/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

export interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

export function estimateMessagesTokens(messages: RuntimeMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

export abstract class AgentCompatWriteBase {
	readonly turnEngine: TurnEngine;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	protected _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	protected _unsubscribeAgent?: () => void;
	protected _eventListeners: AgentSessionEventListener[] = [];
	protected _isAgentRunActive = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	protected _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	protected _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	protected _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	protected _pendingCustomMessages: CustomMessage[] = [];

	// Compaction state
	protected _compactionAbortController: AbortController | undefined = undefined;
	protected _autoCompactionAbortController: AbortController | undefined = undefined;
	protected _overflowRecoveryAttempted = false;

	// Branch summarization state
	protected _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	protected _retryAbortController: AbortController | undefined = undefined;
	protected _retryAttempt = 0;

	// Bash execution state
	protected readonly _bashAbortControllers = new Set<AbortController>();
	protected _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	protected _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	protected _resourceLoader: ResourceLoader;
	protected _customTools: ToolDefinition[];
	protected _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	protected _cwd: string;
	protected _extensionRunnerRef?: { current?: ExtensionRunner };
	protected _initialActiveToolNames?: string[];
	protected _allowedToolNames?: Set<string>;
	protected _excludedToolNames?: Set<string>;
	protected _baseToolsOverride?: Record<string, RuntimeTool>;
	protected _sessionStartEvent: SessionStartEvent;
	protected _extensionUIContext?: ExtensionUIContext;
	protected _extensionMode: ExtensionMode = "print";
	protected _extensionCommandContextActions?: ExtensionCommandContextActions;
	protected _extensionAbortHandler?: () => void;
	protected _extensionShutdownHandler?: ShutdownHandler;
	protected _extensionErrorListener?: ExtensionErrorListener;
	protected _extensionErrorUnsubscriber?: () => void;

	protected _modelRuntime: ModelRuntime;
	protected _activeTaskRunId?: string;
	protected _runtimeSession?: EngineeringRuntimeSession;
	protected _runtimeRun?: { id: string | undefined };
	private _runtimeContextCaptureInstalled = false;

	// Tool registry for extension getTools/setTools
	protected _toolRegistry: Map<string, RuntimeTool> = new Map();
	protected _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	protected _toolPromptSnippets: Map<string, string> = new Map();
	protected _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	protected _baseSystemPrompt = "";
	protected _baseSystemPromptOptions!: BuildSystemPromptOptions;
	protected _systemPromptOverride?: string;

	// Track last assistant message for auto-compaction check
	protected _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	constructor(config: AgentSessionConfig) {
		this.turnEngine = config.turnEngine;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._runtimeSession = config.runtimeSession;
		this._runtimeRun = config.runtimeRun;
	}
	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model);
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}
	protected async _getSummarizationRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.turnEngine.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		try {
			const result = await this._modelRuntime.getAuth(model);
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch {
			return { model };
		}
	}

	/**
	 * Install tool hooks once on the TurnEngine instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	protected _runtimeEventSource(
		entryId: string,
		kind: CompatibilityEventSource["kind"],
		extra?: Record<string, unknown>,
	): CompatibilityEventSource {
		return {
			system: "compatibility-session",
			sessionId: this.sessionManager.getSessionId(),
			entryId,
			kind,
			...(this._activeTaskRunId ? { runId: this._activeTaskRunId } : {}),
			...extra,
		};
	}

	/** Mirror a settled compaction. Call only after appendCompaction succeeded. */
	protected _recordRuntimeCompaction(
		entryId: string,
		result: {
			summary: string;
			firstKeptEntryId: string;
			reason: "manual" | "threshold" | "overflow";
			willRetry: boolean;
		},
	): void {
		const runtime = this._runtimeSession;
		if (!runtime) return;
		let inputObservationIds: string[] = [];
		let firstKeptObservationId: string | undefined;
		try {
			inputObservationIds = runtime.snapshot().observations.map((observation) => observation.id);
			// Observation ids reuse compatibility entry ids, so the kept entry
			// maps where it was observed; otherwise it is omitted.
			if (inputObservationIds.includes(result.firstKeptEntryId)) {
				firstKeptObservationId = result.firstKeptEntryId;
			}
		} catch {
			// A runtime-side read failure never fails the settled compaction.
		}
		try {
			runtime.recordCompaction({
				id: `compaction:${entryId}`,
				summary: result.summary,
				inputObservationIds,
				...(firstKeptObservationId !== undefined ? { firstKeptObservationId } : {}),
				producer: RUNTIME_PRODUCER,
				producerVersion: VERSION,
				source: {
					...this._runtimeEventSource(entryId, "compaction"),
					reason: result.reason,
					willRetry: result.willRetry,
				},
			});
		} catch {
			// recordCompaction journal-defers internally; never throw here.
		}
	}
	protected _recordRuntimeRunDecision(decision: {
		id: string;
		runId: string;
		kind: "retry" | "cancellation";
		decision: "scheduled" | "completed" | "cancelled";
		reason?: string;
		source: Record<string, unknown>;
	}): void {
		const runtime = this._runtimeSession;
		if (!runtime) return;
		try {
			runtime.recordRunDecision({
				id: decision.id,
				runId: decision.runId,
				kind: decision.kind,
				decision: decision.decision,
				...(decision.reason !== undefined ? { reason: decision.reason } : {}),
				source: decision.source,
			});
		} catch {
			// Journal-deferred inside the facade; never throw here.
		}
	}

	/** Mirror a scheduled retry attempt. Call after the auto_retry_start emit. */
	protected _recordRuntimeRetryScheduled(attempt: number, backoffMs: number, errorMessage: string): void {
		const runId = this._activeTaskRunId;
		if (!runId) return;
		const id = `run-decision:${runId}:retry:${attempt}`;
		this._recordRuntimeRunDecision({
			id,
			runId,
			kind: "retry",
			decision: "scheduled",
			source: { ...this._runtimeEventSource(id, "run-decision", { runId }), attempt, backoffMs, errorMessage },
		});
	}

	/**
	 * Mirror a terminal retry outcome. Terminal ids carry no attempt suffix so
	 * they never collide with per-attempt scheduled records.
	 */
	protected _recordRuntimeRetryTerminal(
		decision: "completed" | "cancelled",
		detail: { attempt: number; reason?: string },
	): void {
		const runId = this._activeTaskRunId;
		if (!runId) return;
		const id = `run-decision:${runId}:retry`;
		this._recordRuntimeRunDecision({
			id,
			runId,
			kind: "retry",
			decision,
			...(detail.reason !== undefined ? { reason: detail.reason } : {}),
			source: { ...this._runtimeEventSource(id, "run-decision", { runId }), attempt: detail.attempt },
		});
	}
	private _recordRuntimeExtensionObservation(observation: {
		id: string;
		scope: "context" | "display";
		content: TaskContentPart[];
		source: Record<string, unknown>;
	}): void {
		const runtime = this._runtimeSession;
		if (!runtime) return;
		try {
			const full: TaskExtensionObservation = {
				id: observation.id,
				extension: RUNTIME_EXTENSION_PIPELINE,
				scope: observation.scope,
				content: observation.content,
				source: observation.source,
			};
			runtime.recordExtensionObservation(full);
		} catch {
			// Journal-deferred inside the facade; never throw here.
		}
	}

	/**
	 * Persist image bytes via the existing artifact path and return artifact
	 * references for observation content. Image bodies are never inlined.
	 */
	protected _persistRuntimeImageAttachments(
		entryId: string,
		content: string | readonly MessageContentPart[] | undefined,
		kind: "user-message" | "tool-result",
		extra?: { toolCallId?: string; toolName?: string },
	): TaskContentPart[] {
		const runtime = this._runtimeSession;
		if (!runtime) return [];
		const images = collectImageParts(content);
		return images.map((image, index) => {
			const imageEntryId = runtimeImageArtifactId(entryId, index);
			try {
				runtime.recordCompatibilityToolResult(
					{
						...this._runtimeEventSource(imageEntryId, kind),
						...(extra?.toolCallId ? { toolCallId: extra.toolCallId } : {}),
						...(extra?.toolName ? { toolName: extra.toolName } : {}),
					},
					image.data,
					{
						...(extra ?? {}),
						imageIndex: index,
						mediaType: image.mimeType,
						provenance: "image-attachment",
					},
					image.mimeType,
				);
			} catch {
				// Artifact writes journal-defer inside the facade; never throw.
			}
			return { type: "artifact" as const, artifactId: imageEntryId, mediaType: image.mimeType };
		});
	}

	/**
	 * Observe the provider-bound projection for extension rewrites. Installed
	 * lazily on first prompt so sessions without a runtime task keep zero
	 * footprint (no wrapper, no behavior change). The wrapper calls through
	 * identically and only records when the output differs from the input.
	 */
	protected _installRuntimeContextCapture(): void {
		if (this._runtimeContextCaptureInstalled || !this._runtimeSession) return;
		const runner = this._extensionRunner;
		if (!runner) return;
		this._runtimeContextCaptureInstalled = true;
		const originalEmitContext = runner.emitContext.bind(runner);
		runner.emitContext = async (messages: RuntimeMessage[]) => {
			const output = await originalEmitContext(messages);
			if (this._runtimeSession && runner.hasHandlers("context")) {
				this._recordRuntimeExtensionContext(messages, output);
			}
			return output;
		};
	}
	private _recordRuntimeExtensionContext(input: RuntimeMessage[], output: RuntimeMessage[]): void {
		if (!this._runtimeSession) return;
		try {
			let inputJson: string;
			let outputJson: string;
			try {
				inputJson = JSON.stringify(input);
				outputJson = JSON.stringify(output);
			} catch {
				return;
			}
			if (inputJson === outputJson) return;
			const changed = output.filter((message, index) => {
				if (index >= input.length) return true;
				try {
					return JSON.stringify(message) !== JSON.stringify(input[index]);
				} catch {
					return true;
				}
			});
			const changedMessages = changed.length > 0 ? changed : output;
			const content = changedMessages.flatMap((message) =>
				collectTextParts((message as unknown as { content?: string | MessageContentPart[] }).content),
			);
			if (content.length === 0) return;
			const id = `ext:context:${createHash("sha256").update(inputJson).digest("hex").slice(0, 16)}`;
			this._recordRuntimeExtensionObservation({
				id,
				scope: "context",
				content,
				source: { ...this._runtimeEventSource(id, "extension-observation"), hook: "context" },
			});
		} catch {
			// Observation mirrors never affect the provider-bound projection.
		}
	}
	protected _recordRuntimeToolResultExtension(
		toolCall: { id: string; name: string },
		content: string | readonly MessageContentPart[] | undefined,
	): void {
		if (!this._runtimeSession) return;
		const texts = collectTextParts(content);
		if (texts.length === 0) return;
		const id = `ext:tool-result:${toolCall.id}`;
		this._recordRuntimeExtensionObservation({
			id,
			scope: "context",
			content: texts,
			source: {
				...this._runtimeEventSource(id, "extension-observation"),
				hook: "tool_result",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
			},
		});
	}
	protected _recordRuntimeDisplayExtension(message: {
		customType: string;
		content: string | readonly MessageContentPart[] | null | undefined;
	}): void {
		if (!this._runtimeSession) return;
		const texts = collectTextParts(message.content ?? []);
		if (texts.length === 0) return;
		const id = `ext:display:${createHash("sha256")
			.update(JSON.stringify({ customType: message.customType, content: message.content ?? [] }))
			.digest("hex")
			.slice(0, 16)}`;
		this._recordRuntimeExtensionObservation({
			id,
			scope: "display",
			content: texts,
			source: {
				...this._runtimeEventSource(id, "extension-observation"),
				hook: "before_agent_start",
				customType: message.customType,
			},
		});
	}
	protected _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}
	protected _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}
	protected async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}
	protected _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}
	protected _resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}
	protected async _emitAgentSettled(): Promise<void> {
		this._isAgentRunActive = false;
		try {
			await this._extensionRunner.emit({ type: "agent_settled" });
			this._emit({ type: "agent_settled" });
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}
	protected _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.turnEngine.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}
	private _replaceMessageInPlace(target: RuntimeMessage, replacement: RuntimeMessage): void {
		// TurnEngine-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleTurnEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	protected async _emitExtensionEvent(event: TurnEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as RuntimeMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	get state(): TurnEngineState {
		return this.turnEngine.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.turnEngine.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.turnEngine.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.turnEngine.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): RuntimeMessage[] {
		return this.turnEngine.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.turnEngine.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.turnEngine.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}
	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
}
