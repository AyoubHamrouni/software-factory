import { homedir } from "node:os";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";

export const DEFAULT_AGENT_TIMEOUT_SECONDS = 900;
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 300;

export interface FactoryCheck {
	id: string;
	command: string;
	args: string[];
	/** Directory the check runs in, relative to the repository root. */
	cwd: string;
	env: Record<string, string>;
	timeoutSeconds: number;
	/** How the check must behave on the base code. A check that already passes there proves nothing. */
	before: "fail" | "pass";
}

export interface FactoryTask {
	id: string;
	goal: string;
	base: string;
	/** Exact files, or directories when the entry ends with "/". */
	allowedPaths: string[];
	/** Extra protected files or directories, same notation. */
	protectedPaths: string[];
	checks: FactoryCheck[];
	/** Directory laid over the control and proof trees; never shown to the agent. */
	heldOut?: string;
	/** Host directories (dependencies) visible read-only in the sandbox at the same path. */
	readOnlyMounts: string[];
	agentTimeoutSeconds: number;
}

export class FactoryTaskError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FactoryTaskError";
	}
}

const TASK_KEYS = [
	"schemaVersion",
	"id",
	"goal",
	"base",
	"allowedPaths",
	"protectedPaths",
	"checks",
	"heldOut",
	"readOnlyMounts",
	"agentTimeoutSeconds",
];
const CHECK_KEYS = ["id", "command", "args", "cwd", "env", "timeoutSeconds", "before"];
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function asObject(value: unknown, where: string, keys: string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new FactoryTaskError(`${where} must be an object`);
	}
	const unknown = Object.keys(value).filter((key) => !keys.includes(key));
	if (unknown.length > 0) throw new FactoryTaskError(`${where} has unknown fields: ${unknown.join(", ")}`);
	return value as Record<string, unknown>;
}

function asText(value: unknown, where: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
		throw new FactoryTaskError(`${where} must be a non-empty string`);
	}
	return value;
}

function asTextList(value: unknown, where: string, allowEmptyItems = false): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new FactoryTaskError(`${where} must be a list of strings`);
	return value.map((item, index) => {
		if (allowEmptyItems && item === "") return "";
		return asText(item, `${where}[${index}]`);
	});
}

function asSeconds(value: unknown, where: string, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 7200) {
		throw new FactoryTaskError(`${where} must be a whole number of seconds from 1 to 7200`);
	}
	return value;
}

/** A path inside the repository, normalised; keeps a trailing "/" (it marks a directory). */
function asRepoPath(value: string, where: string): string {
	const normalised = posix.normalize(value);
	if (posix.isAbsolute(normalised) || normalised === ".." || normalised.startsWith("../") || value.includes("\\")) {
		throw new FactoryTaskError(`${where} must stay inside the repository: '${value}'`);
	}
	return normalised;
}

function parseCheck(value: unknown, index: number): FactoryCheck {
	const where = `checks[${index}]`;
	const raw = asObject(value, where, CHECK_KEYS);
	const id = asText(raw.id, `${where}.id`);
	if (!ID_PATTERN.test(id)) throw new FactoryTaskError(`${where}.id must match ${ID_PATTERN}`);
	if (raw.before !== "fail" && raw.before !== "pass") {
		throw new FactoryTaskError(`${where}.before must be "fail" or "pass": how the check behaves on the base code`);
	}
	const env = raw.env === undefined ? {} : asObject(raw.env, `${where}.env`, Object.keys(raw.env ?? {}));
	for (const [key, item] of Object.entries(env)) {
		if (typeof item !== "string") throw new FactoryTaskError(`${where}.env.${key} must be a string`);
	}
	return {
		id,
		command: asText(raw.command, `${where}.command`),
		args: asTextList(raw.args, `${where}.args`, true),
		cwd: raw.cwd === undefined ? "." : asRepoPath(asText(raw.cwd, `${where}.cwd`), `${where}.cwd`),
		env: env as Record<string, string>,
		timeoutSeconds: asSeconds(raw.timeoutSeconds, `${where}.timeoutSeconds`, DEFAULT_CHECK_TIMEOUT_SECONDS),
		before: raw.before,
	};
}

