import { compare, valid } from "semver";
import { fetchWithRetry } from "./management-http.ts";
import { getRuntimeUserAgent } from "./runtime-user-agent.ts";

const DEFAULT_LATEST_VERSION_URL = "https://api.github.com/repos/AyoubHamrouni/software-factory/releases/latest";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

export interface LatestRuntimeRelease {
	version: string;
	packageName?: string;
	note?: string;
}

/** Include useful errno details hidden behind Node's generic "fetch failed" error. */
export function formatVersionCheckError(error: unknown): string {
	const rootMessage = error instanceof Error && error.message ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	const causes = cause instanceof AggregateError ? cause.errors : cause === undefined ? [] : [cause];
	const codes = causes
		.map((value) =>
			typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
				? value.code
				: undefined,
		)
		.filter((code): code is string => code !== undefined);

	if (codes.length > 0) return `${rootMessage} (${[...new Set(codes)].join(", ")})`;
	const causeMessage = causes.find(
		(value): value is Error => value instanceof Error && Boolean(value.message),
	)?.message;
	return causeMessage ? `${rootMessage} (cause: ${causeMessage})` : rootMessage;
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = valid(leftVersion.trim());
	const right = valid(rightVersion.trim());
	if (!left || !right) {
		return undefined;
	}
	return compare(left, right);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	if (comparison !== undefined) {
		return comparison > 0;
	}
	return candidateVersion.trim() !== currentVersion.trim();
}

export async function getLatestRuntimeRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestRuntimeRelease | undefined> {
	if (process.env.ENGINEERING_RUNTIME_OFFLINE ?? process.env.PI_OFFLINE) return undefined;
	const versionUrl = process.env.ENGINEERING_RUNTIME_VERSION_URL ?? DEFAULT_LATEST_VERSION_URL;

	const response = await fetchWithRetry(
		versionUrl,
		{
			headers: {
				"User-TurnEngine": getRuntimeUserAgent(currentVersion),
				accept: "application/json",
			},
		},
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
	);
	if (!response.ok) return undefined;

	const data = (await response.json()) as {
		packageName?: unknown;
		version?: unknown;
		tag_name?: unknown;
		note?: unknown;
	};
	const version =
		typeof data.version === "string"
			? data.version.trim()
			: typeof data.tag_name === "string"
				? data.tag_name.trim().replace(/^v/, "")
				: "";
	if (!version) {
		return undefined;
	}
	const packageName =
		typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : undefined;
	const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : undefined;
	return {
		version,
		packageName,
		...(note ? { note } : {}),
	};
}

export async function getLatestRuntimeVersion(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<string | undefined> {
	return (await getLatestRuntimeRelease(currentVersion, options))?.version;
}

export async function checkForNewRuntimeVersion(currentVersion: string): Promise<LatestRuntimeRelease | undefined> {
	if (process.env.ENGINEERING_RUNTIME_SKIP_VERSION_CHECK ?? process.env.PI_SKIP_VERSION_CHECK) return undefined;

	try {
		const latestRelease = await getLatestRuntimeRelease(currentVersion);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
