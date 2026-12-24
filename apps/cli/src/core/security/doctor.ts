import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type SecurityPolicyV1, validateSecurityPolicy } from "@engineering-runtime/runtime";
import { resolveGitleaksExecutable } from "./scanner.ts";
import { resolveSemgrepExecutable } from "./semgrep.ts";
import { CERTIFIED_TOOLCHAIN_LOCK } from "./toolchain.ts";

export interface SecurityDoctorOptions {
	policyPath?: string;
	gitleaksPath?: string;
	semgrepPath?: string;
}

export type DoctorStatus = "ready" | "inconclusive" | "invalid";

export interface DoctorCheckResult {
	code: string;
	category: "platform" | "scanner" | "rules" | "scratch" | "isolation" | "policy";
	status: "pass" | "warn" | "fail";
	message: string;
	details?: Record<string, unknown>;
}

export interface SecurityDoctorReport {
	status: DoctorStatus;
	platform: {
		os: string;
		arch: string;
		nodeVersion: string;
		certified: boolean;
	};
	isolation: {
		networkEnforcement: "unrestricted";
		processSupervision: "process-group";
		osSandbox: "none";
	};
	scanners: {
		git: { found: boolean; path?: string; version?: string; error?: string };
		gitleaks: { found: boolean; path?: string; version?: string; checksum?: string; error?: string };
		semgrep: { found: boolean; path?: string; version?: string; checksum?: string; error?: string };
	};
	checks: DoctorCheckResult[];
	nextStep: string;
}

function probeBinary(executablePath: string, args: string[], timeoutMs = 5000): { stdout: string; error?: string } {
	try {
		const out = execFileSync(executablePath, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: timeoutMs,
		});
		return { stdout: out.trim() };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { stdout: "", error: msg.slice(0, 100) };
	}
}

function computeFileSha256(filePath: string): string | null {
	try {
		const content = readFileSync(filePath);
		return createHash("sha256").update(content).digest("hex");
	} catch {
		return null;
	}
}

/**
 * Runs a read-only, network-free doctor diagnosis of the local security environment.
 */
