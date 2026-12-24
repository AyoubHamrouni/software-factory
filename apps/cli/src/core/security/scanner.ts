import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
	deriveFindingId,
	redactSecretsText,
	type SecurityFindingSeverity,
	type SecurityPolicyV1,
	type SecurityReportCheck,
	type SecurityReportFinding,
} from "@engineering-runtime/runtime";
import { type AddedLineRanges, isLineAddedByDiff } from "./snapshot.ts";

export const DEFAULT_GITLEAKS_RULES_TOML = `title = "engineering-runtime default security rules"

[[rules]]
id = "aws-access-key-id"
description = "AWS Access Key ID"
regex = '''(?:A3T[A-Z0-9]|AKIA|AGPA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}'''
secretGroup = 0

[[rules]]
id = "aws-secret-access-key"
description = "AWS Secret Access Key"
regex = '''(?i)aws[_-]?secret[_-]?access[_-]?key[\\s]*[=:][\\s]*['"][0-9a-zA-Z/+]{40}['"]'''
secretGroup = 0

[[rules]]
id = "github-pat"
description = "GitHub Personal Access Token"
regex = '''(?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36}'''
secretGroup = 0

[[rules]]
id = "github-fine-grained-pat"
description = "GitHub Fine-Grained Personal Access Token"
regex = '''github_pat_[0-9a-zA-Z_]{82}'''
secretGroup = 0

[[rules]]
id = "slack-webhook"
description = "Slack Webhook URL"
regex = '''https://hooks\\.slack\\.com/services/T[a-zA-Z0-9_]{8,12}/B[a-zA-Z0-9_]{8,12}/[a-zA-Z0-9_]{24}'''
secretGroup = 0

[[rules]]
id = "slack-bot-token"
description = "Slack Bot Token"
regex = '''xoxb-[0-9]{10,13}-[0-9]{10,13}-[a-zA-Z0-9]{24}'''
secretGroup = 0

[[rules]]
id = "private-key"
description = "Private Key"
regex = '''-----BEGIN (?:RSA|OPENSSH|DSA|EC|PGP)? PRIVATE KEY-----'''
secretGroup = 0

[[rules]]
id = "generic-api-key"
description = "Generic API Secret Key"
regex = '''(?i)(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)[\\s]*[=:][\\s]*['"][0-9a-zA-Z_\\-]{16,64}['"]'''
secretGroup = 0

[[rules]]
id = "stripe-secret-key"
description = "Stripe Secret Key"
regex = '''sk_live_[0-9a-zA-Z]{24}'''
secretGroup = 0
`;

export interface GitleaksScannerOptions {
	snapshotDir: string;
	policy: SecurityPolicyV1;
	executablePath?: string;
	signal?: AbortSignal;
	baseSnapshotDir?: string;
	manifestPaths?: Set<string>;
	addedLines?: AddedLineRanges;
}

export interface GitleaksScanResult {
	check: SecurityReportCheck;
	findings: SecurityReportFinding[];
	scannerChecksum?: string;
	rulesDigest: string;
}

function sanitizeDiagnostics(text: string): string {
	const redacted = redactSecretsText(text);
	const firstLine = redacted.split("\n")[0]?.trim() ?? "";
	return firstLine.slice(0, 150);
}

function isValidRelativePath(relPath: string): boolean {
	if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\")) return false;
	const normalized = relPath.replace(/\\/g, "/");
	const segments = normalized.split("/");
	if (segments.includes("..") || segments.includes(".")) return false;
	return true;
}

interface RawGitleaksFinding {
	RuleID: string;
	Description: string;
	File: string;
	StartLine: number;
	EndLine: number;
	Match: string;
	Secret: string;
}

/**
 * Resolves the Gitleaks executable from explicit path, environment, PATH, or standard user/system directories.
 */
