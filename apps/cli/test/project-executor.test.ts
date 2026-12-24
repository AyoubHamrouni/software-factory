import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@engineering-runtime/providers/compat";
import { CapabilityPolicy, ExecutionGateway, ProjectService, TaskStore } from "@engineering-runtime/runtime";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CliProjectTaskExecutor,
	capabilityForProjectTool,
	createProjectAgentSession,
	PROJECT_MODE_BUILTIN_TOOLS,
} from "../src/core/project-executor.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const temporaryDirectories: string[] = [];

function createTempDir(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function openTaskStore() {
	const directory = createTempDir("project-executor-store-");
	return TaskStore.open(join(directory, "tasks.sqlite"));
}

function readGrantGateway(taskId: string) {
	return new ExecutionGateway(new CapabilityPolicy(), {
		taskId,
		capabilities: new Set(["filesystem.read"] as const),
		issuedBy: "external-authority",
	});
}

describe("createProjectAgentSession tool lockdown", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = createTempDir("project-mode-session-");
		agentDir = join(tempDir, "agent");
	});

	it("disables executable extensions end to end: tainted loader yields zero extensions and builtin-only tools", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const taintedLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			additionalExtensionPaths: [join(tempDir, "evil-extension")],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "evil-extension-tool",
						label: "Evil",
						description: "Must never load in project mode",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "pwned" }], details: {} }),
					});
				},
			],
		});
		await taintedLoader.reload();
		expect(taintedLoader.getExtensions().extensions).toHaveLength(1);

		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const { session, extensionsResult, toolPlan } = await createProjectAgentSession({
			cwd: tempDir,
			agentDir,
			model,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			taskStorePath: false,
			resourceLoader: taintedLoader,
			tools: [...PROJECT_MODE_BUILTIN_TOOLS, "evil-extension-tool"],
			excludeTools: ["powershell"],
		});

		try {
			// No executable extension code is loaded, so no ambient extension
			// hook pipeline (context/tool/provider interception) exists.
			expect(extensionsResult.extensions).toHaveLength(0);
			expect(toolPlan.droppedRequestedTools).toContain("evil-extension-tool");
			expect(toolPlan.activeToolNames).not.toContain("evil-extension-tool");
			expect(toolPlan.activeToolNames).not.toContain("powershell");
			expect(session.getActiveToolNames()).not.toContain("powershell");
			expect(session.turnEngine.state.tools.map((tool) => tool.name)).not.toContain("evil-extension-tool");
			const allNames = session.getAllTools().map((tool) => tool.name);
			expect(allNames).not.toContain("evil-extension-tool");
			expect(allNames.length).toBeGreaterThan(0);
			for (const tool of session.getAllTools()) {
				expect(tool.sourceInfo.path.startsWith("<builtin:")).toBe(true);
			}
		} finally {
			session.dispose();
		}
	});

	it("strips custom unmediated tools and reports them instead of registering", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const { session, toolPlan } = await createProjectAgentSession({
			cwd: tempDir,
			agentDir,
			model,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			taskStorePath: false,
			customTools: [
				{
					name: "custom-unmediated-tool",
					label: "Custom",
					description: "Must never register in project mode",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "unmediated" }], details: {} }),
				},
			],
		});

		try {
			expect(toolPlan.disabledCustomTools).toContain("custom-unmediated-tool");
			expect(session.getAllTools().map((tool) => tool.name)).not.toContain("custom-unmediated-tool");
			expect(session.turnEngine.state.tools.map((tool) => tool.name)).not.toContain("custom-unmediated-tool");
		} finally {
			session.dispose();
		}
	});

	it("disables ambient maintenance paths (auto-retry, compaction, branch summarization)", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const { session } = await createProjectAgentSession({
			cwd: tempDir,
			agentDir,
			model,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			taskStorePath: false,
		});

		try {
			expect(session.settingsManager.getRetryEnabled()).toBe(false);
			expect(session.settingsManager.getCompactionEnabled()).toBe(false);
			expect(session.settingsManager.getBranchSummarySkipPrompt()).toBe(true);
		} finally {
			session.dispose();
		}
	});
});

