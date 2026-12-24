import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CapabilityGrant } from "@engineering-runtime/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostSubstrateAvailable } from "../../../../packages/runtime/test/helpers/sandbox.ts";
import { createPiAgent, openPiLogin } from "../../src/core/factory/pi-agent.ts";
import { factoryTaskPrompt } from "../../src/core/factory/prompt.ts";

describe.skipIf(!hostSubstrateAvailable())("factory Pi agent", () => {
	let root: string;
	let workspace: string;
	let outside: string;
	let faux: FauxProviderHandle;
	let runtime: ModelRuntime;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "factory-pi-")));
		workspace = join(root, "work");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src/a.txt"), "inside\n");
		outside = join(root, "secret.txt");
		writeFileSync(outside, "TOP-SECRET\n");
		faux = fauxProvider();
		runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
		runtime.registerNativeProvider(faux.provider);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const grant = (): CapabilityGrant => ({
		taskId: "t",
		issuedBy: "external-authority",
		capabilities: new Set(["filesystem.read", "filesystem.write", "process.execute"]),
		filesystemScope: { workspaceRoot: workspace },
	});

	const context = () => ({
		workspace,
		goal: "Do it",
		allowedPaths: ["src/"],
		protectedPaths: [],
		checks: [{ id: "c", command: "true", args: [], cwd: ".", env: {} }],
		hasHeldOutFiles: true,
		readOnlyMounts: [] as string[],
	});

	/** Lets the fake model make these calls, one per turn, and returns what each tool answered. */
	async function calls(...list: [string, Record<string, unknown>][]) {
		const answers: string[] = [];
		let prompt = "";
		const record = (context: { messages: unknown[] }) => {
			prompt ||= JSON.stringify(context);
			const last = context.messages.at(-1) as { role: string; content?: unknown } | undefined;
			if (last?.role === "toolResult") answers.push(JSON.stringify(last.content));
		};
		faux.setResponses([
			...list.map(([name, input]) => (context: { messages: unknown[] }) => {
				record(context);
				return fauxAssistantMessage(fauxToolCall(name, input as never), { stopReason: "toolUse" });
			}),
			(context: { messages: unknown[] }) => {
				record(context);
				return fauxAssistantMessage("All done");
			},
		]);
		const agent = createPiAgent(context(), { runtime, model: faux.getModel() as never });
		const result = await agent.execute({ taskId: "t", runId: "r", grant: grant() });
		return { answers, result, agent, prompt };
	}

	it("reads, edits, writes and runs commands in the workspace", async () => {
		const { answers, result, agent } = await calls(
			["read", { path: "src/a.txt" }],
			["edit", { path: "src/a.txt", edits: [{ oldText: "inside", newText: "changed" }] }],
			["write", { path: "src/new/b.txt", content: "b\n" }],
			["bash", { command: "cat src/a.txt src/new/b.txt && echo made > src/c.txt" }],
		);
		expect(result.outcome).toBe("completed");
		expect(answers[0]).toContain("inside");
		expect(answers[3]).toContain("changed\\nb");
		expect(readFileSync(join(workspace, "src/c.txt"), "utf8")).toBe("made\n");
		expect(agent.summary).toMatchObject({ claim: "All done", toolCalls: 4 });
		expect(agent.summary.tokens).toBeGreaterThan(0);
	});

	it("refuses every file path that leaves the workspace", async () => {
		symlinkSync(outside, join(workspace, "src/link"));
		symlinkSync(root, join(workspace, "src/dir"));
		symlinkSync(join(root, "created.txt"), join(workspace, "src/dangling"));
		const edit = { edits: [{ oldText: "TOP", newText: "X" }] };
		const { answers } = await calls(
			["read", { path: outside }],
			["read", { path: "../secret.txt" }],
			["read", { path: `file://${outside}` }],
			["read", { path: "~/.bashrc" }],
			["read", { path: "src/link" }],
			["read", { path: "src/dir/secret.txt" }],
			["write", { path: "src/link", content: "owned" }],
			["write", { path: "src/dir/created.txt", content: "owned" }],
			["write", { path: "src/dangling", content: "owned" }],
			["write", { path: "src/dir/new/deep.txt", content: "owned" }],
			["edit", { path: "src/link", ...edit }],
			["edit", { path: outside, ...edit }],
		);
		expect(answers).toHaveLength(12);
		expect(answers.join()).not.toContain("TOP-SECRET");
		expect(readFileSync(outside, "utf8")).toBe("TOP-SECRET\n");
		expect(existsSync(join(root, "created.txt"))).toBe(false);
		expect(existsSync(join(root, "new"))).toBe(false);
	});

	it("does not hang on a named pipe and does not read one", async () => {
		execFileSync("mkfifo", [join(workspace, "src/pipe")]);
		const { answers, result } = await calls(
			["read", { path: "src/pipe" }],
			["write", { path: "src/pipe", content: "x" }],
		);
		expect(result.outcome).toBe("completed");
		expect(answers[0]).toContain("not a regular file");
	});

	it("gives commands no home folder, host files, environment or network", async () => {
		vi.stubEnv("FACTORY_SECRET", "TOP-SECRET");
		const { answers } = await calls(
			["bash", { command: `cat ${outside} ${homedir()}/.pi/agent/auth.json; ls ${homedir()} ${root}` }],
			["bash", { command: "env" }],
			[
				"bash",
				{
					command:
						"node -e \"fetch('http://1.1.1.1').then(() => console.log('ONLINE'), () => console.log('offline'))\"",
				},
			],
			["bash", { command: "echo x > /etc/owned; echo x > /usr/owned; ln src/a.txt /tmp/a; id -u" }],
		);
		expect(answers.join()).not.toContain("TOP-SECRET");
		expect(answers.join()).not.toContain("secret.txt\\n");
		expect(answers[2]).toContain("offline");
		expect(answers[3]).toMatch(/Read-only file system|Permission denied/);
	});

	it("does not follow a hard link swapped in by a command to a file it cannot reach", async () => {
		linkSync(outside, join(root, "other-name"));
		const { answers } = await calls(["bash", { command: `ln ${outside} src/hard; ls src` }]);
		expect(answers[0]).not.toContain("hard\\n");
	});

	it("tells the model the task, but no global instructions or held-out details", async () => {
		writeFileSync(join(root, "AGENTS.md"), "PARENT-RULES");
		writeFileSync(join(workspace, "AGENTS.md"), "REPO-RULES");
		const { prompt } = await calls(["bash", { command: "true" }]);
		expect(prompt).toContain("Do it");
		expect(prompt).toContain("REPO-RULES");
		expect(prompt).not.toContain("PARENT-RULES");
		const text = factoryTaskPrompt(context());
		expect(text).toContain("not shown to you");
	});

	it("stops at the tool call limit", async () => {
		const { result, agent } = await calls(
			...Array.from({ length: 205 }, (): [string, Record<string, unknown>] => ["read", { path: "src/a.txt" }]),
		);
		expect(result).toMatchObject({ outcome: "failed", reason: expect.stringContaining("200 tool calls") });
		expect(agent.summary.toolCalls).toBe(201);
	});

	it("stops a running command when cancelled", async () => {
		const controller = new AbortController();
		faux.setResponses([
			() => {
				setTimeout(() => controller.abort(), 500);
				return fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 60" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("never"),
		]);
		const agent = createPiAgent(context(), { runtime, model: faux.getModel() as never });
		const started = Date.now();
		const result = await agent.execute({ taskId: "t", runId: "r", grant: grant(), signal: controller.signal });
		expect(result.outcome).toBe("failed");
		expect(Date.now() - started).toBeLessThan(10_000);
	});

	it("reports a model error as a failure", async () => {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" })]);
		const agent = createPiAgent(context(), { runtime, model: faux.getModel() as never });
		expect(await agent.execute({ taskId: "t", runId: "r", grant: grant() })).toMatchObject({
			outcome: "failed",
			reason: "invalid request",
		});
	});
});

