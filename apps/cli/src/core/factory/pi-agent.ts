import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentToolResult,
	createAgentSession,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	type Capability,
	CapabilityPolicy,
	ExecutionGateway,
	ExecutionHostClient,
	type FactoryAgent,
	type FactoryAgentContext,
	FactoryTaskError,
	type HostMountSpec,
	type ProjectTaskExecutionResult,
	type ProjectTaskExecutorRequest,
} from "@engineering-runtime/runtime";
import { FACTORY_SYSTEM_PROMPT, factoryTaskPrompt } from "./prompt.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

const MAX_TOOL_CALLS = 200;
const DEFAULT_COMMAND_SECONDS = 120;
const MAX_COMMAND_SECONDS = 600;
/** Commands can print without end; the model only sees the last part anyway. */
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface PiLogin {
	runtime: ModelRuntime;
	model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
}

/**
 * The stored Pi subscription login and its default model. API keys, stored or
 * in the environment, are refused: they can cost money nobody approved.
 */
export async function openPiLogin(agentDir = join(homedir(), ".pi", "agent")): Promise<PiLogin> {
	const help = "Run `pi`, use /login with a subscription, and choose a default model.";
	let settings: { defaultProvider?: unknown; defaultModel?: unknown };
	try {
		settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
	} catch {
		throw new FactoryTaskError(`No Pi settings in ${agentDir}. ${help}`);
	}
	const { defaultProvider: provider, defaultModel: id } = settings;
	if (typeof provider !== "string" || typeof id !== "string") {
		throw new FactoryTaskError(`Pi has no default model. ${help}`);
	}
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	const stored = (await runtime.listCredentials()).find((credential) => credential.providerId === provider);
	if (stored?.type !== "oauth") throw new FactoryTaskError(`No stored subscription login for '${provider}'. ${help}`);
	const model = runtime.getModel(provider, id);
	if (!model) throw new FactoryTaskError(`Pi does not know the model '${provider}/${id}'. ${help}`);
	try {
		// Refreshes an expired token now, so that a dead login stops the run before anything else happens.
		if (!(await runtime.getAuth(model))) throw new Error("no usable login");
	} catch (error) {
		throw new FactoryTaskError(
			`The stored '${provider}' login no longer works: ${(error as Error).message}. ${help}`,
		);
	}
	return { runtime, model };
}

/** The repository's own instructions, if it has any. Never those of a parent or the user's home directory. */
async function repositoryInstructions(files: WorkspaceFiles, workspace: string) {
	for (const name of ["AGENTS.md", "CLAUDE.md"]) {
		const path = join(workspace, name);
		const content = await files.read(path).catch(() => undefined);
		if (content) return [{ path, content: content.toString("utf8") }];
	}
	return [];
}

