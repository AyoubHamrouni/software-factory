import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostSubstrateAvailable } from "../../../../packages/runtime/test/helpers/sandbox.ts";
import { handleFactoryCommand } from "../../src/cli/factory-commands.ts";

describe("factory command", () => {
	let root: string;
	let repo: string;
	let taskFile: string;
	let errors: string[];
	const task = {
		schemaVersion: 1,
		id: "demo",
		goal: "Do it",
		base: "main",
		allowedPaths: ["./"],
		checks: [{ id: "c", command: "/usr/bin/false", before: "fail" }],
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "factory-command-"));
		repo = join(root, "repo");
		mkdirSync(repo);
		const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
		git("init", "-q", "-b", "main");
		git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "--allow-empty", "-m", "base");
		taskFile = join(root, "task.json");
		writeFileSync(taskFile, JSON.stringify(task));
		errors = [];
		vi.spyOn(console, "error").mockImplementation((message) => void errors.push(String(message)));
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.stubEnv("ENGINEERING_RUNTIME_HOME", join(root, "home"));
		vi.stubEnv("HOME", root);
		vi.stubEnv("OPENAI_API_KEY", "sk-from-the-environment");
	});
	afterEach(() => {
		process.exitCode = undefined;
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	async function exitOf(...args: string[]) {
		expect(await handleFactoryCommand(["factory", ...args])).toBe(true);
		return { code: process.exitCode ?? 0, text: errors.join("\n") };
	}

	it("leaves other commands alone and shows help", async () => {
		expect(await handleFactoryCommand(["project", "list"])).toBe(false);
		expect(await exitOf("--help")).toMatchObject({ code: 0 });
	});

	it.each([
		["an unknown subcommand", ["ship"], /unknown factory command/],
		["a missing option", ["run", "--repo", "."], /--repo and --task are required/],
		["an unknown option", ["run", "--force"], /force/],
	])("exits 3 on %s", async (_name, args, message) => {
		const { code, text } = await exitOf(...args);
		expect(code).toBe(3);
		expect(text).toMatch(message);
	});

	it.each([
		["a missing task file", () => rmSync(taskFile), /Task file does not exist/],
		["a broken task file", () => writeFileSync(taskFile, "{"), /not valid JSON/],
		[
			"an unknown base",
			() => writeFileSync(taskFile, JSON.stringify({ ...task, base: "gone" })),
			/Unknown base commit/,
		],
	])("exits 3 on %s", async (_name, change, message) => {
		change();
		const { code, text } = await exitOf("run", "--repo", repo, "--task", taskFile);
		expect(code).toBe(3);
		expect(text).toMatch(message);
	});

	it.skipIf(!hostSubstrateAvailable())("exits 3 without a stored login, even with an API key set (A14)", async () => {
		const { code, text } = await exitOf("run", "--repo", repo, "--task", taskFile);
		expect(code).toBe(3);
		expect(text).toMatch(/No Pi settings/);
	});
});
