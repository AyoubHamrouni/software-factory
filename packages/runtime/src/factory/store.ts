import { execFile } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ChangedFile } from "./rules.ts";
import { FactoryTaskError } from "./task-file.ts";

const execFileAsync = promisify(execFile);

/** The agent left something in the tree the host must not process. */
export class UnsafeTreeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsafeTreeError";
	}
}

/** No user, system or repository-supplied configuration: hooks, filters and signing stay off. */
function gitEnvironment(extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: "/usr/local/bin:/usr/bin:/bin",
		HOME: "/nonexistent",
		LC_ALL: "C",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
		...extra,
	};
}

async function git(args: string[], env: Record<string, string> = {}, cwd?: string): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		env: gitEnvironment(env),
		maxBuffer: 64 * 1024 * 1024,
		...(cwd !== undefined ? { cwd } : {}),
	});
	return stdout;
}

/**
 * A private git directory for one run. It borrows the source repository's
 * objects read-only, so the source is never written to, and it lives outside
 * every tree the agent can reach.
 */
export class FactoryStore {
	readonly repo: string;
	readonly baseCommit: string;
	readonly gitDir: string;
	private readonly runDir: string;

	private constructor(repo: string, baseCommit: string, runDir: string) {
		this.repo = repo;
		this.baseCommit = baseCommit;
		this.runDir = runDir;
		this.gitDir = join(runDir, "store.git");
	}

	static async open(options: { repo: string; base: string; runDir: string }): Promise<FactoryStore> {
		let repo: string;
		let objects: string;
		try {
			repo = realpathSync((await git(["rev-parse", "--show-toplevel"], {}, options.repo)).trimEnd());
			objects = (await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"], {}, repo)).trimEnd();
		} catch {
			throw new FactoryTaskError(`Not a git repository: ${options.repo}`);
		}
		let baseCommit: string;
		try {
			baseCommit = (
				await git(["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`], {}, repo)
			).trim();
		} catch {
			throw new FactoryTaskError(`Unknown base commit '${options.base}' in ${repo}`);
		}
		const store = new FactoryStore(repo, baseCommit, options.runDir);
		mkdirSync(options.runDir, { recursive: true });
		await git(["init", "--quiet", "--bare", "--template=", store.gitDir]);
		mkdirSync(join(store.gitDir, "objects", "info"), { recursive: true });
		writeFileSync(join(store.gitDir, "objects", "info", "alternates"), `${objects}\n`);
		return store;
	}

	private run(args: string[], tree: string, index: string): Promise<string> {
		return git(["--git-dir", this.gitDir, "--work-tree", tree, ...args], { GIT_INDEX_FILE: index }, tree);
	}

	/** Writes a commit's files to a new directory. The directory holds no git metadata. */
	async writeTree(commit: string, name: string): Promise<string> {
		const tree = join(this.runDir, name);
		mkdirSync(tree);
		const index = join(this.runDir, `${name}.index`);
		await this.run(["read-tree", commit], tree, index);
		await this.run(["checkout-index", "--all", "--quiet"], tree, index);
		rmSync(index, { force: true });
		return tree;
	}

	/** Records the agent's tree as one commit on `branch` and returns what changed since the base. */
	async commitTree(
		tree: string,
		branch: string,
		message: string,
	): Promise<{ commit: string; changed: ChangedFile[]; diff: string }> {
		assertNoGitMetadata(tree);
		const index = join(this.runDir, "candidate.index");
		await this.run(["read-tree", this.baseCommit], tree, index);
		await this.run(["add", "--all", "--", "."], tree, index);
		const treeId = (await this.run(["write-tree"], tree, index)).trim();
		rmSync(index, { force: true });
		const names = await git([
			"--git-dir",
			this.gitDir,
			"diff-tree",
			"-r",
			"-z",
			"--no-renames",
			"--name-status",
			this.baseCommit,
			treeId,
		]);
		const identity = { name: "engineering-runtime factory", email: "factory@localhost" };
		const commit = (
			await git(["--git-dir", this.gitDir, "commit-tree", treeId, "-p", this.baseCommit, "-m", message], {
				GIT_AUTHOR_NAME: identity.name,
				GIT_AUTHOR_EMAIL: identity.email,
				GIT_COMMITTER_NAME: identity.name,
				GIT_COMMITTER_EMAIL: identity.email,
			})
		).trim();
		await git(["--git-dir", this.gitDir, "update-ref", `refs/heads/${branch}`, commit]);
		const diff = await git([
			"--git-dir",
			this.gitDir,
			"diff",
			"--no-ext-diff",
			"--no-textconv",
			"--no-renames",
			this.baseCommit,
			commit,
		]);
		return { commit, changed: parseNameStatus(names), diff };
	}
}

function parseNameStatus(output: string): ChangedFile[] {
	const fields = output.split("\0").filter((field) => field.length > 0);
	const changed: ChangedFile[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const status = fields[i] === "A" ? "added" : fields[i] === "D" ? "deleted" : "modified";
		changed.push({ status, path: fields[i + 1] });
	}
	return changed;
}

/** Git would read configuration and hooks from a nested repository, so none may exist. */
function assertNoGitMetadata(tree: string): void {
	const pending = [tree];
	while (pending.length > 0) {
		const directory = pending.pop() as string;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.name.toLowerCase() === ".git") {
				throw new UnsafeTreeError(`The agent created git metadata at '${join(directory, entry.name)}'`);
			}
			if (entry.isDirectory()) pending.push(join(directory, entry.name));
		}
	}
}

/** Regular files under `root`, as relative paths. Symlinks and special files are refused. */
export function listRegularFiles(root: string): string[] {
	if (!existsSync(root) || !statSync(root).isDirectory()) {
		throw new FactoryTaskError(`heldOut is not a directory: ${root}`);
	}
	const files: string[] = [];
	const pending = [""];
	while (pending.length > 0) {
		const directory = pending.pop() as string;
		for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
			const path = directory ? `${directory}/${entry.name}` : entry.name;
			if (entry.isDirectory()) pending.push(path);
			else if (entry.isFile()) files.push(path);
			else throw new FactoryTaskError(`heldOut may hold only regular files: ${path}`);
		}
	}
	return files.sort();
}

/**
 * Copies files over a tree the agent may have shaped. A symlink planted in the
 * tree must not redirect the write to another host path.
 */
export function layOver(source: string, files: string[], tree: string): void {
	for (const file of files) {
		const parts = file.split("/");
		let directory = tree;
		for (const part of parts.slice(0, -1)) {
			directory = join(directory, part);
			const stat = lstatSync(directory, { throwIfNoEntry: false });
			if (!stat) mkdirSync(directory);
			else if (!stat.isDirectory()) {
				throw new UnsafeTreeError(`'${file}' cannot be placed: '${directory}' is not a real directory`);
			}
		}
		const target = join(directory, parts[parts.length - 1]);
		rmSync(target, { recursive: true, force: true });
		copyFileSync(join(source, file), target);
	}
}
