import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export const workspaceSourcePaths = {
	runtimeIndex: fileURLToPath(new URL("./packages/runtime/src/index.ts", import.meta.url)),
	telemetryIndex: fileURLToPath(new URL("./packages/observability/src/index.ts", import.meta.url)),
	telemetryTesting: fileURLToPath(new URL("./packages/observability/src/testing/index.ts", import.meta.url)),
	aiIndex: fileURLToPath(new URL("./packages/providers/src/index.ts", import.meta.url)),
	aiCompat: fileURLToPath(new URL("./packages/providers/src/compat.ts", import.meta.url)),
	aiOAuth: fileURLToPath(new URL("./packages/providers/src/oauth.ts", import.meta.url)),
	aiProviders: fileURLToPath(new URL("./packages/providers/src/providers", import.meta.url)),
	aiUtils: fileURLToPath(new URL("./packages/providers/src/utils", import.meta.url)),
	codingAgentIndex: fileURLToPath(new URL("./apps/cli/src/index.ts", import.meta.url)),
	tuiIndex: fileURLToPath(new URL("./packages/tui/src/index.ts", import.meta.url)),
} as const;

export default defineConfig({
	resolve: {
		alias: [
			{ find: /^@engineering-runtime\/runtime$/, replacement: workspaceSourcePaths.runtimeIndex },
			{ find: /^@engineering-runtime\/observability$/, replacement: workspaceSourcePaths.telemetryIndex },
			{ find: /^@engineering-runtime\/observability\/testing$/, replacement: workspaceSourcePaths.telemetryTesting },
			{ find: /^@engineering-runtime\/providers$/, replacement: workspaceSourcePaths.aiIndex },
			{ find: /^@engineering-runtime\/providers\/compat$/, replacement: workspaceSourcePaths.aiCompat },
			{ find: /^@engineering-runtime\/providers\/oauth$/, replacement: workspaceSourcePaths.aiOAuth },
			{
				find: /^@engineering-runtime\/providers\/utils\/(.+)$/,
				replacement: `${workspaceSourcePaths.aiUtils}/$1.ts`,
			},
			{
				find: /^@engineering-runtime\/providers\/providers\/(.+)$/,
				replacement: `${workspaceSourcePaths.aiProviders}/$1.ts`,
			},
			{ find: /^@engineering-runtime\/tui$/, replacement: workspaceSourcePaths.tuiIndex },
		],
	},
	test: {
		exclude: [...configDefaults.exclude, "**/fixtures/**"],
	},
});