export function createPiAgent(context: FactoryAgentContext, login: PiLogin): FactoryAgent {
	const { runtime, model } = login;
	const summary: { model?: string; claim?: string; toolCalls?: number; tokens?: number } = {
		model: `${model.provider}/${model.id}`,
	};
	return {
		kind: "pi",
		summary,
		async execute({ taskId, runId, signal, grant }: ProjectTaskExecutorRequest): Promise<ProjectTaskExecutionResult> {
			const failed = (reason: string): ProjectTaskExecutionResult => ({ taskId, runId, outcome: "failed", reason });
			if (!grant) return failed("no permissions were granted");
			const { workspace } = context;
			const scratch = mkdtempSync(join(tmpdir(), "factory-agent-"));
			const client = new ExecutionHostClient();
			const files = new WorkspaceFiles(workspace);
			const gateway = new ExecutionGateway(new CapabilityPolicy(), grant);
			let toolCalls = 0;
			let limitReached = false;

			const mounts: HostMountSpec[] = [
				// First, because the workspace itself can be below /tmp.
				{ host_path: scratch, guest_path: "/tmp", mode: "rw" },
				...context.readOnlyMounts.map((path): HostMountSpec => ({ host_path: path, guest_path: path, mode: "ro" })),
				{ host_path: workspace, guest_path: workspace, mode: "rw" },
			];
			const bash = createBashToolDefinition(workspace, {
				exposeSessionEnvironment: false,
				operations: {
					// The environment Pi passes is the host's, so it is ignored.
					async exec(command, cwd, { onData, signal: callSignal, timeout }) {
						const seconds = Math.min(Math.max(timeout ?? DEFAULT_COMMAND_SECONDS, 1), MAX_COMMAND_SECONDS);
						const result = await client.execute(
							{
								request_id: randomUUID(),
								task_id: taskId,
								attempt: 1,
								authority_digest: runId,
								argv: ["/usr/bin/bash", "-c", command],
								cwd,
								env: { HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
								mounts,
								limits: {
									timeout_ms: seconds * 1000,
									max_output_bytes: MAX_OUTPUT_BYTES,
									allow_network: false,
								},
							},
							(_stream, chunk) => onData(Buffer.from(chunk)),
							callSignal ?? signal,
						);
						if (callSignal?.aborted || signal?.aborted) throw new Error("aborted");
						if (result.error) throw new Error(`The command did not finish: ${result.error}`);
						return { exitCode: result.exit_code };
					},
				},
			});
			const read = createReadToolDefinition(workspace, {
				operations: { readFile: (path) => files.read(path), access: (path) => files.access(path) },
			});
			const write = createWriteToolDefinition(workspace, {
				operations: {
					writeFile: (path, text) => files.write(path, text),
					mkdir: (path) => files.makeDirectory(path),
				},
			});
			const edit = createEditToolDefinition(workspace, {
				operations: {
					readFile: (path) => files.read(path),
					writeFile: (path, text) => files.write(path, text),
					access: (path) => files.access(path),
				},
			});

			let stop = () => {};
			const guard = <P extends ToolDefinition["parameters"], D, S>(
				tool: ToolDefinition<P, D, S>,
				capability: Capability,
			) =>
				defineTool<P, D, S>({
					...tool,
					executionMode: "sequential",
					async execute(toolCallId, input, callSignal, onUpdate, toolContext) {
						if (++toolCalls > MAX_TOOL_CALLS) {
							limitReached = true;
							stop();
							throw new Error(`Refused: the limit of ${MAX_TOOL_CALLS} tool calls is reached`);
						}
						const request = {
							taskId,
							runId,
							toolCallId,
							toolName: tool.name,
							capability,
							input,
							signal: callSignal,
						};
						const result = await gateway.execute<unknown, AgentToolResult<D>>(request, {
							execute: () => tool.execute(toolCallId, input, callSignal, onUpdate, toolContext),
						});
						return result.output;
					},
				});

			try {
				const instructions = await repositoryInstructions(files, workspace);
				const settingsManager = SettingsManager.inMemory();
				const resourceLoader = new DefaultResourceLoader({
					cwd: workspace,
					agentDir: scratch,
					settingsManager,
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					agentsFilesOverride: () => ({ agentsFiles: instructions }),
					systemPrompt: FACTORY_SYSTEM_PROMPT,
					appendSystemPrompt: [],
				});
				await resourceLoader.reload();
				const { session } = await createAgentSession({
					cwd: workspace,
					agentDir: scratch,
					modelRuntime: runtime,
					model,
					settingsManager,
					resourceLoader,
					sessionManager: SessionManager.inMemory(workspace),
					tools: ["read", "write", "edit", "bash"],
					customTools: [
						guard(read, "filesystem.read"),
						guard(write, "filesystem.write"),
						guard(edit, "filesystem.write"),
						guard(bash, "process.execute"),
					],
				});
				stop = () => void session.abort();
				signal?.addEventListener("abort", stop, { once: true });
				try {
					if (signal?.aborted) return failed("it was cancelled before it started");
					await session.prompt(factoryTaskPrompt(context));
					const last = session.messages.filter((message) => message.role === "assistant").at(-1);
					summary.claim = last?.content.map((part) => (part.type === "text" ? part.text : "")).join("");
					if (limitReached) return failed(`it used its ${MAX_TOOL_CALLS} tool calls`);
					if (!last) return failed("the model gave no answer");
					if (last.stopReason !== "stop")
						return failed(last.errorMessage ?? `the model ended with '${last.stopReason}'`);
					return { taskId, runId, outcome: "completed" };
				} finally {
					signal?.removeEventListener("abort", stop);
					summary.toolCalls = toolCalls;
					summary.tokens = session.getSessionStats().tokens.total;
					session.dispose();
				}
			} finally {
				client.close();
				rmSync(scratch, { recursive: true, force: true });
				// A login token refreshed during the run must reach the disk before the process ends.
				await runtime.settleCredentialWrites();
			}
		},
	};
}