describe("factory Pi login (A14)", () => {
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "factory-login-"));
		vi.stubEnv("OPENAI_API_KEY", "sk-from-the-environment");
	});
	afterEach(() => rmSync(agentDir, { recursive: true, force: true }));
	const save = (name: string, value: unknown) => writeFileSync(join(agentDir, name), JSON.stringify(value));

	it("refuses to start without settings, without a login, or with an API key", async () => {
		await expect(openPiLogin(agentDir)).rejects.toThrow(/No Pi settings/);
		save("settings.json", {});
		await expect(openPiLogin(agentDir)).rejects.toThrow(/no default model/);
		save("settings.json", { defaultProvider: "openai", defaultModel: "gpt-6.1-sol" });
		await expect(openPiLogin(agentDir)).rejects.toThrow(/No stored subscription login/);
		save("auth.json", { openai: { type: "api_key", key: "sk-stored" } });
		await expect(openPiLogin(agentDir)).rejects.toThrow(/No stored subscription login/);
	});

	it("refuses a login that can no longer be refreshed", async () => {
		save("settings.json", { defaultProvider: "openai", defaultModel: "gpt-6.1-sol" });
		save("auth.json", {
			openai: { type: "oauth", access: "a", refresh: "r", expires: 1, clientId: "c", scopes: [] },
		});
		vi.stubGlobal("fetch", async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
		try {
			await expect(openPiLogin(agentDir)).rejects.toThrow(/no longer works.*invalid_grant/s);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("uses the stored subscription login and default model", async () => {
		save("settings.json", { defaultProvider: "openai", defaultModel: "gpt-6.1-sol" });
		save("auth.json", { openai: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 } });
		const { runtime, model } = await openPiLogin(agentDir);
		expect(model.id).toBe("gpt-6.1-sol");
		expect(runtime.isUsingOAuth("openai")).toBe(true);
		await runtime.dispose();
	});
});