export function resolveGitleaksExecutable(explicitPath?: string): string | null {
	if (explicitPath) {
		const resolved = resolve(explicitPath);
		return existsSync(resolved) ? resolved : null;
	}

	if (process.env.GITLEAKS_PATH) {
		const resolved = resolve(process.env.GITLEAKS_PATH);
		if (existsSync(resolved)) return resolved;
	}

	try {
		const whichBuf = execFileSync("which", ["gitleaks"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const trimmed = whichBuf.trim();
		if (trimmed && existsSync(trimmed)) return trimmed;
	} catch {
		// which not found or failed
	}

	const home = homedir();
	const candidates = [
		resolve(home, ".local/bin/gitleaks"),
		resolve(home, "go/bin/gitleaks"),
		"/usr/local/bin/gitleaks",
		"/usr/bin/gitleaks",
	];

	for (const path of candidates) {
		if (existsSync(path)) {
			return path;
		}
	}
	return null;
}

/**
 * Computes sha256 of executable binary.
 */
export function computeBinaryChecksum(filePath: string): string {
	const content = readFileSync(filePath);
	return createHash("sha256").update(content).digest("hex");
}

function mapRuleSeverity(ruleId: string): SecurityFindingSeverity {
	if (ruleId.includes("private-key") || ruleId.includes("aws") || ruleId.includes("pat")) {
		return "critical";
	}
	if (ruleId.includes("slack") || ruleId.includes("stripe") || ruleId.includes("key")) {
		return "high";
	}
	return "medium";
}

/**
 * Executes a single gitleaks scan against a target directory under child process supervision.
 */
async function runGitleaksSupervised(
	executablePath: string,
	targetDir: string,
	configFile: string,
	emptyIgnoreFile: string,
	outputReportFile: string,
	timeoutMs: number,
	maxOutputBytes: number,
	signal?: AbortSignal,
): Promise<{ exitCode: number | null; stderr: string; timedOut: boolean; aborted: boolean }> {
	return new Promise((res) => {
		const args = [
			"dir",
			targetDir,
			"--config",
			configFile,
			"--gitleaks-ignore-path",
			emptyIgnoreFile,
			"--ignore-gitleaks-allow",
			"--report-format",
			"json",
			"--report-path",
			outputReportFile,
			"--redact",
			"--no-banner",
		];

		// Clean environment with minimal variables
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: homedir(),
			TMPDIR: tmpdir(),
		};

		let timedOut = false;
		let aborted = false;

		const child = spawn(executablePath, args, {
			cwd: targetDir,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stderr = "";
		let totalBytes = 0;

		const killTree = (sig: NodeJS.Signals = "SIGKILL") => {
			try {
				if (child.pid) process.kill(-child.pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {
					// already dead
				}
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killTree("SIGKILL");
		}, timeoutMs);

		const abortListener = () => {
			aborted = true;
			killTree("SIGKILL");
		};

		if (signal) {
			if (signal.aborted) {
				abortListener();
			} else {
				signal.addEventListener("abort", abortListener, { once: true });
			}
		}

		child.stderr?.on("data", (chunk: Buffer) => {
			totalBytes += chunk.length;
			if (totalBytes <= maxOutputBytes) {
				stderr += chunk.toString("utf8");
			} else {
				killTree("SIGKILL");
			}
		});

		child.on("close", (code) => {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", abortListener);
			res({ exitCode: code, stderr, timedOut, aborted });
		});

		child.on("error", () => {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", abortListener);
			res({ exitCode: -1, stderr, timedOut, aborted });
		});
	});
}

/**
 * Runs Gitleaks secret scanner adapter adhering strictly to Plan 14 contract.
 */
export async function runGitleaksScan(options: GitleaksScannerOptions): Promise<GitleaksScanResult> {
	const startTime = Date.now();
	const startedAt = new Date(startTime).toISOString();

	const executable = resolveGitleaksExecutable(options.executablePath);
	if (!executable) {
		const completedAt = new Date().toISOString();
		return {
			check: {
				id: "gitleaks",
				class: "secret",
				producerProvenance: "host-observed",
				coverage: "missing",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: ["Gitleaks executable not found. Install gitleaks in PATH or specify via policy/GITLEAKS_PATH."],
			},
			findings: [],
			rulesDigest: "unknown",
		};
	}

	const scannerChecksum = computeBinaryChecksum(executable);
	let scannerVersion = "unknown";
	try {
		const verBuf = execFileSync(executable, ["version"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
		scannerVersion = verBuf.trim();
	} catch {
		// keep unknown
	}

	// Prepare rules configuration outside candidate control
	let rulesContent = DEFAULT_GITLEAKS_RULES_TOML;
	let rulesDigest = createHash("sha256").update(rulesContent).digest("hex");

	if (options.policy.rules?.gitleaksRulesPath) {
		const resolvedRulesPath = resolve(options.policy.rules.gitleaksRulesPath);
		if (!existsSync(resolvedRulesPath)) {
			const completedAt = new Date().toISOString();
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt,
					durationMs: Date.now() - startTime,
					reasons: [`Specified gitleaksRulesPath does not exist: ${resolvedRulesPath}`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest: "missing",
			};
		}
		rulesContent = readFileSync(resolvedRulesPath, "utf8");
		rulesDigest = createHash("sha256").update(rulesContent).digest("hex");

		if (options.policy.rules.rulesDigest && options.policy.rules.rulesDigest !== rulesDigest) {
			const completedAt = new Date().toISOString();
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt,
					durationMs: Date.now() - startTime,
					reasons: [
						`Rules digest mismatch: expected ${options.policy.rules.rulesDigest}, computed ${rulesDigest}`,
					],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}
	}

	const workDir = mkdtempSync(join(tmpdir(), "gitleaks-run-"));
	const configFile = join(workDir, "rules.toml");
	const emptyIgnoreFile = join(workDir, ".empty-ignore");
	const candidateReportFile = join(workDir, "candidate-report.json");
	const baseReportFile = join(workDir, "base-report.json");

	writeFileSync(configFile, rulesContent, "utf8");
	writeFileSync(emptyIgnoreFile, "", "utf8");

	const timeoutMs = (options.policy.limits?.maxScannerTimeoutSeconds ?? 60) * 1000;
	const maxOutputBytes = options.policy.limits?.maxOutputBytes ?? 2 * 1024 * 1024;

	try {
		// 1. Scan candidate snapshot
		const candidateRun = await runGitleaksSupervised(
			executable,
			options.snapshotDir,
			configFile,
			emptyIgnoreFile,
			candidateReportFile,
			timeoutMs,
			maxOutputBytes,
			options.signal,
		);

		if (candidateRun.aborted) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: ["Scan aborted by caller."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		if (candidateRun.timedOut) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: [`Scan timed out after ${timeoutMs}ms.`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		if (candidateRun.exitCode !== 0 && candidateRun.exitCode !== 1) {
			const sanitizedErr = candidateRun.stderr ? `: ${sanitizeDiagnostics(candidateRun.stderr)}` : "";
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: [`Gitleaks exited with unexpected code ${candidateRun.exitCode}${sanitizedErr}`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		if (!existsSync(candidateReportFile)) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: [`Gitleaks produced no report file (exit code ${candidateRun.exitCode}).`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		// Read and parse candidate findings
		let rawFindings: RawGitleaksFinding[] = [];
		const jsonText = readFileSync(candidateReportFile, "utf8");
		if (!jsonText.trim()) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: ["Gitleaks JSON report file is empty."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		try {
			const parsed = JSON.parse(jsonText);
			if (!Array.isArray(parsed)) {
				return {
					check: {
						id: "gitleaks",
						class: "secret",
						producerProvenance: "host-observed",
						coverage: "error",
						outcome: "inconclusive",
						startedAt,
						completedAt: new Date().toISOString(),
						durationMs: Date.now() - startTime,
						scannerName: "gitleaks",
						scannerVersion,
						rulesDigest,
						reasons: ["Gitleaks JSON report did not match expected schema: top-level array expected."],
					},
					findings: [],
					scannerChecksum,
					rulesDigest,
				};
			}
			rawFindings = parsed as RawGitleaksFinding[];
		} catch (err) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: [`Failed to parse Gitleaks JSON report: ${err instanceof Error ? err.message : String(err)}`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		// Adapter exit code agreement check:
		// Gitleaks returns 0 for clean (0 leaks) and 1 for findings detected.
		if (candidateRun.exitCode === 0 && rawFindings.length > 0) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: ["Gitleaks exit code 0 contradicts report contents (found secret findings)."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}
		if (candidateRun.exitCode === 1 && rawFindings.length === 0) {
			return {
				check: {
					id: "gitleaks",
					class: "secret",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "gitleaks",
					scannerVersion,
					rulesDigest,
					reasons: ["Gitleaks exit code 1 contradicts report contents (no findings)."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		// 2. Scan base snapshot if provided (to label preexisting findings)
		const baseFindingKeys = new Set<string>();
		if (options.baseSnapshotDir && existsSync(options.baseSnapshotDir)) {
			const baseRun = await runGitleaksSupervised(
				executable,
				options.baseSnapshotDir,
				configFile,
				emptyIgnoreFile,
				baseReportFile,
				timeoutMs,
				maxOutputBytes,
				options.signal,
			);
			if (baseRun.exitCode === 0 || baseRun.exitCode === 1) {
				if (existsSync(baseReportFile)) {
					try {
						const baseJson = readFileSync(baseReportFile, "utf8");
						const baseRaw = JSON.parse(baseJson) as RawGitleaksFinding[];
						for (const bf of baseRaw) {
							const rel = relative(options.baseSnapshotDir, bf.File);
							baseFindingKeys.add(`${bf.RuleID}:${rel}:${bf.StartLine}`);
						}
					} catch {
						// ignore base parse failure, treat candidate findings as new
					}
				}
			}
		}

		// 3. Map and normalize findings
		const excludedPaths = new Set(options.policy.exclusions?.paths ?? []);
		const excludedRuleIds = new Set(options.policy.exclusions?.ruleIds ?? []);

		const findings: SecurityReportFinding[] = [];
		for (const rf of rawFindings) {
			if (!rf || typeof rf !== "object" || !rf.File) continue;
			const resolvedFindingFile = resolve(options.snapshotDir, rf.File);
			const relPath = relative(options.snapshotDir, resolvedFindingFile);

			// Strict path traversal and directory escape validation
			if (relPath.startsWith("..") || !isValidRelativePath(relPath)) {
				continue;
			}

			// Validate against snapshot manifest if provided
			if (options.manifestPaths && !options.manifestPaths.has(relPath)) {
				continue;
			}

			// Exclusions
			if (excludedPaths.has(relPath) || excludedRuleIds.has(rf.RuleID)) {
				continue;
			}

			const added = isLineAddedByDiff(options.addedLines, relPath, rf.StartLine);
			const isPreexisting =
				added === undefined ? baseFindingKeys.has(`${rf.RuleID}:${relPath}:${rf.StartLine}`) : !added;
			const severity = mapRuleSeverity(rf.RuleID);

			const safeMessage = redactSecretsText(
				`Secret detected by rule '${rf.RuleID}': ${rf.Description || "secret pattern match"}`,
			);

			const findingObj: Omit<SecurityReportFinding, "id"> = {
				checkId: "gitleaks",
				ruleId: rf.RuleID || "secret-leak",
				class: "secret",
				severity,
				path: relPath,
				lineStart: rf.StartLine,
				lineEnd: rf.EndLine,
				message: safeMessage,
				remediation: "Remove the secret, rotate the credential, and purge it from history.",
				disposition: isPreexisting ? "preexisting" : "new",
			};

			findings.push({
				...findingObj,
				id: deriveFindingId(findingObj),
			});
		}

		const completedAt = new Date().toISOString();
		const hasFindings = findings.length > 0;

		return {
			check: {
				id: "gitleaks",
				class: "secret",
				producerProvenance: "host-observed",
				coverage: "complete",
				scannerName: "gitleaks",
				scannerVersion,
				rulesDigest,
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				outcome: hasFindings ? "failed" : "passed",
				reasons: hasFindings
					? [`Gitleaks detected ${findings.length} secret finding(s).`]
					: ["Gitleaks completed with no secrets detected."],
			},
			findings,
			scannerChecksum,
			rulesDigest,
		};
	} finally {
		try {
			rmSync(workDir, { recursive: true, force: true });
		} catch {
			// ignore cleanup error
		}
	}
}