export function parseFactoryTask(text: string): FactoryTask {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (error) {
		throw new FactoryTaskError(`Task file is not valid JSON: ${(error as Error).message}`);
	}
	const raw = asObject(json, "task", TASK_KEYS);
	if (raw.schemaVersion !== 1) throw new FactoryTaskError("task.schemaVersion must be 1");
	const id = asText(raw.id, "task.id");
	if (!ID_PATTERN.test(id)) throw new FactoryTaskError(`task.id must match ${ID_PATTERN}`);
	const base = asText(raw.base, "task.base");
	if (base.startsWith("-")) throw new FactoryTaskError("task.base must be a commit or branch name");

	const allowedPaths = asTextList(raw.allowedPaths, "task.allowedPaths").map((item) =>
		asRepoPath(item, "task.allowedPaths"),
	);
	if (allowedPaths.length === 0) throw new FactoryTaskError("task.allowedPaths must list at least one path");

	if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
		throw new FactoryTaskError("task.checks must list at least one check");
	}
	const checks = raw.checks.map(parseCheck);
	if (new Set(checks.map((check) => check.id)).size !== checks.length) {
		throw new FactoryTaskError("task.checks ids must be unique");
	}
	if (!checks.some((check) => check.before === "fail")) {
		throw new FactoryTaskError(
			'At least one check needs before: "fail". Checks that already pass on the base code cannot prove the change.',
		);
	}
	return {
		id,
		goal: asText(raw.goal, "task.goal"),
		base,
		allowedPaths,
		protectedPaths: asTextList(raw.protectedPaths, "task.protectedPaths").map((item) =>
			asRepoPath(item, "task.protectedPaths"),
		),
		checks,
		...(raw.heldOut !== undefined ? { heldOut: asText(raw.heldOut, "task.heldOut") } : {}),
		readOnlyMounts: asTextList(raw.readOnlyMounts, "task.readOnlyMounts"),
		agentTimeoutSeconds: asSeconds(
			raw.agentTimeoutSeconds,
			"task.agentTimeoutSeconds",
			DEFAULT_AGENT_TIMEOUT_SECONDS,
		),
	};
}

function contains(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Host directories whose content is a credential or can grant access. */
const SECRET_HOME_ENTRIES = [
	".aws",
	".azure",
	".claude",
	".claude.json",
	".codex",
	".config",
	".docker",
	".engineering-runtime",
	".gnupg",
	".hermes",
	".kube",
	".netrc",
	".npmrc",
	".pi",
	".ssh",
	".supabase",
	".local/share/keyrings",
	".local/share/opencode",
];

/**
 * Refuses a read-only mount that would show the agent credentials or the
 * source repository itself. Pass real (symlink-resolved) paths.
 */
export function assertSafeMount(mount: string, repo: string, home: string = homedir()): void {
	if (!isAbsolute(mount)) throw new FactoryTaskError(`readOnlyMounts must be absolute paths: '${mount}'`);
	const path = resolve(mount);
	if (contains(path, home)) throw new FactoryTaskError(`Refusing to mount '${path}': it contains your home directory`);
	if (contains(path, repo)) {
		throw new FactoryTaskError(`Refusing to mount '${path}': it contains the source repository`);
	}
	for (const root of ["/proc", "/sys", "/dev", "/run", "/var", "/root", "/boot", "/etc", "/usr"]) {
		if (contains(root, path)) throw new FactoryTaskError(`Refusing to mount the system path '${path}'`);
	}
	for (const entry of SECRET_HOME_ENTRIES) {
		const secret = resolve(home, entry);
		if (contains(secret, path) || contains(path, secret)) {
			throw new FactoryTaskError(`Refusing to mount '${path}': it can hold credentials (${secret})`);
		}
	}
}
