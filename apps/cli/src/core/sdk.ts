import { join } from "node:path";
import { clampThinkingLevel, type Message, type Model } from "@engineering-runtime/providers/compat";
import {
	type Capability,
	CapabilityPolicy,
	type ContextBudget,
	type ContextPurpose,
	EngineeringRuntimeSession,
	type EngineeringTaskSnapshot,
	ExecutionGateway,
	type RuntimeMessage,
	type RuntimeToolExecutionRequest,
	type ThinkingLevel,
	TurnEngine,
} from "@engineering-runtime/runtime";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession } from "./agent-session.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import {
	type ContextCompilationObserver,
	createEphemeralTaskSnapshot,
	createLegacyContextCompiler,
	projectContextPlan,
	type TurnContextCompiler,
} from "./context-compiler.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { convertToLlm } from "./messages.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import { ModelRuntimeProviderAdapter } from "./provider-gateway.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	type ToolName,
	withFileMutationQueue,
} from "./tools/index.ts";

export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.engineering-runtime/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, Engineering Runtime uses the `defaultTools` setting for the initial built-in
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write). Extension/custom tools remain enabled unless
	 * `noTools` changes that default. When provided, only the listed tool names are
	 * enabled.
	 */
	tools?: string[];
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/**
	 * Local task-store path. Defaults to `<agentDir>/tasks/tasks.sqlite` for persisted compatibility sessions.
	 * Set to false to disable task persistence explicitly.
	 */
	taskStorePath?: string | false;
	/** Attach this persisted compatibility session to an existing engineering task, as for a transcript fork. */
	taskId?: string;
	/** Create a new EngineeringTask whose lineage points at this parent task. */
	parentTaskId?: string;
	/** Optional model-context compiler. The default preserves compatibility extension hooks exactly. */
	contextCompiler?: TurnContextCompiler;
	/** Purpose for context compilation. Defaults to "interactive-turn". */
	contextPurpose?: ContextPurpose;
	/** Context budget override. Defaults to maxTokens from model.contextWindow. */
	contextBudget?: ContextBudget;
	/** Receives count-only context-compilation metadata for observability. */
	onContextCompiled?: ContextCompilationObserver;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Durable engineering task attached to this persisted compatibility session, when enabled. */
	task?: EngineeringTaskSnapshot;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@engineering-runtime/providers';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath }));
	const providerAdapter = new ModelRuntimeProviderAdapter(modelRuntime);

	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));
	const runtimeSession =
		options.taskStorePath === false || !sessionManager.isPersisted()
			? undefined
			: await EngineeringRuntimeSession.open({
					databasePath: options.taskStorePath ?? join(agentDir, "tasks", "tasks.sqlite"),
					artifactDirectory: join(agentDir, "tasks", "artifacts"),
					journalPath: join(agentDir, "tasks", "pending-ingestion.jsonl"),
					attachment: {
						kind: "compatibility-transcript",
						workspaceCwd: cwd,
						sessionId: sessionManager.getSessionId(),
						sessionPath: sessionManager.getSessionFile(),
					},
					taskId: options.taskId,
					parentTaskId: options.parentTaskId,
				});
	const task = runtimeSession?.snapshot();
	const taskProjection = () =>
		runtimeSession?.snapshot() ?? createEphemeralTaskSnapshot(cwd, sessionManager.getSessionId());
	const runtimeRun = { id: undefined as string | undefined };
	const allCapabilities = new Set<Capability>([
		"filesystem.read",
		"filesystem.write",
		"process.execute",
		"network.request",
	]);
	const executionGateway = new ExecutionGateway(new CapabilityPolicy(), {
		taskId: taskProjection().id,
		capabilities: allCapabilities,
		issuedBy: "external-authority",
	});

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// A persisted task is authoritative for normal recovery. Only non-runtime legacy
	// sessions consult their JSONL compatibility projection.
	const sessionContext = sessionManager.buildSessionContext();
	const existingSession = sessionContext;
	const hasExistingSession = sessionContext.messages.length > 0;
	const hasThinkingEntry = sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// If session has data, try to restore model from it
	if (!model && hasExistingSession && existingSession.model) {
		const restoredModel = modelRuntime.getModel(existingSession.model.provider, existingSession.model.modelId);
		if (restoredModel && modelRuntime.hasConfiguredAuth(restoredModel.provider)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${existingSession.model.provider}/${existingSession.model.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to per-model override, then global default
	if (thinkingLevel === undefined && model) {
		const perModel = settingsManager.getModelThinkingLevel(model.provider, model.id);
		if (perModel) {
			thinkingLevel = perModel;
		}
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const defaultActiveToolNames: ToolName[] = ["read", "bash", "edit", "write"];
	const configuredDefaultToolNames = settingsManager.getDefaultTools();
	const allowedToolNames = options.tools ?? (options.noTools === "all" ? [] : undefined);
	const excludedToolNames = options.excludeTools;
	const excludedToolNameSet = excludedToolNames ? new Set(excludedToolNames) : undefined;
	const initialActiveToolNames = (
		options.tools ?? (options.noTools ? [] : (configuredDefaultToolNames ?? defaultActiveToolNames))
	).filter((name) => !excludedToolNameSet?.has(name));

	let turnEngine: TurnEngine;

	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: RuntimeMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" || msg.role === "toolResult") {
				const content = msg.content;
				if (Array.isArray(content)) {
					const hasImages = content.some((c) => c.type === "image");
					if (hasImages) {
						const filteredContent = content
							.map((c) =>
								c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
							)
							.filter(
								(c, i, arr) =>
									// Dedupe consecutive "Image reading is disabled." texts
									!(
										c.type === "text" &&
										c.text === "Image reading is disabled." &&
										i > 0 &&
										arr[i - 1].type === "text" &&
										(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
									),
							);
						return { ...msg, content: filteredContent };
					}
				}
			}
			return msg;
		});
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const contextCompiler = options.contextCompiler ?? createLegacyContextCompiler({});

	turnEngine = new TurnEngine({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options) => {
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			// SDKs treat timeout=0 as 0ms (immediate timeout), not "no timeout".
			// Use max int32 to effectively disable the timeout.
			const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
			const timeoutMs = options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
			const websocketConnectTimeoutMs =
				options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
			const headerRunner = extensionRunnerRef.current;
			return providerAdapter.invoke({
				taskId: taskProjection().id,
				runId: runtimeRun.id ?? options?.sessionId ?? sessionManager.getSessionId(),
				model: { provider: model.provider, model: model.id },
				context: { nativeModel: model, context },
				options: {
					...options,
					timeoutMs,
					websocketConnectTimeoutMs,
					maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
					transformHeaders: async (requestHeaders) => {
						const headers = mergeProviderAttributionHeaders(
							model,
							settingsManager,
							options?.sessionId,
							requestHeaders,
						);
						return headerRunner?.hasHandlers("before_provider_headers")
							? headerRunner.emitBeforeProviderHeaders(headers ?? {})
							: (headers ?? {});
					},
				},
			});
		},
		executeToolCall: async (request: RuntimeToolExecutionRequest) => {
			const runId = runtimeRun.id ?? `compatibility:${sessionManager.getSessionId()}`;
			const capability = capabilityForTool(request.toolCall.name);
			const startedAt = new Date().toISOString();
			const currentTask = taskProjection();
			const cancellation = Object.values(currentTask.runDecisions).find(
				(d) => d.runId === runId && d.kind === "cancellation" && d.decision === "cancelled",
			);
			if (cancellation) {
				throw new Error(`Execution cancelled for run ${runId}`);
			}
			const existingExec = currentTask.executions[request.toolCall.id];
			if (existingExec && existingExec.status === "completed") {
				return (existingExec.output as any) ?? { content: [{ type: "text", text: "" }] };
			}
			try {
				const execution = await executionGateway.execute(
					{
						taskId: currentTask.id,
						runId,
						toolCallId: request.toolCall.id,
						toolName: request.toolCall.name,
						capability,
						input: request.args,
						signal: request.signal,
					},
					{
						execute: async () =>
							request.tool.execute(request.toolCall.id, request.args as never, request.signal, request.onUpdate),
					},
				);
				runtimeSession?.recordExecution(request.toolCall.id, {
					runId,
					toolName: request.toolCall.name,
					capability,
					status: "completed",
					startedAt: execution.startedAt,
					settledAt: execution.completedAt,
					output: execution.output,
				});
				return execution.output;
			} catch (error) {
				runtimeSession?.recordExecution(request.toolCall.id, {
					runId,
					toolName: request.toolCall.name,
					capability,
					status: request.signal?.aborted ? "aborted" : "failed",
					startedAt,
					settledAt: new Date().toISOString(),
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},
		onPayload: async (payload, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) {
				return payload;
			}
			return runner.emitBeforeProviderRequest(payload);
		},
		onResponse: async (response, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		transformContext: async (messages, signal) => {
			if (
				(!runtimeSession && !options.contextCompiler) ||
				(runtimeSession && taskProjection().observations.length === 0)
			) {
				const runner = extensionRunnerRef.current;
				return runner?.hasHandlers("context") ? runner.emitContext(messages) : messages;
			}
			if (!model) return messages;
			const compilation = await contextCompiler.compile({
				task: taskProjection(),
				purpose: options.contextPurpose ?? "interactive-turn",
				budget: options.contextBudget ?? {
					maxTokens: model?.contextWindow ?? 0,
					...(model?.maxTokens !== undefined ? { reservedOutputTokens: model.maxTokens } : {}),
				},
				provider: { provider: model?.provider ?? "none", model: model?.id ?? "none" },
				signal,
			});
			options.onContextCompiled?.(compilation);
			const runner = extensionRunnerRef.current;
			return projectContextPlan(
				compilation.plan,
				model,
				runner ? (projection) => runner.emitContext(projection) : undefined,
			);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});

	const runtimeRecoveredMessages =
		runtimeSession && task && model
			? await projectContextPlan(
					(
						await contextCompiler.compile({
							task,
							purpose: "interactive-turn",
							budget: { maxTokens: model.contextWindow },
							provider: { provider: model.provider, model: model.id },
						})
					).plan,
					model,
				)
			: undefined;

	// Normal resume always reconstructs provider input from runtime state. JSONL is only
	// used by a legacy session that has no EngineeringTask attachment, or when an attached
	// task has no observations yet.
	if (runtimeSession && runtimeRecoveredMessages && runtimeRecoveredMessages.length > 0) {
		turnEngine.state.messages = runtimeRecoveredMessages;
		if (!hasThinkingEntry) sessionManager.appendThinkingLevelChange(thinkingLevel);
	} else if (hasExistingSession) {
		turnEngine.state.messages = existingSession.messages;
		if (!hasThinkingEntry) {
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
	} else {
		// Save initial model and thinking level for new sessions so they can be restored on resume
		if (model) {
			sessionManager.appendModelChange(model.provider, model.id);
		}
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	let session: AgentSession;
	try {
		session = new AgentSession({
			turnEngine,
			sessionManager,
			settingsManager,
			cwd,
			scopedModels: options.scopedModels,
			resourceLoader,
			customTools: options.customTools,
			modelRuntime,
			initialActiveToolNames,
			allowedToolNames,
			excludedToolNames,
			extensionRunnerRef,
			sessionStartEvent: options.sessionStartEvent,
			runtimeSession,
			runtimeRun,
		});
	} catch (error) {
		runtimeSession?.close();
		throw error;
	}
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		task,
		extensionsResult,
		modelFallbackMessage,
	};
}

function capabilityForTool(toolName: string): Capability {
	if (["read", "grep", "find", "ls"].includes(toolName)) return "filesystem.read";
	if (["write", "edit"].includes(toolName)) return "filesystem.write";
	if (["bash", "powershell"].includes(toolName)) return "process.execute";
	return "process.execute";
}
