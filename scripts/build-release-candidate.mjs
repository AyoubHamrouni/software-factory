#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPublicWorkspacePackages } from "./release-packages.mjs";
import { packReleasePackages } from "./runtime-consumer.mjs";

function run(command, args, options = {}) {
	console.log(`$ ${[command, ...args].join(" ")}`);
	const result = spawnSync(command, args, {
		encoding: "utf8",
		shell: process.platform === "win32",
		timeout: 300_000,
		...options,
	});
	if (result.status !== 0) {
		throw new Error(
			`Command failed: ${command} ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`,
		);
	}
	return result.stdout;
}

function generateToolchainManifest(repoRoot) {
	let npmVersion = "unknown";
	try {
		const res = spawnSync("npm", ["-v"], { encoding: "utf8" });
		if (res.status === 0 && res.stdout) npmVersion = res.stdout.trim();
	} catch {}

	let rustcVersion = "unknown";
	try {
		const res = spawnSync("rustc", ["--version"], { encoding: "utf8" });
		if (res.status === 0 && res.stdout) rustcVersion = res.stdout.trim();
	} catch {}

	let gitRevision = "unknown";
	try {
		const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
		if (res.status === 0 && res.stdout) gitRevision = res.stdout.trim();
	} catch {}

	return {
		nodeVersion: process.version,
		npmVersion,
		rustcVersion,
		gitRevision,
		platform: process.platform,
		arch: process.arch,
		buildTimestamp: new Date().toISOString(),
	};
}

function generateSbom(repoRoot, publicPackages) {
	let repositoryUrl = "https://github.com/AyoubHamrouni/software-factory";
	try {
		const res = spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd: repoRoot, encoding: "utf8" });
		if (res.status === 0 && res.stdout.trim()) {
			repositoryUrl = res.stdout.trim();
		}
	} catch {}

	const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const components = [];

	for (const pkg of publicPackages) {
		const manifest = JSON.parse(readFileSync(join(pkg.directory, "package.json"), "utf8"));
		components.push({
			name: manifest.name,
			version: manifest.version,
			type: manifest.name === "@engineering-runtime/cli" ? "application" : "library",
			description: manifest.description ?? "",
			license: manifest.license ?? "MIT",
			purl: `pkg:npm/${manifest.name.replace("/", "%2F")}@${manifest.version}`,
			repositoryUrl,
		});
	}

	components.push({
		name: "execution-host",
		version: "0.1.0",
		type: "binary",
		language: "rust",
		description: "Local OS execution host with rootless unprivileged container engine (Bubblewrap)",
		license: "MIT",
		purl: "pkg:cargo/execution-host@0.1.0",
		repositoryUrl,
	});

	const cliManifest = JSON.parse(readFileSync(join(repoRoot, "apps", "cli", "package.json"), "utf8"));
	const cliDependencies = cliManifest.dependencies ?? {};
	for (const [depName, versionSpec] of Object.entries(cliDependencies)) {
		if (depName.startsWith("@engineering-runtime/")) continue;
		let depLicense = "MIT";
		try {
			const depPkgJson = join(repoRoot, "node_modules", depName, "package.json");
			if (existsSync(depPkgJson)) {
				const depData = JSON.parse(readFileSync(depPkgJson, "utf8"));
				if (depData.license) {
					depLicense = typeof depData.license === "string" ? depData.license : depData.license.type ?? "MIT";
				}
			}
		} catch {}

		components.push({
			name: depName,
			version: versionSpec.replace(/^[^0-9]*/, ""),
			type: "library",
			license: depLicense,
			purl: `pkg:npm/${depName.replace("/", "%2F")}@${versionSpec.replace(/^[^0-9]*/, "")}`,
		});
	}

	return {
		$schema: "https://cyclonedx.org/schema/bom-1.5.schema.json",
		bomFormat: "CycloneDX",
		specVersion: "1.5",
		serialNumber: `urn:uuid:${createHash("sha256").update(rootManifest.name + Date.now()).digest("hex").slice(0, 32)}`,
		version: 1,
		metadata: {
			timestamp: new Date().toISOString(),
			component: {
				name: rootManifest.name ?? "engineering-runtime",
				version: rootManifest.version ?? "0.0.3",
				type: "application",
				repositoryUrl,
				licenses: [{ license: { id: "MIT" } }],
			},
		},
		repositoryUrl,
		components,
	};
}