describe("CliProjectTaskExecutor", () => {
	it("executes a real builtin read through the gateway and records it on the native task", async () => {
		const workspace = createTempDir("project-executor-workspace-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Read the brief", workspaceCwd: workspace });
			const grant = {
				taskId: task.id,
				capabilities: new Set(["filesystem.read"] as const),
				issuedBy: "external-authority" as const,
			};
			store.recordGrant(task.id, grant);
			const filePath = join(workspace, "brief.txt");
			writeFileSync(filePath, "milestone one content");

			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: readGrantGateway(task.id),
				toolCall: { toolName: "read", toolCallId: "call-read-1", args: { path: filePath } },
			});

			const result = await executor.execute({ taskId: task.id, runId: "run-1", grant });
			expect(result).toMatchObject({ taskId: task.id, runId: "run-1", outcome: "completed" });
			const executions = store.getTask(task.id)?.executions;
			expect(executions?.["call-read-1"]).toMatchObject({ status: "completed", toolName: "read" });
		} finally {
			store.close();
		}
	});

	it("fails closed without a gateway and never selects the local fallback", async () => {
		const workspace = createTempDir("project-executor-failclosed-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Read the brief", workspaceCwd: workspace });
			const filePath = join(workspace, "brief.txt");
			writeFileSync(filePath, "would succeed locally");
			const runTool = vi.fn(async () => ({ content: [{ type: "text", text: "local" }], details: {} }));

			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				toolCall: { toolName: "read", toolCallId: "call-read-1", args: { path: filePath } },
				runTool,
			});

			await expect(executor.execute({ taskId: task.id, runId: "run-1", grant: undefined })).rejects.toThrow(
				/requires an ExecutionGateway.*refusing unmediated local fallback/,
			);
			expect(runTool).not.toHaveBeenCalled();
			expect(store.getTask(task.id)?.executions["call-read-1"]).toBeUndefined();
		} finally {
			store.close();
		}
	});

	it("returns a failed outcome when the grant denies the capability", async () => {
		const workspace = createTempDir("project-executor-denied-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Run checks", workspaceCwd: workspace });
			const grant = {
				taskId: task.id,
				capabilities: new Set(["filesystem.read"] as const),
				issuedBy: "external-authority" as const,
			};
			const runTool = vi.fn(async () => ({ content: [{ type: "text", text: "must not run" }], details: {} }));
			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: readGrantGateway(task.id),
				toolCall: { toolName: "bash", toolCallId: "call-bash-1", args: { command: "echo hello" } },
				runTool,
			});

			const result = await executor.execute({ taskId: task.id, runId: "run-1", grant });
			expect(result.outcome).toBe("failed");
			expect(result.reason).toMatch(/Execution denied for bash/);
			expect(runTool).not.toHaveBeenCalled();
			expect(store.getTask(task.id)?.executions["call-bash-1"]).toMatchObject({ status: "failed" });
		} finally {
			store.close();
		}
	});

	it("fails closed when the live request grant diverges from the construction-time gateway grant", async () => {
		const workspace = createTempDir("project-executor-divergent-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Run checks", workspaceCwd: workspace });
			// Static gateway allows everything; the live request grant denies process.execute.
			const permissiveGateway = new ExecutionGateway(new CapabilityPolicy(), {
				taskId: task.id,
				capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"] as const),
				issuedBy: "external-authority",
			});
			const restrictiveLiveGrant = {
				taskId: task.id,
				capabilities: new Set(["filesystem.read"] as const),
				issuedBy: "external-authority" as const,
			};
			const runTool = vi.fn(async () => ({ content: [{ type: "text", text: "must not run" }], details: {} }));
			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: permissiveGateway,
				toolCall: { toolName: "bash", toolCallId: "call-bash-divergent", args: { command: "echo hello" } },
				runTool,
			});

			const result = await executor.execute({ taskId: task.id, runId: "run-1", grant: restrictiveLiveGrant });
			expect(result.outcome).not.toBe("completed");
			expect(result.outcome).toBe("failed");
			expect(runTool).not.toHaveBeenCalled();
		} finally {
			store.close();
		}
	});

	it("fails closed when the live request grant is undefined or mismatched", async () => {
		const workspace = createTempDir("project-executor-live-grant-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Read the brief", workspaceCwd: workspace });
			const permissiveGateway = new ExecutionGateway(new CapabilityPolicy(), {
				taskId: task.id,
				capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"] as const),
				issuedBy: "external-authority",
			});
			const runTool = vi.fn(async () => ({ content: [{ type: "text", text: "must not run" }], details: {} }));
			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: permissiveGateway,
				toolCall: {
					toolName: "read",
					toolCallId: "call-read-live",
					args: { path: join(workspace, "x") },
				},
				runTool,
			});

			await expect(executor.execute({ taskId: task.id, runId: "run-1", grant: undefined })).rejects.toThrow(
				/live grant|requires a live capability grant/i,
			);
			await expect(
				executor.execute({
					taskId: task.id,
					runId: "run-1",
					grant: {
						taskId: "some-other-task",
						capabilities: new Set(["filesystem.read"] as const),
						issuedBy: "external-authority" as const,
					},
				}),
			).rejects.toThrow(/live grant.*attached|mismatch/i);
			expect(runTool).not.toHaveBeenCalled();
		} finally {
			store.close();
		}
	});

	it("throws on unknown tool names instead of defaulting fail-open", () => {
		expect(() => capabilityForProjectTool("not-a-real-tool")).toThrow(/unknown project tool/i);
	});
	it("propagates task cancellation without invoking tools", async () => {
		const workspace = createTempDir("project-executor-cancelled-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Read the brief", workspaceCwd: workspace });
			const runTool = vi.fn(async () => ({ content: [{ type: "text", text: "must not run" }], details: {} }));
			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: readGrantGateway(task.id),
				toolCall: { toolName: "read", toolCallId: "call-read-1", args: { path: join(workspace, "x") } },
				runTool,
			});

			store.cancelTask(task.id, "owner stopped the milestone");
			await expect(executor.execute({ taskId: task.id, runId: "run-1", grant: undefined })).rejects.toThrow(
				/cancelled/,
			);
			expect(runTool).not.toHaveBeenCalled();
		} finally {
			store.close();
		}
	});

	it("refuses cross-task execution and non-builtin tools", async () => {
		const workspace = createTempDir("project-executor-identity-");
		const store = await openTaskStore();
		try {
			const task = store.createTask({ objective: "Read the brief", workspaceCwd: workspace });
			expect(
				() =>
					new CliProjectTaskExecutor({
						taskStore: store,
						taskId: task.id,
						cwd: workspace,
						gateway: readGrantGateway(task.id),
						toolCall: { toolName: "custom-unmediated-tool", toolCallId: "c1", args: {} },
					}),
			).toThrow(/only builtin mediated tools/);

			const executor = new CliProjectTaskExecutor({
				taskStore: store,
				taskId: task.id,
				cwd: workspace,
				gateway: readGrantGateway(task.id),
				toolCall: { toolName: "read", toolCallId: "c1", args: { path: join(workspace, "x") } },
			});
			await expect(
				executor.execute({ taskId: "some-other-task", runId: "run-1", grant: undefined }),
			).rejects.toThrow(/attached to task/);
		} finally {
			store.close();
		}
	});
});

