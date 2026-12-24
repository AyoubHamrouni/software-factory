import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The agent's file access. The agent shapes the tree, so every path is resolved
 * to its real location before use, and only regular files are opened.
 */
export class WorkspaceFiles {
	private readonly root: string;

	/** `root` must be a real path (no symlinks). */
	constructor(root: string) {
		this.root = root;
	}

	private assertInside(path: string): string {
		const inside = relative(this.root, path);
		if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
			throw new Error("Refused: the path is outside the workspace");
		}
		return path;
	}

	/** Refuses the path as written first, so nothing outside can be probed through error messages. */
	private async real(path: string): Promise<string> {
		this.assertInside(path);
		return this.assertInside(await realpath(path));
	}

	private async openRegular(path: string, flags: number): Promise<FileHandle> {
		// O_NONBLOCK: opening a named pipe must fail or return, never hang.
		const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
		if ((await file.stat()).isFile()) return file;
		await file.close();
		throw new Error("Refused: not a regular file");
	}

	async access(path: string): Promise<void> {
		await (await this.openRegular(await this.real(path), constants.O_RDONLY)).close();
	}

	async read(path: string): Promise<Buffer> {
		const file = await this.openRegular(await this.real(path), constants.O_RDONLY);
		try {
			if ((await file.stat()).size > MAX_FILE_BYTES) throw new Error("Refused: the file is larger than 10 MB");
			return await file.readFile();
		} finally {
			await file.close();
		}
	}

	async write(path: string, content: string): Promise<void> {
		this.assertInside(path);
		let target = join(await this.real(dirname(path)), basename(path));
		// An existing link may point to another file in the workspace; a dangling one is refused by realpath.
		if (await lstat(target).catch(() => undefined)) target = await this.real(target);
		const file = await this.openRegular(target, constants.O_WRONLY | constants.O_CREAT);
		try {
			await file.truncate();
			await file.writeFile(content);
		} finally {
			await file.close();
		}
	}

	async makeDirectory(path: string): Promise<void> {
		this.assertInside(path);
		let existing = path;
		while (!(await lstat(existing).catch(() => undefined))) existing = dirname(existing);
		const real = await this.real(existing);
		await mkdir(join(real, relative(existing, path)), { recursive: true });
	}
}