export async function runSecurityDoctor(options: SecurityDoctorOptions = {}): Promise<SecurityDoctorReport> {
	const checks: DoctorCheckResult[] = [];

	// 1. Platform Check
	const isCertifiedPlatform = process.platform === "linux" && process.arch === "x64";
	if (isCertifiedPlatform) {
		checks.push({
			code: "PLATFORM_CERTIFIED",
			category: "platform",
			status: "pass",
			message: "Platform Linux x86_64 is certified for security verification.",
			details: { platform: process.platform, arch: process.arch },
		});
	} else {
		checks.push({
			code: "PLATFORM_EXPERIMENTAL",
			category: "platform",
			status: "warn",
			message: `Platform '${process.platform}-${process.arch}' is experimental. Linux x86_64 is the certified environment.`,
			details: { platform: process.platform, arch: process.arch },
		});
	}

	// 2. Scratch / Private Temporary Directory Check
	let scratchOk = false;
	try {
		const scratchTestDir = mkdtempSync(join(tmpdir(), "sec-doctor-check-"));
		const testFile = join(scratchTestDir, "test.tmp");
		writeFileSync(testFile, "ok", { mode: 0o600 });
		rmSync(scratchTestDir, { recursive: true, force: true });
		scratchOk = true;
		checks.push({
			code: "SCRATCH_WRITABLE",
			category: "scratch",
			status: "pass",
			message: "Private temporary scratch directory is writable with restricted permissions.",
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		checks.push({
			code: "SCRATCH_UNWRITABLE",
			category: "scratch",
			status: "fail",
			message: `Failed to write private scratch directory: ${msg}`,
		});
	}

	// 3. Honest Isolation Reporting
	checks.push({
		code: "ISOLATION_HONEST",
		category: "isolation",
		status: "pass",
		message:
			"Process groups provide process lifetime supervision. Network enforcement is unrestricted (no OS network sandbox).",
		details: {
			networkEnforcement: "unrestricted",
			processSupervision: "process-group",
			osSandbox: "none",
		},
	});

	// 4. Scanners Check
	const scanners: SecurityDoctorReport["scanners"] = {
		git: { found: false },
		gitleaks: { found: false },
		semgrep: { found: false },
	};

	// 4a. Git
	try {
		const gitProbe = probeBinary("git", ["--version"]);
		if (gitProbe.stdout) {
			scanners.git = {
				found: true,
				version: gitProbe.stdout,
			};
			checks.push({
				code: "SCANNER_GIT_FOUND",
				category: "scanner",
				status: "pass",
				message: `Git found: ${gitProbe.stdout}`,
			});
		} else {
			scanners.git = { found: false, error: gitProbe.error ?? "git command failed" };
			checks.push({
				code: "SCANNER_GIT_MISSING",
				category: "scanner",
				status: "fail",
				message: "Git executable not found in PATH.",
			});
		}
	} catch {
		scanners.git = { found: false, error: "not found" };
		checks.push({
			code: "SCANNER_GIT_MISSING",
			category: "scanner",
			status: "fail",
			message: "Git executable not found in PATH.",
		});
	}

	// 4b. Gitleaks
	const gitleaksExec = resolveGitleaksExecutable(options.gitleaksPath);
	if (gitleaksExec) {
		const probe = probeBinary(gitleaksExec, ["version"]);
		const checksum = computeFileSha256(gitleaksExec) ?? undefined;
		scanners.gitleaks = {
			found: true,
			path: gitleaksExec,
			version: probe.stdout || "unknown",
			checksum,
			error: probe.error,
		};
		checks.push({
			code: "SCANNER_GITLEAKS_FOUND",
			category: "scanner",
			status: "pass",
			message: `Gitleaks executable resolved at '${gitleaksExec}' (version: ${probe.stdout || "unknown"}).`,
			details: { path: gitleaksExec, version: probe.stdout, checksum },
		});
	} else {
		scanners.gitleaks = { found: false, error: "executable not found" };
		checks.push({
			code: "SCANNER_GITLEAKS_MISSING",
			category: "scanner",
			status: "warn",
			message: "Gitleaks executable not found. Secret scanning will be unavailable.",
		});
	}

	// 4c. Semgrep
	const semgrepExec = resolveSemgrepExecutable(options.semgrepPath);
	if (semgrepExec) {
		const probe = probeBinary(semgrepExec, ["--version"]);
		const checksum = computeFileSha256(semgrepExec) ?? undefined;
		scanners.semgrep = {
			found: true,
			path: semgrepExec,
			version: probe.stdout || "unknown",
			checksum,
			error: probe.error,
		};
		checks.push({
			code: "SCANNER_SEMGREP_FOUND",
			category: "scanner",
			status: "pass",
			message: `Semgrep executable resolved at '${semgrepExec}' (version: ${probe.stdout || "unknown"}).`,
			details: { path: semgrepExec, version: probe.stdout, checksum },
		});
	} else {
		scanners.semgrep = { found: false, error: "executable not found" };
		checks.push({
			code: "SCANNER_SEMGREP_MISSING",
			category: "scanner",
			status: "warn",
			message: "Semgrep executable not found. Vulnerability scanning will be unavailable.",
		});
	}

	// 5. Policy Validation (if policy provided)
	let validatedPolicy: SecurityPolicyV1 | null = null;
	if (options.policyPath) {
		const resolvedPolicy = resolve(options.policyPath);
		if (!existsSync(resolvedPolicy)) {
			checks.push({
				code: "POLICY_FILE_NOT_FOUND",
				category: "policy",
				status: "fail",
				message: `Specified policy file does not exist: ${resolvedPolicy}`,
			});
		} else {
			try {
				const raw = JSON.parse(readFileSync(resolvedPolicy, "utf8"));
				validatedPolicy = validateSecurityPolicy(raw);
				checks.push({
					code: "POLICY_VALID",
					category: "policy",
					status: "pass",
					message: `Policy is valid (profile: '${validatedPolicy.profile}', requiredChecks: [${validatedPolicy.requiredChecks.join(", ")}]).`,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				checks.push({
					code: "POLICY_INVALID",
					category: "policy",
					status: "fail",
					message: `Policy validation failed: ${msg}`,
				});
			}
		}
	}

	// 6. Check required tools against policy requirement
	if (validatedPolicy) {
		const reqChecks = validatedPolicy.requiredChecks;
		if (reqChecks.includes("gitleaks") && !scanners.gitleaks.found) {
			checks.push({
				code: "REQUIRED_SCANNER_GITLEAKS_MISSING",
				category: "scanner",
				status: "fail",
				message: "Policy requires check 'gitleaks' but Gitleaks executable is not found.",
			});
		}
		if (reqChecks.includes("semgrep") && !scanners.semgrep.found) {
			checks.push({
				code: "REQUIRED_SCANNER_SEMGREP_MISSING",
				category: "scanner",
				status: "fail",
				message: "Policy requires check 'semgrep' but Semgrep executable is not found.",
			});
		}

		// Expected scanner versions & checksums
		if (validatedPolicy.rules?.expectedScannerVersions) {
			for (const [scanner, expectedVer] of Object.entries(validatedPolicy.rules.expectedScannerVersions)) {
				const actual =
					scanner === "gitleaks"
						? scanners.gitleaks.version
						: scanner === "semgrep"
							? scanners.semgrep.version
							: undefined;
				if (actual && actual !== "unknown") {
					if (actual.includes(expectedVer) || actual === expectedVer) {
						checks.push({
							code: "VERSION_MATCH",
							category: "scanner",
							status: "pass",
							message: `Scanner '${scanner}' version '${actual}' matches policy expected '${expectedVer}'.`,
						});
					} else {
						checks.push({
							code: "VERSION_MISMATCH",
							category: "scanner",
							status: "warn",
							message: `Scanner '${scanner}' version '${actual}' differs from policy expected '${expectedVer}'.`,
						});
					}
				}
			}
		}

		if (validatedPolicy.rules?.expectedScannerChecksums) {
			for (const [scanner, expectedHash] of Object.entries(validatedPolicy.rules.expectedScannerChecksums)) {
				const actualHash =
					scanner === "gitleaks"
						? scanners.gitleaks.checksum
						: scanner === "semgrep"
							? scanners.semgrep.checksum
							: undefined;
				if (actualHash) {
					if (actualHash.toLowerCase() === expectedHash.toLowerCase()) {
						checks.push({
							code: "CHECKSUM_MATCH",
							category: "scanner",
							status: "pass",
							message: `Scanner '${scanner}' binary checksum matches policy pin.`,
						});
					} else {
						checks.push({
							code: "CHECKSUM_MISMATCH",
							category: "scanner",
							status: "fail",
							message: `Scanner '${scanner}' checksum mismatch: expected ${expectedHash}, found ${actualHash}.`,
						});
					}
				}
			}
		}

		// Semgrep rules file check
		if (validatedPolicy.rules?.semgrepRulesPath) {
			const rulesPath = resolve(validatedPolicy.rules.semgrepRulesPath);
			if (existsSync(rulesPath)) {
				const rulesDigest = computeFileSha256(rulesPath);
				if (validatedPolicy.rules.rulesDigest && rulesDigest !== validatedPolicy.rules.rulesDigest) {
					checks.push({
						code: "RULES_DIGEST_MISMATCH",
						category: "rules",
						status: "fail",
						message: `Semgrep rules digest mismatch at '${rulesPath}': expected ${validatedPolicy.rules.rulesDigest}, calculated ${rulesDigest}.`,
					});
				} else {
					checks.push({
						code: "RULES_AVAILABLE",
						category: "rules",
						status: "pass",
						message: `Semgrep rules file found at '${rulesPath}' (digest: ${rulesDigest?.slice(0, 16)}...).`,
					});
				}
			} else {
				checks.push({
					code: "RULES_MISSING",
					category: "rules",
					status: "fail",
					message: `Policy semgrepRulesPath file not found: ${rulesPath}`,
				});
			}
		}
	}

	// 7. Overall status determination
	const hasFail = checks.some((c) => c.status === "fail");
	const hasWarn = checks.some((c) => c.status === "warn");

	let status: DoctorStatus;
	if (hasFail || !scratchOk || !scanners.git.found) {
		status = "invalid";
	} else if (hasWarn || !scanners.gitleaks.found || !scanners.semgrep.found || !isCertifiedPlatform) {
		status = "inconclusive";
	} else {
		status = "ready";
	}

	// 8. Determine exact next setup step
	let nextStep: string;
	if (!scanners.git.found) {
		nextStep = "Install Git (version >= 2.30.0) and make it available in your PATH.";
	} else if (!scratchOk) {
		nextStep = "Ensure the system temporary directory has write and execute permissions.";
	} else if (checks.some((c) => c.code === "POLICY_INVALID" || c.code === "POLICY_FILE_NOT_FOUND")) {
		nextStep =
			"Fix the policy JSON file errors or use 'engineering-runtime security policy init' to generate a valid policy.";
	} else if (checks.some((c) => c.code === "CHECKSUM_MISMATCH")) {
		nextStep = "Verify scanner executable integrity or update expectedScannerChecksums in your policy file.";
	} else if (
		checks.some((c) => c.code === "REQUIRED_SCANNER_GITLEAKS_MISSING") ||
		(!options.policyPath && !scanners.gitleaks.found)
	) {
		nextStep = `Install Gitleaks (recommended: ${CERTIFIED_TOOLCHAIN_LOCK.scanners.gitleaks.supportedVersion}) and place in PATH or pass --gitleaks-path.`;
	} else if (
		checks.some((c) => c.code === "REQUIRED_SCANNER_SEMGREP_MISSING") ||
		(!options.policyPath && !scanners.semgrep.found)
	) {
		nextStep = `Install Semgrep (recommended: ${CERTIFIED_TOOLCHAIN_LOCK.scanners.semgrep.supportedVersion}) and place in PATH or pass --semgrep-path.`;
	} else if (!isCertifiedPlatform) {
		nextStep = "Environment is functional in experimental mode. For certified verification, run on Linux x86_64.";
	} else {
		nextStep = "All security prerequisites are satisfied. Ready to run 'engineering-runtime security verify'.";
	}

	return {
		status,
		platform: {
			os: process.platform,
			arch: process.arch,
			nodeVersion: process.version,
			certified: isCertifiedPlatform,
		},
		isolation: {
			networkEnforcement: "unrestricted",
			processSupervision: "process-group",
			osSandbox: "none",
		},
		scanners,
		checks,
		nextStep,
	};
}
