import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@engineering-runtime/providers/compat";
import { TaskStore } from "@engineering-runtime/runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";

describe("EngineeringTask live runtime characterization", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("preserves task identity across transcript restart and gives forks explicit task lineage", async () => {
		const tempDir = join(tmpdir(), `engineering-task-runtime-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "workspace");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
		faux.setResponses([fauxAssistantMessage("first response"), fauxAssistantMessage("fork response")]);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd: runtimeCwd,
			agentDir: runtimeAgentDir,
			sessionManager,
			sessionStartEvent,
			taskId,
			parentTaskId,
		}) => {
			const services = await createAgentSessionServices({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi) => {
							pi.registerProvider(faux.getModel().provider, {
								baseUrl: faux.getModel().baseUrl,
								apiKey: "faux-key",
								api: faux.api,
								models: faux.models,
							});
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
					taskId,
					parentTaskId,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};

		let runtime: AgentSessionRuntime | undefined;
		try {
			runtime = await createAgentSessionRuntime(createRuntime, {
				cwd,
				agentDir,
				sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
			});
			expect(runtime.taskId).toBeDefined();
			const taskId = runtime.taskId!;

			await runtime.session.prompt("first task input");
			await runtime.session.turnEngine.waitForIdle();
			const sessionFile = runtime.session.sessionFile;
			const sessionId = runtime.session.sessionId;
			const restoredMessages = runtime.session.messages;
			expect(sessionFile).toBeDefined();
			expect(restoredMessages.map((message) => message.role)).toEqual(["user", "assistant"]);

			await runtime.dispose();
			runtime = await createAgentSessionRuntime(createRuntime, {
				cwd,
				agentDir,
				sessionManager: SessionManager.open(sessionFile!, join(agentDir, "sessions")),
			});

			expect(runtime.taskId).toBe(taskId);
			expect(runtime.session.sessionId).toBe(sessionId);
			expect(
				runtime.session.messages.map((message) => ({
					role: message.role,
					text:
						"content" in message && Array.isArray(message.content)
							? message.content
									.filter((part) => part.type === "text")
									.map((part) => part.text)
									.join("")
							: "",
				})),
			).toEqual([
				{ role: "user", text: "first task input" },
				{ role: "assistant", text: "first response" },
			]);

			const input = runtime.session.getUserMessagesForForking().at(0);
			expect(input).toBeDefined();
			const fork = await runtime.fork(input!.entryId, { position: "before" });
			expect(fork).toEqual({ cancelled: false, selectedText: "first task input" });
			const forkedTaskId = runtime.taskId!;
			expect(forkedTaskId).not.toBe(taskId);
			expect(runtime.session.sessionId).not.toBe(sessionId);
			expect(runtime.session.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

			await runtime.dispose();
			runtime = undefined;

			const store = await TaskStore.open(join(agentDir, "tasks", "tasks.sqlite"));
			try {
				const task = store.getTask(taskId);
				const forkedTask = store.getTask(forkedTaskId);
				expect(task).toBeDefined();
				expect(task!.sessions.map((session) => session.sessionId)).toEqual([sessionId]);
				expect(forkedTask?.parentTaskId).toBe(taskId);
				expect(forkedTask?.sessions).toHaveLength(1);
				expect(store.rebuildSnapshot(taskId)).toEqual(task);
				expect(store.rebuildSnapshot(forkedTaskId)).toEqual(forkedTask);
				const events = store.getEvents(taskId);
				expect(events.map((event) => event.sequence)).toEqual(
					[...events.map((event) => event.sequence)].sort((a, b) => a - b),
				);
				expect(events.map((event) => event.type)).toEqual([
					"TaskCreated",
					"SessionAttached",
					"ObjectiveUpdated",
					"TaskInputRecorded",
					"ContextObservationRecorded",
					"TaskObservationRecorded",
					"TaskRunSettled",
				]);
				expect(store.getEvents(forkedTaskId).map((event) => event.type)).toEqual([
					"TaskCreated",
					"SessionAttached",
					"ObjectiveUpdated",
					"TaskObservationRecorded",
					"TaskObservationRecorded",
				]);
			} finally {
				store.close();
			}

			// The compatibility projection is deliberately unavailable; task state is
			// sufficient to attach a fresh interactive session and reconstruct context.
			rmSync(sessionFile!, { force: true });
			runtime = await createAgentSessionRuntime(createRuntime, {
				cwd,
				agentDir,
				taskId,
				sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
			});
			expect(runtime.taskId).toBe(taskId);
			expect(runtime.session.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
			expect(runtime.session.messages).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ role: "user", content: [{ type: "text", text: "first task input" }] }),
					expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "first response" }] }),
				]),
			);
		} finally {
			if (runtime) await runtime.dispose();
			faux.unregister();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
