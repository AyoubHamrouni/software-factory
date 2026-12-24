import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findPackageDirectories } from "./package-workspaces.mjs";

export function getPublicWorkspacePackages(roots = ["packages", "apps"]) {
	const workspaceRoots = Array.isArray(roots) ? roots : [roots];
	return workspaceRoots
		.flatMap((root) => findPackageDirectories(root))
		.map((directory) => ({
			directory,
			...JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
		}))
		.filter((pkg) => pkg.private !== true)
		.map(({ directory, name, version }) => ({ directory, name, version }));
}