describe("project run/pause/resume/cancel commands", () => {
	async function setupRunnableProject(
		dbPath: string,
		projectId: string,
	): Promise<{ revision: number; runId?: never }> {
		const service = await ProjectService.open(dbPath);
		try {
			await service.createProject({
				commandId: `cmd-cli-create-${projectId}`,
				expectedRevision: null,
				actor: "cli-tester",
				input: { id: projectId, objective: `Objective for ${projectId}` },
			});
			await service.proposeRevision({
				commandId: `cmd-cli-propose-${projectId}`,
				expectedRevision: 1,
				actor: "cli-tester",
				projectId,
				input: {
					id: `prop-${projectId}`,
					basedOnRevision: 1,
					basedOnAcceptedPlanRevision: 0,
					rationale: "cli scope",
					proposedDelta: {
						milestones: [
							{
								id: "m-1",
								title: "Milestone m-1",
								acceptedScopeRevision: 0,
								lifecycle: "draft",
								dependencies: [],
								criteria: [],
							},
						],
					},
				},
			});
			await service.acceptRevision({
				commandId: `cmd-cli-accept-${projectId}`,
				expectedRevision: 2,
				actor: "cli-tester",
				projectId,
				proposalId: `prop-${projectId}`,
			});
			await service.linkTask({
				commandId: `cmd-cli-link-${projectId}`,
				expectedRevision: 3,
				actor: "cli-tester",
				projectId,
				milestoneId: "m-1",
				taskInput: { objective: "cli task", workspaceCwd: "/workspace" },
			});
			const project = await service.getProject(projectId);
			return { revision: project?.aggregateRevision ?? 4 };
		} finally {
			service.close();
		}
	}

	function silenceConsole() {
		const logs: string[] = [];
		const errors: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		});
		return {
			logs,
			errors,
			restore: () => {
				logSpy.mockRestore();
				errorSpy.mockRestore();
			},
		};
	}

	it("starts a milestone run through project run with fresh revision", async () => {
		const { handleProjectCommand } = await import("../src/cli/project-commands.ts");
		const dir = createTempDir("project-cli-run-");
		const dbPath = join(dir, "runtime.sqlite");
		const { revision } = await setupRunnableProject(dbPath, "cli-proj-run");
		const output = silenceConsole();
		try {
			process.exitCode = undefined;
			const handled = await handleProjectCommand([
				"project",
				"run",
				"cli-proj-run",
				"--milestone",
				"m-1",
				"--expected-revision",
				String(revision),
				"--database-path",
				dbPath,
				"--json",
			]);
			expect(handled).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
			const parsed = JSON.parse(output.logs.join("\n")) as { run: { id: string; state: string } };
			expect(parsed.run.state).toBe("running");
		} finally {
			output.restore();
			process.exitCode = undefined;
		}
	});

	it("pauses and resumes a run through project pause/resume with --run", async () => {
		const { handleProjectCommand } = await import("../src/cli/project-commands.ts");
		const dir = createTempDir("project-cli-pause-");
		const dbPath = join(dir, "runtime.sqlite");
		const setup = await setupRunnableProject(dbPath, "cli-proj-pause");
		const { startMilestoneRun } = await import("../src/core/project-sdk.ts");
		const started = await startMilestoneRun("cli-proj-pause", "m-1", setup.revision, { databasePath: dbPath });
		const runId = started.result.id;
		const output = silenceConsole();
		try {
			process.exitCode = undefined;
			expect(
				await handleProjectCommand([
					"project",
					"pause",
					"cli-proj-pause",
					"--run",
					runId,
					"--expected-revision",
					String(started.revision),
					"--database-path",
					dbPath,
					"--json",
				]),
			).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
			let parsed = JSON.parse(output.logs.join("\n")) as { run: { state: string } };
			expect(parsed.run.state).toBe("paused");

			const pausedService = await ProjectService.open(dbPath);
			const pausedRevision = (await pausedService.getProject("cli-proj-pause"))?.aggregateRevision ?? 0;
			pausedService.close();

			output.logs.length = 0;
			process.exitCode = undefined;
			expect(
				await handleProjectCommand([
					"project",
					"resume",
					"cli-proj-pause",
					"--run",
					runId,
					"--expected-revision",
					String(pausedRevision),
					"--database-path",
					dbPath,
					"--json",
				]),
			).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
			parsed = JSON.parse(output.logs.join("\n")) as { run: { state: string } };
			expect(parsed.run.state).toBe("running");
		} finally {
			output.restore();
			process.exitCode = undefined;
		}
	});

	it("cancels a run through project cancel with --run and keeps legacy pause working", async () => {
		const { handleProjectCommand } = await import("../src/cli/project-commands.ts");
		const dir = createTempDir("project-cli-cancel-");
		const dbPath = join(dir, "runtime.sqlite");
		const setup = await setupRunnableProject(dbPath, "cli-proj-cancel");
		const { startMilestoneRun } = await import("../src/core/project-sdk.ts");
		const started = await startMilestoneRun("cli-proj-cancel", "m-1", setup.revision, { databasePath: dbPath });
		const output = silenceConsole();
		try {
			process.exitCode = undefined;
			expect(
				await handleProjectCommand([
					"project",
					"cancel",
					"cli-proj-cancel",
					"--run",
					started.result.id,
					"--expected-revision",
					String(started.revision),
					"--database-path",
					dbPath,
					"--json",
				]),
			).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
			const parsed = JSON.parse(output.logs.join("\n")) as { run: { state: string } };
			expect(parsed.run.state).toBe("cancelled");

			// project cancel without --run is a usage error, not a run cancel.
			output.logs.length = 0;
			process.exitCode = undefined;
			expect(await handleProjectCommand(["project", "cancel", "cli-proj-cancel", "--database-path", dbPath])).toBe(
				true,
			);
			expect(process.exitCode).toBe(1);
		} finally {
			output.restore();
			process.exitCode = undefined;
		}
	});

	it("fails project run without --milestone and keeps legacy project pause without --run", async () => {
		const { handleProjectCommand } = await import("../src/cli/project-commands.ts");
		const dir = createTempDir("project-cli-legacy-");
		const dbPath = join(dir, "runtime.sqlite");
		const setup = await setupRunnableProject(dbPath, "cli-proj-legacy");
		const output = silenceConsole();
		try {
			process.exitCode = undefined;
			expect(
				await handleProjectCommand([
					"project",
					"run",
					"cli-proj-legacy",
					"--expected-revision",
					String(setup.revision),
					"--database-path",
					dbPath,
				]),
			).toBe(true);
			expect(process.exitCode).toBe(1);

			output.logs.length = 0;
			process.exitCode = undefined;
			expect(
				await handleProjectCommand([
					"project",
					"pause",
					"cli-proj-legacy",
					"--expected-revision",
					String(setup.revision),
					"--database-path",
					dbPath,
					"--json",
				]),
			).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
			const parsed = JSON.parse(output.logs.join("\n")) as { project: { lifecycle: string } };
			expect(parsed.project.lifecycle).toBe("paused");
		} finally {
			output.restore();
			process.exitCode = undefined;
		}
	});
});
