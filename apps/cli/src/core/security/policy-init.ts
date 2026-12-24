import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	type SecurityPolicyLimits,
	type SecurityPolicyRules,
	type SecurityPolicyV1,
	type SecurityProfile,
	validateSecurityPolicy,
} from "@engineering-runtime/runtime";
import { CERTIFIED_TOOLCHAIN_LOCK, type SupportedToolchainLock } from "./toolchain.ts";
import { SecurityVerificationInputError } from "./verify.ts";

export interface PolicyInitOptions {
	profile: string;
	outputPath: string;
	toolchainPath?: string;
	repoPath?: string;
	force?: boolean;
}

const PROFILE_CANONICAL_MAP: Record<string, SecurityProfile> = {
	"preview-secrets": "preview-secrets",
	"minimal-diff": "preview-secrets",
	"diff-only": "diff-only",
	"standard-diff": "diff-only",
	"observed-execution": "observed-execution",
};

/**
 * Initializes an owner security policy file outside candidate repository control.
 */
export function initSecurityPolicy(options: PolicyInitOptions): { policy: SecurityPolicyV1; filePath: string } {
	const canonicalProfile = PROFILE_CANONICAL_MAP[options.profile];
	if (!canonicalProfile) {
		throw new SecurityVerificationInputError(
			`Unknown policy profile '${options.profile}'. Supported profiles: preview-secrets (minimal-diff), diff-only (standard-diff), observed-execution.`,
		);
	}

	const resolvedOutput = resolve(options.outputPath);

	// Refuse candidate-contained output if repoPath is known
	if (options.repoPath) {
		const resolvedRepo = resolve(options.repoPath);
		try {
			const realRepo = realpathSync(resolvedRepo);
			const outputParent = dirname(resolvedOutput);
			let realOutputParent: string;
			try {
				realOutputParent = realpathSync(outputParent);
			} catch {
				realOutputParent = outputParent;
			}

			if (
				resolvedOutput.startsWith(realRepo) ||
				resolvedOutput.startsWith(resolvedRepo) ||
				realOutputParent.startsWith(realRepo)
			) {
				throw new SecurityVerificationInputError(
					`Policy output path '${resolvedOutput}' is inside candidate repository '${resolvedRepo}'. Owner policies must reside outside candidate control.`,
				);
			}
		} catch (err) {
			if (err instanceof SecurityVerificationInputError) throw err;
			// If realpath resolution fails, check string prefix directly
			if (resolvedOutput.startsWith(resolvedRepo)) {
				throw new SecurityVerificationInputError(
					`Policy output path '${resolvedOutput}' is inside candidate repository '${resolvedRepo}'. Owner policies must reside outside candidate control.`,
				);
			}
		}
	}

	// Refuse accidental overwrite unless forced
	if (existsSync(resolvedOutput) && !options.force) {
		throw new SecurityVerificationInputError(
			`Output file already exists at '${resolvedOutput}'. Pass --force to overwrite.`,
		);
	}

	// Resolve toolchain lock
	let expectedScannerVersions: Record<string, string> | undefined;
	let expectedScannerChecksums: Record<string, string> | undefined;

	if (options.toolchainPath) {
		const resolvedLock = resolve(options.toolchainPath);
		if (!existsSync(resolvedLock)) {
			throw new SecurityVerificationInputError(`Specified toolchain lock file not found: ${resolvedLock}`);
		}
		try {
			const rawLock = JSON.parse(readFileSync(resolvedLock, "utf8")) as SupportedToolchainLock;
			if (rawLock.scanners) {
				expectedScannerVersions = {};
				expectedScannerChecksums = {};
				if (rawLock.scanners.gitleaks?.supportedVersion) {
					expectedScannerVersions.gitleaks = rawLock.scanners.gitleaks.supportedVersion;
				}
				if (rawLock.scanners.gitleaks?.knownChecksums?.[0]) {
					expectedScannerChecksums.gitleaks = rawLock.scanners.gitleaks.knownChecksums[0];
				}
				if (rawLock.scanners.semgrep?.supportedVersion) {
					expectedScannerVersions.semgrep = rawLock.scanners.semgrep.supportedVersion;
				}
				if (rawLock.scanners.semgrep?.knownChecksums?.[0]) {
					expectedScannerChecksums.semgrep = rawLock.scanners.semgrep.knownChecksums[0];
				}
			}
		} catch (err) {
			throw new SecurityVerificationInputError(
				`Failed to parse toolchain lock file: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	} else {
		// Use default certified lock
		expectedScannerVersions = {
			gitleaks: CERTIFIED_TOOLCHAIN_LOCK.scanners.gitleaks.supportedVersion ?? "8.24.0",
			semgrep: CERTIFIED_TOOLCHAIN_LOCK.scanners.semgrep.supportedVersion ?? "1.164.0",
		};
		expectedScannerChecksums = {
			gitleaks: CERTIFIED_TOOLCHAIN_LOCK.scanners.gitleaks.knownChecksums?.[0] ?? "",
			semgrep: CERTIFIED_TOOLCHAIN_LOCK.scanners.semgrep.knownChecksums?.[0] ?? "",
		};
	}

	// Required checks per profile
	let requiredChecks: string[];
	if (canonicalProfile === "preview-secrets") {
		requiredChecks = ["gitleaks"];
	} else if (canonicalProfile === "diff-only") {
		requiredChecks = ["gitleaks", "semgrep"];
	} else {
		// observed-execution
		requiredChecks = ["gitleaks", "semgrep", "trace-capability"];
	}

	const limits: Required<SecurityPolicyLimits> = {
		maxChangedPaths: 10_000,
		maxFileSizeBytes: 10 * 1024 * 1024,
		maxCapturedContentBytes: 100 * 1024 * 1024,
		maxScannerTimeoutSeconds: 60,
		maxTotalTimeoutSeconds: 120,
		maxOutputBytes: 2 * 1024 * 1024,
	};

	const rules: SecurityPolicyRules = {
		expectedScannerVersions,
		expectedScannerChecksums,
	};

	const rawPolicy = {
		schemaVersion: 1,
		profile: canonicalProfile,
		requiredChecks,
		blockingSeverities: ["critical", "high", "medium"],
		limits,
		rules,
		exclusions: {
			paths: [],
			ruleIds: [],
		},
	};

	const policy = validateSecurityPolicy(rawPolicy);

	mkdirSync(dirname(resolvedOutput), { recursive: true });
	writeFileSync(resolvedOutput, `${JSON.stringify(policy, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o644,
	});

	return {
		policy,
		filePath: resolvedOutput,
	};
}
