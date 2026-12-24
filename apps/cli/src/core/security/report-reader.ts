import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type SecurityReportV1, validateSecurityReport } from "@engineering-runtime/runtime";
import { SecurityVerificationInputError } from "./verify.ts";

export interface SecurityBundleManifestFile {
	path: string;
	sha256: string;
}

export interface SecurityBundleManifest {
	reportId: string;
	createdAt: string;
	files: SecurityBundleManifestFile[];
}

export interface ReadSecurityBundleOptions {
	bundleDir: string;
}

export interface ReadSecurityBundleResult {
	report: SecurityReportV1;
	markdown: string;
	manifest: SecurityBundleManifest;
	bundleDir: string;
	exitCode: number;
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function isValidRelativeFileName(name: string): boolean {
	if (!name || name.startsWith("/") || name.startsWith("\\")) return false;
	const normalized = name.replace(/\\/g, "/");
	const segments = normalized.split("/");
	if (segments.includes("..") || segments.includes(".")) return false;
	return true;
}

/**
 * Validates and reads an exported security verification report bundle from a local directory.
 * Fails if the manifest checksums do not match the on-disk files or if report schema is invalid.
 */
export function readSecurityBundle(options: ReadSecurityBundleOptions): ReadSecurityBundleResult {
	const resolvedBundleDir = resolve(options.bundleDir);

	if (!existsSync(resolvedBundleDir)) {
		throw new SecurityVerificationInputError(`Report bundle directory does not exist: '${resolvedBundleDir}'`);
	}

	const stat = statSync(resolvedBundleDir);
	if (!stat.isDirectory()) {
		throw new SecurityVerificationInputError(`Report bundle path is not a directory: '${resolvedBundleDir}'`);
	}

	const manifestPath = join(resolvedBundleDir, "manifest.json");
	if (!existsSync(manifestPath)) {
		throw new SecurityVerificationInputError(
			`Invalid report bundle: 'manifest.json' not found in '${resolvedBundleDir}'`,
		);
	}

	let manifest: SecurityBundleManifest;
	try {
		const rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (!rawManifest || typeof rawManifest !== "object" || !Array.isArray(rawManifest.files)) {
			throw new Error("Manifest must be an object with a 'files' array");
		}
		manifest = rawManifest as SecurityBundleManifest;
	} catch (err) {
		throw new SecurityVerificationInputError(
			`Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	// Verify all manifest files against disk
	for (const manifestEntry of manifest.files) {
		if (!isValidRelativeFileName(manifestEntry.path)) {
			throw new SecurityVerificationInputError(
				`Manifest entry contains invalid relative path: '${manifestEntry.path}'`,
			);
		}

		const filePath = join(resolvedBundleDir, manifestEntry.path);
		if (!existsSync(filePath)) {
			throw new SecurityVerificationInputError(
				`Bundle file declared in manifest does not exist: '${manifestEntry.path}'`,
			);
		}

		// Prevent reading through symlinks within the bundle
		const lstat = lstatSync(filePath);
		if (lstat.isSymbolicLink()) {
			throw new SecurityVerificationInputError(
				`Bundle file '${manifestEntry.path}' is a symbolic link, which is prohibited in bundles`,
			);
		}

		const content = readFileSync(filePath);
		const computedHash = sha256Buffer(content);

		if (computedHash.toLowerCase() !== manifestEntry.sha256.toLowerCase()) {
			throw new SecurityVerificationInputError(
				`Bundle manifest integrity check failed: file '${manifestEntry.path}' does not match recorded sha256 checksum (tampering detected). Recorded: ${manifestEntry.sha256}, Actual: ${computedHash}`,
			);
		}
	}

	// Read and validate report.json
	const reportJsonPath = join(resolvedBundleDir, "report.json");
	if (!existsSync(reportJsonPath)) {
		throw new SecurityVerificationInputError(
			`Invalid report bundle: 'report.json' not found in '${resolvedBundleDir}'`,
		);
	}

	let report: SecurityReportV1;
	try {
		const rawReport = JSON.parse(readFileSync(reportJsonPath, "utf8"));
		report = validateSecurityReport(rawReport);
	} catch (err) {
		throw new SecurityVerificationInputError(
			`Report validation failed for 'report.json': ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	// Read report.md if available
	let markdown = "";
	const reportMdPath = join(resolvedBundleDir, "report.md");
	if (existsSync(reportMdPath)) {
		markdown = readFileSync(reportMdPath, "utf8");
	}

	const exitCode = report.verdict === "pass" ? 0 : report.verdict === "fail" ? 1 : 2;

	return {
		report,
		markdown,
		manifest,
		bundleDir: resolvedBundleDir,
		exitCode,
	};
}
