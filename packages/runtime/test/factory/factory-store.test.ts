import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactoryStore, layOver, listRegularFiles, UnsafeTreeError } from "../../src/factory/store.ts";

describe("factory store", () => {
	let root: string;
	let repo: string;
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
			cwd: repo,
			encoding: "utf8",
		});
	const snapshot = () =>
		[
			git("for-each-ref"),
			git("status", "--porcelain"),
			git("worktree", "list"),
			readdirSync(join(repo, ".git")).join(),
		].join("|");

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "factory-store-"));
		repo = join(root, "repo");
		mkdirSync(join(repo, "src"), { recursive: true });
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, "src/a.txt"), "one\n");
		writeFileSync(join(repo, "gone.txt"), "x\n");
		writeFileSync(join(repo, ".gitignore"), "ignored/\n");
		git("add", ".");
		git("commit", "-qm", "base");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const open = () => FactoryStore.open({ repo, base: "main", runDir: join(root, "run") });

	it("commits the agent's tree without touching the source repository", async () => {
		const before = snapshot();
		const store = await open();
		const work = await store.writeTree(store.baseCommit, "work");
		expect(existsSync(join(work, ".git"))).toBe(false);
		writeFileSync(join(work, "src/a.txt"), "two\n");
		writeFileSync(join(work, "src/new file.txt"), "n\n");
		rmSync(join(work, "gone.txt"));
		mkdirSync(join(work, "ignored"));
		writeFileSync(join(work, "ignored/cache"), "x");
		const result = await store.commitTree(work, "factory/run-1", "change");
		expect(result.changed).toEqual([
			{ status: "deleted", path: "gone.txt" },
			{ status: "modified", path: "src/a.txt" },
			{ status: "added", path: "src/new file.txt" },
		]);
		const verify = await store.writeTree(result.commit, "verify");
		expect(readFileSync(join(verify, "src/a.txt"), "utf8")).toBe("two\n");
		expect(existsSync(join(verify, "ignored"))).toBe(false);
		expect(snapshot()).toBe(before);
		git("fetch", "-q", store.gitDir, "factory/run-1");
		expect(git("rev-parse", "FETCH_HEAD").trim()).toBe(result.commit);
	});

	it("never runs a filter or hook the agent configured", async () => {
		const store = await open();
		const work = await store.writeTree(store.baseCommit, "work");
		const marker = join(root, "executed");
		writeFileSync(join(work, ".gitattributes"), "* filter=evil\n");
		mkdirSync(join(work, "src/.git/hooks"), { recursive: true });
		writeFileSync(
			join(work, "src/.git/config"),
			`[core]\n\tfsmonitor = touch ${marker}\n[filter "evil"]\n\tclean = touch ${marker}\n`,
		);
		await expect(store.commitTree(work, "factory/run-1", "x")).rejects.toThrow(UnsafeTreeError);
		rmSync(join(work, "src/.git"), { recursive: true });
		writeFileSync(join(work, "src/.git"), "gitdir: /tmp/evil\n");
		await expect(store.commitTree(work, "factory/run-1", "x")).rejects.toThrow(UnsafeTreeError);
		rmSync(join(work, "src/.git"));
		await store.commitTree(work, "factory/run-1", "x");
		expect(existsSync(marker)).toBe(false);
	});

	it("does not follow a planted symlink when placing held-out files", async () => {
		const held = join(root, "held");
		mkdirSync(join(held, "tests"), { recursive: true });
		writeFileSync(join(held, "tests/check.txt"), "held");
		const outside = join(root, "outside");
		mkdirSync(outside);
		const tree = join(root, "tree");
		mkdirSync(tree);
		symlinkSync(outside, join(tree, "tests"));
		expect(() => layOver(held, listRegularFiles(held), tree)).toThrow(UnsafeTreeError);
		expect(readdirSync(outside)).toEqual([]);

		rmSync(join(tree, "tests"));
		mkdirSync(join(tree, "tests"));
		symlinkSync(join(outside, "target"), join(tree, "tests/check.txt"));
		layOver(held, listRegularFiles(held), tree);
		expect(readFileSync(join(tree, "tests/check.txt"), "utf8")).toBe("held");
		expect(readdirSync(outside)).toEqual([]);
	});

	it("refuses unknown bases, non-repositories and symlinked held-out files", async () => {
		await expect(FactoryStore.open({ repo, base: "nope", runDir: join(root, "r1") })).rejects.toThrow(/Unknown base/);
		await expect(FactoryStore.open({ repo: root, base: "main", runDir: join(root, "r2") })).rejects.toThrow(
			/Not a git/,
		);
		const held = join(root, "held");
		mkdirSync(held);
		symlinkSync("/etc/passwd", join(held, "x"));
		expect(() => listRegularFiles(held)).toThrow(/regular files/);
	});
});
