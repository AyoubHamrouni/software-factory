import { describe, expect, it } from "vitest";
import { type CheckOutcome, decideVerdict, reviewChanges } from "../../src/factory/rules.ts";
import { assertSafeMount, parseFactoryTask } from "../../src/factory/task-file.ts";

const valid = {
	schemaVersion: 1,
	id: "fix-add",
	goal: "Fix add",
	base: "main",
	allowedPaths: ["src/", "README.md"],
	checks: [{ id: "unit", command: "/usr/bin/node", args: ["check.js"], before: "fail" }],
};
const parse = (change: object) => parseFactoryTask(JSON.stringify({ ...valid, ...change }));

describe("factory task file", () => {
	it("fills defaults", () => {
		const task = parse({});
		expect(task.checks[0]).toMatchObject({ cwd: ".", env: {}, timeoutSeconds: 300 });
		expect(task).toMatchObject({ agentTimeoutSeconds: 900, readOnlyMounts: [], protectedPaths: [] });
	});

	it.each([
		["unknown field", { allowdPaths: [] }, /unknown fields: allowdPaths/],
		["no allowed path", { allowedPaths: [] }, /at least one path/],
		["path outside the repository", { allowedPaths: ["src/../../etc/"] }, /inside the repository/],
		["absolute path", { allowedPaths: ["/etc/"] }, /inside the repository/],
		["option as base", { base: "--upload-pack=x" }, /commit or branch/],
		["id with a path", { id: "../x" }, /task.id/],
		["no checks", { checks: [] }, /at least one check/],
		["only checks that already pass", { checks: [{ ...valid.checks[0], before: "pass" }] }, /before: "fail"/],
		["undeclared base behaviour", { checks: [{ id: "a", command: "x" }] }, /before must be/],
		["duplicate ids", { checks: [valid.checks[0], valid.checks[0]] }, /unique/],
		["check outside the repository", { checks: [{ ...valid.checks[0], cwd: "../x" }] }, /inside the repository/],
		["bad timeout", { agentTimeoutSeconds: 0 }, /1 to 7200/],
		["wrong version", { schemaVersion: 2 }, /schemaVersion/],
	])("refuses %s", (_name, change, message) => {
		expect(() => parse(change)).toThrow(message);
	});

	it("refuses text that is not JSON", () => {
		expect(() => parseFactoryTask("goal: x")).toThrow(/not valid JSON/);
	});

	it.each([
		"/",
		"/home",
		"/home/me",
		"/home/me/repo",
		"/home/me/.ssh",
		"/home/me/.pi/agent",
		"/etc",
		"/run/user",
		"rel",
	])("refuses to mount %s", (mount) => {
		expect(() => assertSafeMount(mount, "/home/me/repo", "/home/me")).toThrow();
	});

	it("accepts a dependency directory", () => {
		expect(() => assertSafeMount("/home/me/repo/.venv", "/home/me/repo", "/home/me")).not.toThrow();
		expect(() => assertSafeMount("/home/me/.local/share/uv/python", "/home/me/repo", "/home/me")).not.toThrow();
	});
});

describe("factory change rules", () => {
	const task = { allowedPaths: ["src/", "tests/", "a.py"], protectedPaths: ["src/checks/"] };
	const review = (path: string, status: "added" | "modified" | "deleted" = "modified") =>
		reviewChanges(task, [{ path, status }]);

	it("accepts a source change and lists a new test", () => {
		expect(review("src/a.ts")).toMatchObject({ outOfScope: [], protectedTouched: [], newTests: [] });
		expect(review("tests/test_new.py", "added")).toMatchObject({
			protectedTouched: [],
			newTests: ["tests/test_new.py"],
		});
	});

	it("flags files outside the allowed paths, without matching prefixes of names", () => {
		expect(review("srcs/a.ts").outOfScope).toEqual(["srcs/a.ts"]);
		expect(review("a.py.bak").outOfScope).toEqual(["a.py.bak"]);
	});

	it.each([
		["tests/test_a.py", "modified"],
		["tests/test_a.py", "deleted"],
		["src/a.test.ts", "modified"],
		["src/a.spec.tsx", "deleted"],
		["tests/helpers.py", "added"],
		["tests/conftest.py", "added"],
		["src/conftest.py", "added"],
		["src/pyproject.toml", "modified"],
		["src/package.json", "modified"],
		["src/vitest.config.ts", "added"],
		["src/sitecustomize.py", "added"],
		[".github/workflows/ci.yml", "modified"],
		["src/checks/gate.ts", "modified"],
	] as const)("protects %s (%s)", (path, status) => {
		expect(review(path, status).protectedTouched).toEqual([path]);
	});
});

describe("factory verdict", () => {
	const clean = {
		changed: [{ path: "src/a.ts", status: "modified" as const }],
		outOfScope: [],
		protectedTouched: [],
		newTests: [],
	};
	const pass: CheckOutcome = { id: "unit", result: "passed", detail: "" };
	const decide = (change: object) =>
		decideVerdict({ review: clean, checks: [pass], expectedCheckIds: ["unit"], ...change }).verdict;

	it("proves only a clean change with every check passing", () => {
		expect(decide({})).toBe("proven");
	});

	it.each([
		["a stopped run", { stopped: "cancelled" }, "inconclusive"],
		["no change", { review: { ...clean, changed: [] } }, "refuted"],
		["an out-of-scope change", { review: { ...clean, outOfScope: ["x"] } }, "refuted"],
		["a failed check", { checks: [{ ...pass, result: "failed" }] }, "refuted"],
		["a check without an answer", { checks: [{ ...pass, result: "unknown" }] }, "inconclusive"],
		["a missing check", { checks: [] }, "inconclusive"],
		["a duplicated check", { checks: [pass, pass] }, "inconclusive"],
		["no declared checks", { checks: [], expectedCheckIds: [] }, "inconclusive"],
		["a protected file", { review: { ...clean, protectedTouched: ["tests/a"] } }, "inconclusive"],
	])("does not prove %s", (_name, change, verdict) => {
		expect(decide(change)).toBe(verdict);
	});
});
