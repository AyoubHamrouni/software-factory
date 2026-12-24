import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workbenchTestDir = fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = join(workbenchTestDir, "..", "..", "..");
const runtimeSrcRoot = join(repositoryRoot, "packages", "runtime", "src");

function repositoryAnchor(): string {
	const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
		name: string;
	};
	expect(manifest.name).toBe("engineering-runtime");
	return repositoryRoot;
}

const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"]);

function extensionOf(path: string): string {
	const index = path.lastIndexOf(".");
	return index === -1 ? "" : path.slice(index);
}

function sourceFilesUnder(root: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(root)) {
		if (entry === "node_modules" || entry === "dist") continue;
		const path = join(root, entry);
		if (statSync(path).isDirectory()) files.push(...sourceFilesUnder(path));
		else if (sourceExtensions.has(extensionOf(path))) files.push(path);
	}
	return files;
}

describe("workbench architecture guard (Plan 10.2)", () => {
	it("is anchored at the repository root", () => {
		expect(repositoryAnchor()).toBe(repositoryRoot);
	});

	it("runtime has no dependency on workbench or CLI (source-text boundary)", () => {
		repositoryAnchor();
		// Runtime-owned Plan 28 control surfaces expose a workbench-projection API
		// (WorkbenchViewService, /api/v1/workbench/* routes, SDK workbench methods).
		// These files may name that API; they must not import the workbench app.
		// Any other runtime source mentioning workbench still fails below.
		const workbenchApiSurface = new Set([
			join(runtimeSrcRoot, "server", "server.ts"),
			join(runtimeSrcRoot, "server", "views.ts"),
			join(runtimeSrcRoot, "sdk", "client.ts"),
		]);
		const offenders: string[] = [];
		for (const path of sourceFilesUnder(runtimeSrcRoot)) {
			const source = readFileSync(path, "utf8");
			if (/[Ww]orkbench/.test(source) && !workbenchApiSurface.has(path)) {
				offenders.push(`${path}: mentions workbench`);
			}
			if (/@engineering-runtime\/(cli|workbench)/.test(source)) {
				offenders.push(`${path}: imports an outer workspace package`);
			}
			if (/apps\/(cli|workbench)/.test(source)) {
				offenders.push(`${path}: reaches into apps/`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("runtime manifest does not depend on workbench or CLI", () => {
		repositoryAnchor();
		const manifest = JSON.parse(
			readFileSync(join(repositoryRoot, "packages", "runtime", "package.json"), "utf8"),
		) as { dependencies?: Record<string, string> };
		const outer = Object.keys(manifest.dependencies ?? {}).filter(
			(name) => name.startsWith("@engineering-runtime/cli") || name.startsWith("@engineering-runtime/workbench"),
		);
		expect(outer).toEqual([]);
	});

	it("the dependency arrow is workbench -> runtime (declared in the workbench manifest)", () => {
		repositoryAnchor();
		const manifest = JSON.parse(readFileSync(join(repositoryRoot, "apps", "workbench", "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};
		expect(Object.keys(manifest.dependencies ?? {})).toContain("@engineering-runtime/runtime");
	});
});
