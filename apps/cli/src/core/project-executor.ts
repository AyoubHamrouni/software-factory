import {
	type Capability,
	CapabilityPolicy,
	ExecutionGateway,
	type ProjectTaskExecutionResult,
	type ProjectTaskExecutor,
	type ProjectTaskExecutorRequest,
	type TaskStore,
} from "@engineering-runtime/runtime";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./sdk.ts";
import { SettingsManager } from "./settings-manager.ts";
import { createTool, type ToolName } from "./tools/index.ts";

/**
 * Plan 09 (slice 09.1) CLI-side native executor attachment.
 *
 * Injects the existing CLI model/tool runtime behind the runtime-owned
 * `ProjectTaskExecutor` seam (`packages/runtime/src/project/runner.ts`).
 * The dependency arrow is CLI -> runtime, never reversed: this module
 * imports runtime types only, never the other way around.
 *
 * Project-mode lockdown (enforced here, traced end to end in tests):
 * - executable extensions are never loaded (the helper builds its own
 *   locked resource loader, so no extension code, hook pipeline, or
 *   extension tools exist in the session);
 * - custom unmediated tools are stripped (never registered);
 * - only builtin gateway-mediated tools are active;
 * - a missing ExecutionGateway fails closed: execution throws instead of
 *   selecting the unmediated local fallback.
 *
 * Later slices add budgets (09.2), the serial runner (09.3), and
 * integration (09.4); this slice keeps the seam minimal.
 */

/** Builtin tools eligible for project-mode execution. Everything else is dropped. */
export const PROJECT_MODE_BUILTIN_TOOLS = [
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
] as const satisfies readonly ToolName[];

const BUILTIN_TOOL_NAMES = new Set<string>(PROJECT_MODE_BUILTIN_TOOLS);

export function isProjectBuiltinTool(toolName: string): toolName is ToolName {
	return BUILTIN_TOOL_NAMES.has(toolName);
}

/** Capability mapping for project tools. Mirrors the interactive runtime so grants mean the same thing. */
export function capabilityForProjectTool(toolName: string): Capability {
	if (["read", "grep", "find", "ls"].includes(toolName)) return "filesystem.read";
	if (["write", "edit"].includes(toolName)) return "filesystem.write";
	if (["bash", "powershell"].includes(toolName)) return "process.execute";
	throw new Error(`Unknown project tool '${toolName}'; refusing fail-open capability default`);
}

export interface ProjectSessionToolPlan {
	/** Builtin-only allowlist actually handed to the session. */
	activeToolNames: string[];
	/** Requested tool names project mode refused (not builtin-mediated). */
	droppedRequestedTools: string[];
	/** Custom unmediated tool names stripped before registration. */
	disabledCustomTools: string[];
}

export function resolveProjectModeToolPlan(options: {
	customToolNames: readonly string[];
	requestedToolNames?: readonly string[];
	excludedToolNames?: readonly string[];
}): ProjectSessionToolPlan {
	const requested = options.requestedToolNames ?? [...PROJECT_MODE_BUILTIN_TOOLS];
	const excluded = new Set(options.excludedToolNames ?? []);
	return {
		activeToolNames: requested.filter((name) => BUILTIN_TOOL_NAMES.has(name) && !excluded.has(name)),
		droppedRequestedTools: requested.filter((name) => !BUILTIN_TOOL_NAMES.has(name)),
		disabledCustomTools: [...options.customToolNames],
	};
}

export interface CreateProjectAgentSessionResult extends CreateAgentSessionResult {
	toolPlan: ProjectSessionToolPlan;
}

/**
 * Create an agent session locked down for project-mode execution.
 *
 * Takes the same options as `createAgentSession` but enforces the project
 * tool lockdown: caller-supplied resource loaders are replaced with a
 * locked loader that loads zero executable extensions, custom tools are
 * stripped, and the active tool set is restricted to builtin mediated tools.
 * The native task linkage (`taskId`, created by 06 `linkTask`) passes
 * through untouched for later integration slices.
 */
export async function createProjectAgentSession(
	options: CreateAgentSessionOptions = {},
): Promise<CreateProjectAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const customToolNames = options.customTools?.map((tool) => tool.name) ?? [];
	// Mirror the interactive default tool resolution, then restrict to
	// builtin mediated tools: project mode narrows, never expands.
	const configuredDefaultTools = settingsManager.getDefaultTools();
	const toolPlan = resolveProjectModeToolPlan({
		customToolNames,
		requestedToolNames:
			options.tools ?? (options.noTools ? [] : (configuredDefaultTools ?? ["read", "bash", "edit", "write"])),
		excludedToolNames: options.excludeTools,
	});

	// Project mode owns resource loading: no executable extensions from any
	// source (project directory, CLI paths, or inline factories), so no
	// extension hook pipeline or ambient extension maintenance exists.
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: [],
		extensionFactories: [],
	});
	await resourceLoader.reload();
	// Project mode disables ambient maintenance paths (auto-retry, auto-compaction,
	// branch summarization) via the settings seam. Applied AFTER resource loading:
	// DefaultResourceLoader.reload() refreshes the manager from disk and would wipe
	// earlier overrides. No per-attempt retry carve-out: repetition policy belongs
	// to the 09.3 bounded-retry runner, not the session.
	settingsManager.applyOverrides({
		retry: { enabled: false },
		compaction: { enabled: false },
		branchSummary: { skipPrompt: true },
	});

	const result = await createAgentSession({
		...options,
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		customTools: [],
		tools: toolPlan.activeToolNames,
	});
	return { ...result, toolPlan };
}

