import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { installRuntimeConsumer, packReleasePackages, smokeTestRuntimeConsumer } from "./runtime-consumer.mjs";

const runtimePackageName = "@engineering-runtime/cli";
const runtimeCorePackageName = "@engineering-runtime/runtime";
const devPackages = ["pi-client", "pi-protocol", "pi-server"].map((name) => `@earendil-works/${name}`);

function createFixture(t, { importServer = false, declareServer = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), "engineering-runtime-consumer-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const packages = [runtimePackageName, runtimeCorePackageName, ...devPackages].map((name) => ({
		name,
		directory: join(root, "packages", name.split("/")[1]),
	}));
	for (const pkg of packages) {
		const isCli = pkg.name === runtimePackageName;
		const isRuntime = pkg.name === runtimeCorePackageName;
		const manifest = {
			name: pkg.name,
			version: "1.0.0",
			type: "module",
			exports: isCli ? {
				".": "./dist/index.js",
				"./client": { source: "./src/client/index.ts" },
				"./experimental/plugin": { source: "./src/experimental/plugin.ts" },
			} : "./dist/index.js",
			...(isCli ? {
				bin: { "engineering-runtime": "dist/bundle/cli.js" },
				dependencies: {
					[runtimeCorePackageName]: "1.0.0",
					...(declareServer ? { "@earendil-works/pi-server": "1.0.0" } : {}),
				},
				devDependencies: Object.fromEntries(devPackages.map((name) => [name, "1.0.0"])),
			} : {}),
		};
		const files = {
			"package.json": JSON.stringify(manifest),
			"dist/index.js": isCli ? `
${importServer ? 'import "@earendil-works/pi-server";' : ""}
import { marker } from "@engineering-runtime/runtime";
if (marker !== "local runtime tarball") throw new Error("Wrong runtime artifact");
export function createAgentSession() {}
export class SessionManager { static inMemory() {} }
export class ModelRuntime { static create() {} }
export function verifySecurityDiff() {}
export function runSecurityDoctor() {}
export function initSecurityPolicy() {}
export function readSecurityBundle() {}
export const CERTIFIED_TOOLCHAIN_LOCK = { targetPlatform: { status: "certified" } };
` : isRuntime ? 'export const marker = "local runtime tarball";' : "export {};",
			...(isCli ? {
				"dist/cli.js": 'if (process.argv.includes("doctor")) console.log(JSON.stringify({ status: "ok" })); else console.log("1.0.0");',
				"dist/bundle/cli.js": 'if (process.argv.includes("doctor")) console.log(JSON.stringify({ status: "ok" })); else console.log("1.0.0");',
			} : {}),
		};
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(pkg.directory, path)), { recursive: true });
			writeFileSync(join(pkg.directory, path), content);
		}
	}
	const tarballs = packReleasePackages(packages, join(root, "tarballs"));
	const directory = join(root, "consumer");
	installRuntimeConsumer(directory, tarballs);
	return directory;
}

// #9132: installing every tarball directly hid undeclared runtime imports.
test("installs only the runtime CLI directly and uses overrides only for declared runtime dependencies", (t) => {
	const directory = createFixture(t);
	const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	assert.deepEqual(Object.keys(manifest.dependencies), [runtimePackageName]);
	for (const name of devPackages) {
		assert.ok(manifest.overrides[name]);
		assert.equal(existsSync(join(directory, "node_modules", name)), false);
	}
	smokeTestRuntimeConsumer(directory);

	const nested = join(directory, "node_modules", runtimePackageName, "node_modules/@earendil-works/pi-server");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(nested, "package.json"), JSON.stringify({ name: "@earendil-works/pi-server", version: "1.0.0" }));
	assert.throws(() => smokeTestRuntimeConsumer(directory), /pi-server must not be installed/);
	rmSync(nested, { recursive: true });

	const experimental = join(directory, "node_modules", runtimePackageName, "dist/experimental");
	mkdirSync(experimental);
	assert.throws(() => smokeTestRuntimeConsumer(directory), /contains development-only code/);
});

// #9132: smoke-test the public SDK, not just a bundled CLI that hides missing imports.
test("fails when the SDK imports an undeclared server despite a working CLI", (t) => {
	const directory = createFixture(t, { importServer: true });
	assert.throws(() => smokeTestRuntimeConsumer(directory), /Cannot find package '@earendil-works\/pi-server'/);
});

test("fails if a development-only dependency is added back to the published dependency tree", (t) => {
	const directory = createFixture(t, { declareServer: true });
	assert.throws(() => smokeTestRuntimeConsumer(directory), /pi-server must not be installed/);
});
