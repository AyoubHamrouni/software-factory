import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installRuntimeConsumer } from "./runtime-consumer.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const buildScript = join(repoRoot, "scripts", "build-release-candidate.mjs");

test("release candidate generation, integrity, manifests, and consumer installation", async (t) => {
	const outputDir = mkdtempSync(join(tmpdir(), "engineering-runtime-rc-test-"));
	t.after(() => rmSync(outputDir, { recursive: true, force: true }));

	// 1. Execute build-release-candidate.mjs targeting temporary output directory
	const buildResult = spawnSync(
		process.execPath,
		[buildScript, "--output-dir", outputDir, "--skip-build"],
		{
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 120_000,
		},
	);
	assert.equal(
		buildResult.status,
		0,
		`build-release-candidate.mjs failed:\nstdout:\n${buildResult.stdout}\nstderr:\n${buildResult.stderr}`,
	);

	// 2. Verify all generated files exist
	const binHost = join(outputDir, "bin", "execution-host");
	assert.ok(existsSync(binHost), "bin/execution-host must exist");
	const binStat = statSync(binHost);
	assert.notEqual(binStat.mode & 0o111, 0, "bin/execution-host must be executable");

	const toolchainPath = join(outputDir, "toolchain-manifest.json");
	assert.ok(existsSync(toolchainPath), "toolchain-manifest.json must exist");

	const sbomPath = join(outputDir, "sbom.json");
	assert.ok(existsSync(sbomPath), "sbom.json must exist");

	const matrixPath = join(outputDir, "supported-platform-matrix.json");
	assert.ok(existsSync(matrixPath), "supported-platform-matrix.json must exist");

	const checksumsPath = join(outputDir, "checksums.sha256");
	assert.ok(existsSync(checksumsPath), "checksums.sha256 must exist");

	const installDocPath = join(outputDir, "INSTALL.md");
	assert.ok(existsSync(installDocPath), "INSTALL.md must exist");

	const noticesPath = join(outputDir, "THIRD_PARTY_NOTICES.md");
	assert.ok(existsSync(noticesPath), "THIRD_PARTY_NOTICES.md must exist");

	const licensePath = join(outputDir, "LICENSE");
	assert.ok(existsSync(licensePath), "LICENSE must exist");

	const packagesDir = join(outputDir, "packages");
	assert.ok(existsSync(packagesDir), "packages directory must exist");
	const tarballFiles = readdirSync(packagesDir).filter((f) => f.endsWith(".tgz"));
	assert.ok(tarballFiles.length >= 5, "at least 5 public package tarballs must be generated");

	const expectedTarballs = [
		"engineering-runtime-cli",
		"engineering-runtime-observability",
		"engineering-runtime-providers",
		"engineering-runtime-runtime",
		"engineering-runtime-tui",
	];
	for (const expected of expectedTarballs) {
		assert.ok(
			tarballFiles.some((f) => f.startsWith(expected)),
			`Missing tarball for ${expected}`,
		);
	}

	// 3. Verify toolchain-manifest.json
	const toolchain = JSON.parse(readFileSync(toolchainPath, "utf8"));
	assert.ok(typeof toolchain.nodeVersion === "string" && toolchain.nodeVersion.startsWith("v"));
	assert.ok(typeof toolchain.npmVersion === "string" && toolchain.npmVersion.length > 0);
	assert.ok(typeof toolchain.rustcVersion === "string" && toolchain.rustcVersion.includes("rustc"));
	assert.ok(typeof toolchain.gitRevision === "string" && toolchain.gitRevision.length > 0);
	assert.equal(toolchain.platform, process.platform);
	assert.equal(toolchain.arch, process.arch);
	assert.ok(!Number.isNaN(Date.parse(toolchain.buildTimestamp)));

	// 4. Verify sbom.json
	const sbom = JSON.parse(readFileSync(sbomPath, "utf8"));
	assert.ok(typeof sbom.repositoryUrl === "string" && sbom.repositoryUrl.length > 0);
	assert.ok(Array.isArray(sbom.components) && sbom.components.length >= 6);
	for (const comp of sbom.components) {
		assert.ok(comp.name, "Component must have a name");
		assert.ok(comp.version, "Component must have a version");
		assert.ok(comp.license, "Component must have a license");
	}
	assert.ok(sbom.components.some((c) => c.name === "execution-host"));
	assert.ok(sbom.components.some((c) => c.name === "@engineering-runtime/cli"));
	assert.ok(sbom.components.some((c) => c.name === "@engineering-runtime/runtime"));

	// 5. Verify supported-platform-matrix.json
	const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
	assert.equal(matrix.targetPlatform.platform, "linux");
	assert.equal(matrix.targetPlatform.arch, "x64");
	assert.equal(matrix.targetPlatform.status, "certified");
	assert.equal(matrix.targetPlatform.confinement.engine, "bwrap");
	assert.ok(matrix.targetPlatform.isolationLevels.filesystem);
	assert.ok(matrix.targetPlatform.isolationLevels.network);
	assert.ok(matrix.targetPlatform.isolationLevels.process);
	assert.ok(Array.isArray(matrix.platforms));
	assert.ok(matrix.platforms.some((p) => p.platform === "linux" && p.status === "certified"));
	assert.ok(matrix.platforms.some((p) => p.platform === "darwin"));
	assert.ok(matrix.platforms.some((p) => p.platform === "win32"));

	// 6. Verify INSTALL.md content
	const installContent = readFileSync(installDocPath, "utf8");
	assert.ok(installContent.includes("Clean-Machine Installation"));
	assert.ok(installContent.includes("Doctor -> Policy -> Verify -> Governed Task -> Report"));
	assert.ok(installContent.includes("Rollback and Uninstallation"));
	assert.ok(installContent.includes("security doctor --json"));

	// 7. Re-verify SHA-256 digests against checksums.sha256
	const checksumLines = readFileSync(checksumsPath, "utf8")
		.trim()
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	assert.ok(checksumLines.length >= 6, "checksums file must contain all packages and host binary");

	const hashedPaths = new Set();
	for (const line of checksumLines) {
		const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
		assert.ok(match, `Invalid line in checksums.sha256: ${line}`);
		const [, recordedHash, relPath] = match;
		const fullPath = join(outputDir, relPath);
		assert.ok(existsSync(fullPath), `Hashed file not found: ${fullPath}`);
		const content = readFileSync(fullPath);
		const computedHash = createHash("sha256").update(content).digest("hex");
		assert.equal(computedHash, recordedHash, `Hash mismatch for ${relPath}`);
		hashedPaths.add(relPath);
	}
	assert.ok(hashedPaths.has("bin/execution-host"), "bin/execution-host must be present in checksums");
	for (const tarball of tarballFiles) {
		assert.ok(
			hashedPaths.has(`packages/${tarball}`),
			`packages/${tarball} must be present in checksums`,
		);
	}

	// 8. Verify the packed CLI can be installed and executed on an isolated clean consumer directory
	const consumerDir = mkdtempSync(join(tmpdir(), "engineering-runtime-consumer-rc-test-"));
	t.after(() => rmSync(consumerDir, { recursive: true, force: true }));

	const packageTarballs = new Map();
	for (const file of tarballFiles) {
		const fullPath = join(packagesDir, file);
		if (file.startsWith("engineering-runtime-cli-")) {
			packageTarballs.set("@engineering-runtime/cli", fullPath);
		} else if (file.startsWith("engineering-runtime-observability-")) {
			packageTarballs.set("@engineering-runtime/observability", fullPath);
		} else if (file.startsWith("engineering-runtime-providers-")) {
			packageTarballs.set("@engineering-runtime/providers", fullPath);
		} else if (file.startsWith("engineering-runtime-runtime-")) {
			packageTarballs.set("@engineering-runtime/runtime", fullPath);
		} else if (file.startsWith("engineering-runtime-tui-")) {
			packageTarballs.set("@engineering-runtime/tui", fullPath);
		}
	}
	assert.equal(packageTarballs.size, 5, "All 5 packages must be mapped to tarballs");

	installRuntimeConsumer(consumerDir, packageTarballs);

	const installedCliEntry = join(
		consumerDir,
		"node_modules",
		"@engineering-runtime",
		"cli",
		"dist",
		"bundle",
		"cli.js",
	);
	assert.ok(existsSync(installedCliEntry), "Installed CLI bundled entry must exist");

	// Version check
	const versionResult = spawnSync(process.execPath, [installedCliEntry, "--version"], {
		cwd: consumerDir,
		encoding: "utf8",
		timeout: 30_000,
	});
	assert.equal(versionResult.status, 0, `CLI --version failed:\n${versionResult.stderr}`);
	assert.ok(versionResult.stdout.trim().length > 0, "CLI --version output must not be empty");

	// Doctor check
	const doctorResult = spawnSync(
		process.execPath,
		[installedCliEntry, "security", "doctor", "--json"],
		{
			cwd: consumerDir,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.equal(doctorResult.status, 0, `CLI security doctor failed:\n${doctorResult.stderr}`);
	const doctorData = JSON.parse(doctorResult.stdout);
	assert.equal(doctorData.status, "ready", "Doctor report status must be ready");
	assert.ok(Array.isArray(doctorData.checks) && doctorData.checks.length > 0);
	for (const check of doctorData.checks) {
		assert.equal(check.status, "pass", `Doctor check ${check.code} did not pass`);
	}
});