function generateSupportedPlatformMatrix() {
	return {
		matrixVersion: 1,
		targetPlatform: {
			platform: "linux",
			arch: "x64",
			status: "certified",
			confinement: {
				engine: "bwrap",
				minVersion: "0.8.0",
				description: "Bubblewrap unprivileged rootless user namespace container engine",
				requiredPrivileges: "kernel unprivileged user namespaces (unprivileged_userns_clone=1)",
			},
			isolationLevels: {
				filesystem: "read-only root/usr/bin/lib system mounts, tmpfs /tmp, bounded rw mounts for task workspace and scratch",
				network: "unshare network namespace (loopback only) unless network grant is explicitly authorized",
				process: "PID namespace isolation with process-group supervision and signal termination",
			},
		},
		platforms: [
			{
				platform: "linux",
				arch: "x64",
				status: "certified",
				confinement: {
					engine: "bwrap",
					minVersion: "0.8.0",
					description: "Bubblewrap unprivileged container engine",
				},
				isolationLevels: {
					filesystem: "ro root/usr/bin/lib, rw workspace/scratch tmpfs",
					network: "isolated / loopback-only (explicit grant required)",
					process: "PID namespace isolation + process-group supervision",
				},
			},
			{
				platform: "linux",
				arch: "arm64",
				status: "experimental",
				confinement: {
					engine: "bwrap",
					minVersion: "0.8.0",
					description: "Bubblewrap unprivileged container engine",
				},
				isolationLevels: {
					filesystem: "ro root/usr/bin/lib, rw workspace/scratch tmpfs",
					network: "isolated / loopback-only (explicit grant required)",
					process: "PID namespace isolation + process-group supervision",
				},
			},
			{
				platform: "darwin",
				arch: "x64",
				status: "experimental",
				confinement: {
					engine: "process-supervision",
					description: "macOS sandbox-exec / process-group lifecycle supervision",
				},
				isolationLevels: {
					filesystem: "unrestricted OS filesystem",
					network: "unrestricted",
					process: "process-group supervision",
				},
			},
			{
				platform: "darwin",
				arch: "arm64",
				status: "experimental",
				confinement: {
					engine: "process-supervision",
					description: "macOS sandbox-exec / process-group lifecycle supervision",
				},
				isolationLevels: {
					filesystem: "unrestricted OS filesystem",
					network: "unrestricted",
					process: "process-group supervision",
				},
			},
			{
				platform: "win32",
				arch: "x64",
				status: "experimental",
				confinement: {
					engine: "job-object",
					description: "Windows Job Object and restricted security tokens",
				},
				isolationLevels: {
					filesystem: "unrestricted NTFS filesystem",
					network: "unrestricted",
					process: "Job Object process-tree termination",
				},
			},
		],
	};
}

function generateChecksums(outputDir) {
	const filesToHash = [];
	const hostBin = join(outputDir, "bin", "execution-host");
	if (existsSync(hostBin)) {
		filesToHash.push(hostBin);
	}
	const packagesDir = join(outputDir, "packages");
	if (existsSync(packagesDir)) {
		for (const entry of readdirSync(packagesDir)) {
			if (entry.endsWith(".tgz")) {
				filesToHash.push(join(packagesDir, entry));
			}
		}
	}
	filesToHash.sort();
	const lines = [];
	for (const file of filesToHash) {
		const content = readFileSync(file);
		const hash = createHash("sha256").update(content).digest("hex");
		const rel = relative(outputDir, file).replaceAll("\\", "/");
		lines.push(`${hash}  ${rel}`);
	}
	const checksumsPath = join(outputDir, "checksums.sha256");
	writeFileSync(checksumsPath, `${lines.join("\n")}\n`, "utf8");
	return checksumsPath;
}