export interface ProjectBuiltinToolCall {
	toolName: string;
	toolCallId: string;
	args: unknown;
}

export interface CliProjectTaskExecutorOptions {
	/** Native task store owning the attached task ID. */
	taskStore: TaskStore;
	/** Native 06 task ID this executor is attached to. */
	taskId: string;
	/** Workspace root scoping builtin tool execution. */
	cwd: string;
	/** Mandatory admission gate. Missing fails closed (never the local fallback). */
	gateway?: ExecutionGateway;
	/** Single admitted builtin tool effect for this slice (the runner drives repetition later). */
	toolCall: ProjectBuiltinToolCall;
	/** Injection point for the CLI tool runtime. Defaults to the real builtin tools. */
	runTool?: (toolName: string, toolCallId: string, args: unknown, signal?: AbortSignal) => Promise<unknown>;
}

/**
 * CLI-side `ProjectTaskExecutor`: runs one admitted builtin tool effect
 * through the existing CLI tool runtime under the ExecutionGateway and
 * records the settlement on the attached native task ID. Real grants gate
 * execution; cancellation propagates without invoking tools.
 */
export class CliProjectTaskExecutor implements ProjectTaskExecutor {
	readonly kind = "cli-native";
	private readonly taskStore: TaskStore;
	private readonly taskId: string;
	private readonly cwd: string;
	private readonly gateway?: ExecutionGateway;
	private readonly toolCall: ProjectBuiltinToolCall;
	private readonly runTool: (
		toolName: string,
		toolCallId: string,
		args: unknown,
		signal?: AbortSignal,
	) => Promise<unknown>;

	constructor(options: CliProjectTaskExecutorOptions) {
		if (!isProjectBuiltinTool(options.toolCall.toolName)) {
			throw new Error(
				`Project-mode execution allows only builtin mediated tools; got '${options.toolCall.toolName}'`,
			);
		}
		this.taskStore = options.taskStore;
		this.taskId = options.taskId;
		this.cwd = options.cwd;
		this.gateway = options.gateway;
		this.toolCall = options.toolCall;
		this.runTool =
			options.runTool ??
			((toolName, toolCallId, args, signal) => {
				const tool = createTool(toolName as ToolName, this.cwd);
				return tool.execute(toolCallId, args as never, signal, () => {});
			});
	}

	async execute(request: ProjectTaskExecutorRequest): Promise<ProjectTaskExecutionResult> {
		const taskId = this.taskId;
		const runId = request.runId;
		if (request.taskId !== taskId) {
			throw new Error(
				`Project executor is attached to task '${taskId}' but was asked to execute '${request.taskId}'`,
			);
		}
		const gateway = this.gateway;
		if (!gateway) {
			throw new Error(
				`Project-mode execution for task '${taskId}' requires an ExecutionGateway; refusing unmediated local fallback`,
			);
		}
		if (request.signal?.aborted) {
			throw new Error(`Project task '${taskId}' run '${runId}' was cancelled before execution`);
		}
		const current = this.taskStore.getTask(taskId);
		if (!current) {
			throw new Error(`Cannot execute project task '${taskId}': task record is gone`);
		}
		if (current.status === "aborted") {
			throw new Error(`Project task '${taskId}' was cancelled (status 'aborted'); refusing execution`);
		}
		if (current.status !== "active") {
			throw new Error(`Cannot execute project task '${taskId}': task status is '${current.status}'`);
		}
		const cancellation = Object.values(current.runDecisions).find(
			(decision) =>
				decision.runId === runId && decision.kind === "cancellation" && decision.decision === "cancelled",
		);
		if (cancellation) {
			throw new Error(
				`Project task '${taskId}' run '${runId}' was cancelled` +
					(cancellation.reason ? `: ${cancellation.reason}` : ""),
			);
		}

		const { toolName, toolCallId, args } = this.toolCall;
		const capability = capabilityForProjectTool(toolName);
		// Honor the live per-execution grant, not just the construction-time
		// gateway grant. Fail closed on undefined/mismatched grants; enforce
		// the live grant (including scopes) via a per-execution gateway so a
		// divergent static grant can never widen authority.
		const liveGrant = request.grant;
		if (!liveGrant) {
			throw new Error(
				`Project task '${taskId}' run '${runId}' requires a live capability grant; refusing execution without one`,
			);
		}
		if (liveGrant.taskId !== taskId) {
			throw new Error(
				`Project task '${taskId}' run '${runId}' live grant is for task '${liveGrant.taskId}'; refusing execution (grant mismatch)`,
			);
		}
		const liveGateway = new ExecutionGateway(new CapabilityPolicy(), liveGrant);
		const startedAt = new Date().toISOString();
		try {
			const execution = await liveGateway.execute(
				{
					taskId,
					runId,
					toolCallId,
					toolName,
					capability,
					input: args,
					...(request.signal !== undefined ? { signal: request.signal } : {}),
				},
				{
					execute: async () => this.runTool(toolName, toolCallId, args, request.signal),
				},
			);
			this.taskStore.recordExecution(taskId, toolCallId, {
				runId,
				toolName,
				capability,
				status: "completed",
				startedAt: execution.startedAt,
				settledAt: execution.completedAt,
				output: execution.output,
			});
			return { taskId, runId, outcome: "completed" };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = request.signal?.aborted ?? false;
			this.taskStore.recordExecution(taskId, toolCallId, {
				runId,
				toolName,
				capability,
				status: aborted ? "aborted" : "failed",
				startedAt,
				settledAt: new Date().toISOString(),
				error: message,
			});
			return { taskId, runId, outcome: aborted ? "aborted" : "failed", reason: message };
		}
	}
}
