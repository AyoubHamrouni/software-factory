import { readFileSync } from "node:fs";
import { stripBom } from "../utils/text.ts";

export interface ResourcePackageManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
}

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readResourcePackageManifest(packageJsonPath: string): ResourcePackageManifest | null {
	try {
		const pkg: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (!isObject(pkg)) {
			return null;
		}
		// `pi` is retained only as an import-compatibility key for existing extension packages.
		const resources = isObject(pkg.engineeringRuntime) ? pkg.engineeringRuntime : pkg.pi;
		if (!isObject(resources)) return null;

		const manifest: ResourcePackageManifest = {};
		for (const field of RESOURCE_FIELDS) {
			const entries = resources[field];
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				manifest[field] = entries;
			}
		}
		return manifest;
	} catch {
		return null;
	}
}