function generateInstallDoc(publicPackages) {
	const cliPkg = publicPackages.find((p) => p.name === "@engineering-runtime/cli");
	const cliVersion = cliPkg?.version ?? "0.85.1";

	return `# Engineering Runtime — Release Candidate Installation & Verification Guide

This document describes how to install, configure, and operate the Engineering Runtime release candidate on a clean machine without cloning the monorepo source.

## 1. Overview of Release Candidate Artifacts

The release candidate package contains:
- \`bin/execution-host\`: Precompiled native execution host binary with Bubblewrap sandboxing.
- \`packages/\`: Offline npm tarballs for \`@engineering-runtime/cli\` and its workspace dependencies.
- \`toolchain-manifest.json\`: Certified build toolchain versions and Git commit provenance.
- \`supported-platform-matrix.json\`: Operating system, architecture, and confinement requirements.
- \`sbom.json\`: Software Bill of Materials detailing all components, versions, and licenses.
- \`checksums.sha256\`: Cryptographic SHA-256 digests for all binaries and tarball packages.
- \`LICENSE\` & \`THIRD_PARTY_NOTICES.md\`: License and third-party notices.

---

## 2. Integrity Verification

Before installation, verify the SHA-256 digests of all artifacts:

\`\`\`bash
sha256sum -c checksums.sha256
\`\`\`

Ensure all files report \`OK\`.

---

## 3. Clean-Machine Installation

You do not need to clone the repository source code. You can install the CLI either locally into a consumer project or globally.

### Prerequisites
- Node.js >= 22.19.0
- Linux (x86_64 certified) with \`bwrap\` (Bubblewrap >= 0.8.0) for unprivileged container isolation.
- Git (>= 2.30.0). Optional security scanners: Gitleaks (8.24.0), Semgrep (1.164.0).

### Option A: Local Consumer Project (Recommended)

1. Create a clean project directory:
   \`\`\`bash
   mkdir -p ~/runtime-consumer && cd ~/runtime-consumer
   npm init -y
   \`\`\`

2. Install the CLI using the tarball:
   \`\`\`bash
   npm install ./packages/engineering-runtime-cli-${cliVersion}.tgz
   \`\`\`

3. Configure the execution host binary:
   \`\`\`bash
   export EXECUTION_HOST_BIN="$(pwd)/bin/execution-host"
   \`\`\`
   Or copy to a directory in your \`PATH\`:
   \`\`\`bash
   sudo cp ./bin/execution-host /usr/local/bin/execution-host
   sudo chmod +x /usr/local/bin/execution-host
   \`\`\`

### Option B: Global CLI Installation

\`\`\`bash
npm install -g ./packages/engineering-runtime-cli-${cliVersion}.tgz
sudo cp ./bin/execution-host /usr/local/bin/execution-host
sudo chmod +x /usr/local/bin/execution-host
\`\`\`

---

## 4. Governed Workflow: Doctor -> Policy -> Verify -> Governed Task -> Report

The Engineering Runtime enforces developer-controlled, security-grounded task governance through an end-to-end audit lifecycle.

### Step 1: Doctor Check
Diagnose host prerequisites, sandbox confinement (\`bwrap\`), temporary scratch permissions, and security scanners:

\`\`\`bash
npx engineering-runtime security doctor --json
\`\`\`

Verify that \`status\` is \`ready\` and that all checks report \`pass\`.

### Step 2: Policy Initialization
Initialize an owner-controlled security verification policy:

\`\`\`bash
npx engineering-runtime security policy init --profile diff-only --output security-policy.json
\`\`\`

This creates a verifiable policy specifying allowed scanner versions, severity rules, and execution constraints.

### Step 3: Security Verification
Verify a code change or candidate commit against the owner policy before admission:

\`\`\`bash
npx engineering-runtime security verify \\
  --repo /path/to/repo \\
  --base main \\
  --head feature-branch \\
  --policy security-policy.json \\
  --output ./security-reports/bundle
\`\`\`

A passing verdict (\`PASS\`, exit code 0) confirms that no secrets or high-severity vulnerabilities were detected.

### Step 4: Governed Task Execution
Run a governed engineering task through the runtime engine. The runtime allocates an isolated Bubblewrap workspace, applies least-privilege capability grants, and records an unforgeable observation receipt.

\`\`\`bash
# Execute within bounded confinement
npx engineering-runtime exec --task "Refactor auth helper" --policy security-policy.json
\`\`\`

Every subprocess execution is tracked through process namespaces and filesystem mount confinement.

### Step 5: Report Inspection and Verification
Inspect the cryptographic security report bundle:

\`\`\`bash
npx engineering-runtime security report ./security-reports/bundle --json
\`\`\`

The bundle contains signed receipts, scanner output, and artifact hashes that independently prove reviewable delivery.

---

## 5. Rollback and Uninstallation

To completely remove the Engineering Runtime and restore the machine to its prior state:

### Uninstall npm packages
\`\`\`bash
# If installed globally:
npm uninstall -g @engineering-runtime/cli

# If installed locally:
npm uninstall @engineering-runtime/cli
\`\`\`

### Remove execution host binary
\`\`\`bash
sudo rm -f /usr/local/bin/execution-host
\`\`\`

### Remove runtime configuration and cached credentials
\`\`\`bash
rm -rf ~/.engineering-runtime
rm -rf ~/.cache/engineering-runtime
\`\`\`

No background services or system daemons remain after these steps.
`;
}

export async function buildReleaseCandidate(options = {}) {
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const repoRoot = resolve(options.repoRoot ?? join(scriptDir, ".."));
	const outputDir = resolve(options.outputDir ?? join(repoRoot, "dist", "release-candidate"));
	const skipBuild = options.skipBuild ?? false;

	console.log(`Building release candidate into: ${outputDir}`);

	if (!skipBuild) {
		console.log("Compiling Rust execution host in release mode...");
		run("cargo", ["build", "--release", "--manifest-path", "crates/execution-host/Cargo.toml"], { cwd: repoRoot });

		console.log("Building workspace packages and CLI bundle offline...");
		run("npm", ["run", "build:offline"], { cwd: repoRoot });
	}

	const packagesDir = join(outputDir, "packages");
	const binDir = join(outputDir, "bin");
	mkdirSync(packagesDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });

	const publicPackages = getPublicWorkspacePackages().map((pkg) => ({
		...pkg,
		directory: resolve(repoRoot, pkg.directory),
	}));
	console.log(`Packaging ${publicPackages.length} public packages...`);
	const tarballs = packReleasePackages(publicPackages, packagesDir);

	const releaseHostBin = join(repoRoot, "crates", "execution-host", "target", "release", "execution-host");
	const debugHostBin = join(repoRoot, "crates", "execution-host", "target", "debug", "execution-host");
	const sourceHostBin = existsSync(releaseHostBin) ? releaseHostBin : debugHostBin;
	if (!existsSync(sourceHostBin)) {
		throw new Error(`Execution host binary not found in ${releaseHostBin} or ${debugHostBin}`);
	}
	const destHostBin = join(binDir, "execution-host");
	copyFileSync(sourceHostBin, destHostBin);
	chmodSync(destHostBin, 0o755);
	console.log(`Copied execution host to ${destHostBin}`);

	const toolchainManifest = generateToolchainManifest(repoRoot);
	writeFileSync(
		join(outputDir, "toolchain-manifest.json"),
		`${JSON.stringify(toolchainManifest, null, "\t")}\n`,
		"utf8",
	);

	const sbom = generateSbom(repoRoot, publicPackages);
	writeFileSync(join(outputDir, "sbom.json"), `${JSON.stringify(sbom, null, "\t")}\n`, "utf8");

	const matrix = generateSupportedPlatformMatrix();
	writeFileSync(
		join(outputDir, "supported-platform-matrix.json"),
		`${JSON.stringify(matrix, null, "\t")}\n`,
		"utf8",
	);

	for (const filename of ["THIRD_PARTY_NOTICES.md", "LICENSE"]) {
		const src = join(repoRoot, filename);
		if (existsSync(src)) {
			copyFileSync(src, join(outputDir, filename));
			console.log(`Copied ${filename}`);
		}
	}

	const checksumsPath = generateChecksums(outputDir);
	console.log(`Generated checksums at ${checksumsPath}`);

	const installDoc = generateInstallDoc(publicPackages);
	writeFileSync(join(outputDir, "INSTALL.md"), installDoc, "utf8");
	console.log("Generated INSTALL.md");

	return {
		outputDir,
		tarballs,
		toolchainManifest,
		sbom,
		matrix,
	};
}

function parseArgs(args) {
	const options = {
		outputDir: undefined,
		skipBuild: false,
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--output-dir" || arg === "-o" || arg === "--output") {
			options.outputDir = args[++i];
		} else if (arg === "--skip-build") {
			options.skipBuild = true;
		}
	}
	return options;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	const options = parseArgs(process.argv.slice(2));
	try {
		await buildReleaseCandidate(options);
		console.log("Release candidate build complete.");
	} catch (error) {
		console.error("Failed to build release candidate:", error);
		process.exit(1);
	}
}
