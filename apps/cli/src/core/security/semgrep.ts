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

export const DEFAULT_SEMGREP_RULES_YAML = `rules:
  - id: ts-command-injection-child-process
    message: "Potential command injection in child process shell execution with dynamic command argument."
    languages:
      - typescript
      - javascript
    severity: ERROR
    metadata:
      class: vulnerability
      category: security
      cwe: "CWE-78: OS Command Injection"
    pattern-either:
      - pattern: "exec($X + $Y, ...)"
      - pattern: "execSync($X + $Y, ...)"
      - pattern: "child_process.exec($X + $Y, ...)"
      - pattern: "child_process.execSync($X + $Y, ...)"
      - pattern: "exec(\`...\${...}...\`, ...)"
      - pattern: "execSync(\`...\${...}...\`, ...)"
      - pattern: "child_process.exec(\`...\${...}...\`, ...)"
      - pattern: "child_process.execSync(\`...\${...}...\`, ...)"
      - pattern: "spawn($CMD, $ARGS, {..., shell: true, ...})"
      - pattern: "spawnSync($CMD, $ARGS, {..., shell: true, ...})"
      - pattern: "child_process.spawn($CMD, $ARGS, {..., shell: true, ...})"
      - pattern: "child_process.spawnSync($CMD, $ARGS, {..., shell: true, ...})"
      - patterns:
          - pattern-either:
              - pattern: "exec($CMD, ...)"
              - pattern: "execSync($CMD, ...)"
              - pattern: "child_process.exec($CMD, ...)"
              - pattern: "child_process.execSync($CMD, ...)"
          - metavariable-regex:
              metavariable: $CMD
              regex: "^[a-zA-Z_$][a-zA-Z0-9_$]*$"
`;

export interface SemgrepScannerOptions {
	snapshotDir: string;
	policy: SecurityPolicyV1;
	executablePath?: string;
	signal?: AbortSignal;
	baseSnapshotDir?: string;
	manifestPaths?: Set<string>;
	addedLines?: AddedLineRanges;
}

export interface SemgrepScanResult {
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

interface RawSemgrepResult {
	check_id: string;
	path: string;
	start: { line: number; col: number };
	end: { line: number; col: number };
	extra: {
		message: string;
		severity: string;
	};
}

interface RawSemgrepReport {
	results: RawSemgrepResult[];
	errors?: Array<{ message: string; path?: string }>;
}

/**
 * Resolves the Semgrep executable from explicit path, environment, PATH, or standard directories.
 */
export function resolveSemgrepExecutable(explicitPath?: string): string | null {
	if (explicitPath) {
		const resolved = resolve(explicitPath);
		return existsSync(resolved) ? resolved : null;
	}

	if (process.env.SEMGREP_PATH) {
		const resolved = resolve(process.env.SEMGREP_PATH);
		if (existsSync(resolved)) return resolved;
	}

	try {
		const whichBuf = execFileSync("which", ["semgrep"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const trimmed = whichBuf.trim();
		if (trimmed && existsSync(trimmed)) return trimmed;
	} catch {
		// which not found
	}

	const home = homedir();
	const candidates = [resolve(home, ".local/bin/semgrep"), "/usr/local/bin/semgrep", "/usr/bin/semgrep"];

	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	return null;
}

/**
 * Executes a Semgrep scan under child process supervision.
 */
async function runSemgrepSupervised(
	executablePath: string,
	targetDir: string,
	rulesFile: string,
	outputReportFile: string,
	timeoutMs: number,
	maxOutputBytes: number,
	signal?: AbortSignal,
): Promise<{ exitCode: number | null; stderr: string; timedOut: boolean; aborted: boolean }> {
	return new Promise((res) => {
		const args = [
			"scan",
			targetDir,
			"--config",
			rulesFile,
			"--json",
			"--output",
			outputReportFile,
			"--metrics=off",
			"--disable-nosem",
			"--disable-version-check",
			"--no-git-ignore",
		];

		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: homedir(),
			TMPDIR: tmpdir(),
			SEMGREP_SEND_METRICS: "off",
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

function mapSemgrepSeverity(sev: string): SecurityFindingSeverity {
	const s = sev.toUpperCase();
	if (s === "ERROR") return "critical";
	if (s === "WARNING") return "high";
	return "medium";
}

/**
 * Runs Semgrep vulnerability scanner adapter adhering strictly to Plan 15 contract.
 */
export async function runSemgrepScan(options: SemgrepScannerOptions): Promise<SemgrepScanResult> {
	const startTime = Date.now();
	const startedAt = new Date(startTime).toISOString();

	const executable = resolveSemgrepExecutable(options.executablePath);
	if (!executable) {
		const completedAt = new Date().toISOString();
		return {
			check: {
				id: "semgrep",
				class: "vulnerability",
				producerProvenance: "host-observed",
				coverage: "missing",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: ["Semgrep executable not found. Install semgrep or specify via SEMGREP_PATH."],
			},
			findings: [],
			rulesDigest: "unknown",
		};
	}

	const content = readFileSync(executable);
	const scannerChecksum = createHash("sha256").update(content).digest("hex");

	let scannerVersion = "unknown";
	try {
		const verBuf = execFileSync(executable, ["--version"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
		scannerVersion = verBuf.trim();
	} catch {
		// keep unknown
	}

	// Prepare rule pack
	let rulesContent = DEFAULT_SEMGREP_RULES_YAML;
	let rulesDigest = createHash("sha256").update(rulesContent).digest("hex");

	if (options.policy.rules && "semgrepRulesPath" in options.policy.rules) {
		const customPath = (options.policy.rules as Record<string, string>).semgrepRulesPath;
		if (customPath) {
			const resolvedPath = resolve(customPath);
			if (!existsSync(resolvedPath)) {
				const completedAt = new Date().toISOString();
				return {
					check: {
						id: "semgrep",
						class: "vulnerability",
						producerProvenance: "host-observed",
						coverage: "error",
						outcome: "inconclusive",
						startedAt,
						completedAt,
						durationMs: Date.now() - startTime,
						reasons: [`Specified semgrepRulesPath does not exist: ${resolvedPath}`],
					},
					findings: [],
					scannerChecksum,
					rulesDigest: "missing",
				};
			}
			rulesContent = readFileSync(resolvedPath, "utf8");
			rulesDigest = createHash("sha256").update(rulesContent).digest("hex");
		}
	}

	const expectedDigest =
		options.policy.rules && "rulesDigest" in options.policy.rules
			? (options.policy.rules as Record<string, string>).rulesDigest
			: undefined;
	if (expectedDigest && expectedDigest !== rulesDigest) {
		const completedAt = new Date().toISOString();
		return {
			check: {
				id: "semgrep",
				class: "vulnerability",
				producerProvenance: "host-observed",
				coverage: "error",
				outcome: "inconclusive",
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				reasons: [`Rules digest mismatch: expected ${expectedDigest}, computed ${rulesDigest}`],
			},
			findings: [],
			scannerChecksum,
			rulesDigest,
		};
	}

	const workDir = mkdtempSync(join(tmpdir(), "semgrep-run-"));
	const configFile = join(workDir, "rules.yaml");
	const candidateReportFile = join(workDir, "candidate-report.json");
	const baseReportFile = join(workDir, "base-report.json");

	writeFileSync(configFile, rulesContent, "utf8");

	const timeoutMs = (options.policy.limits?.maxScannerTimeoutSeconds ?? 60) * 1000;
	const maxOutputBytes = options.policy.limits?.maxOutputBytes ?? 2 * 1024 * 1024;

	try {
		const candidateRun = await runSemgrepSupervised(
			executable,
			options.snapshotDir,
			configFile,
			candidateReportFile,
			timeoutMs,
			maxOutputBytes,
			options.signal,
		);

		if (candidateRun.aborted) {
			return {
				check: {
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: ["Semgrep scan aborted by caller."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		if (candidateRun.timedOut) {
			return {
				check: {
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: [`Semgrep scan timed out after ${timeoutMs}ms.`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		// Semgrep exit codes:
		// 0: success (with or without findings)
		// 1: error or blocker
		// Read report file regardless of exit code if it exists
		if (!existsSync(candidateReportFile)) {
			const sanitizedErr = candidateRun.stderr ? `: ${sanitizeDiagnostics(candidateRun.stderr)}` : "";
			return {
				check: {
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: [`Semgrep produced no report file (exit code ${candidateRun.exitCode})${sanitizedErr}`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		let rawReport: RawSemgrepReport = { results: [] };
		const jsonText = readFileSync(candidateReportFile, "utf8");
		if (!jsonText.trim()) {
			return {
				check: {
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: ["Semgrep JSON report file is empty."],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		try {
			const parsed = JSON.parse(jsonText);
			if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.results)) {
				return {
					check: {
						id: "semgrep",
						class: "vulnerability",
						producerProvenance: "host-observed",
						coverage: "error",
						outcome: "inconclusive",
						startedAt,
						completedAt: new Date().toISOString(),
						durationMs: Date.now() - startTime,
						scannerName: "semgrep",
						scannerVersion,
						rulesDigest,
						reasons: ["Semgrep JSON report did not match expected schema: results array missing."],
					},
					findings: [],
					scannerChecksum,
					rulesDigest,
				};
			}
			rawReport = parsed as RawSemgrepReport;
		} catch (err) {
			return {
				check: {
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: [`Failed to parse Semgrep JSON report: ${err instanceof Error ? err.message : String(err)}`],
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
					id: "semgrep",
					class: "vulnerability",
					producerProvenance: "host-observed",
					coverage: "error",
					outcome: "inconclusive",
					startedAt,
					completedAt: new Date().toISOString(),
					durationMs: Date.now() - startTime,
					scannerName: "semgrep",
					scannerVersion,
					rulesDigest,
					reasons: [`Semgrep failed with code ${candidateRun.exitCode}${sanitizedErr}`],
				},
				findings: [],
				scannerChecksum,
				rulesDigest,
			};
		}

		// Scan base snapshot if provided to detect preexisting vulnerabilities
		const baseFindingKeys = new Set<string>();
		if (options.baseSnapshotDir && existsSync(options.baseSnapshotDir)) {
			await runSemgrepSupervised(
				executable,
				options.baseSnapshotDir,
				configFile,
				baseReportFile,
				timeoutMs,
				maxOutputBytes,
				options.signal,
			);
			if (existsSync(baseReportFile)) {
				try {
					const baseJson = readFileSync(baseReportFile, "utf8");
					const baseReport = JSON.parse(baseJson) as RawSemgrepReport;
					for (const br of baseReport.results) {
						const rel = relative(options.baseSnapshotDir, br.path);
						const normId = br.check_id.includes(".")
							? br.check_id.slice(br.check_id.lastIndexOf(".") + 1)
							: br.check_id;
						baseFindingKeys.add(`${br.check_id}:${rel}:${br.start.line}`);
						baseFindingKeys.add(`${normId}:${rel}:${br.start.line}`);
					}
				} catch {
					// ignore base parse failure
				}
			}
		}

		const excludedPaths = new Set(options.policy.exclusions?.paths ?? []);
		const excludedRuleIds = new Set(options.policy.exclusions?.ruleIds ?? []);

		const findings: SecurityReportFinding[] = [];
		for (const r of rawReport.results) {
			if (!r || typeof r !== "object" || !r.path) continue;
			const resolvedFile = resolve(options.snapshotDir, r.path);
			const relPath = relative(options.snapshotDir, resolvedFile);

			// Strict path traversal and directory escape validation
			if (relPath.startsWith("..") || !isValidRelativePath(relPath)) {
				continue;
			}

			// Validate against snapshot manifest if provided
			if (options.manifestPaths && !options.manifestPaths.has(relPath)) {
				continue;
			}

			const normalizedRuleId = r.check_id.includes(".")
				? r.check_id.slice(r.check_id.lastIndexOf(".") + 1)
				: r.check_id;
			if (excludedPaths.has(relPath) || excludedRuleIds.has(r.check_id) || excludedRuleIds.has(normalizedRuleId)) {
				continue;
			}

			const added = isLineAddedByDiff(options.addedLines, relPath, r.start.line);
			const isPreexisting =
				added === undefined
					? baseFindingKeys.has(`${r.check_id}:${relPath}:${r.start.line}`) ||
						baseFindingKeys.has(`${normalizedRuleId}:${relPath}:${r.start.line}`)
					: !added;
			const severity = mapSemgrepSeverity(r.extra.severity);
			const safeMessage = redactSecretsText(
				`Vulnerability detected by rule '${normalizedRuleId}': ${r.extra.message}`,
			);

			const findingObj: Omit<SecurityReportFinding, "id"> = {
				checkId: "semgrep",
				ruleId: normalizedRuleId,
				class: "vulnerability",
				severity,
				path: relPath,
				lineStart: r.start.line,
				lineEnd: r.end.line,
				message: safeMessage,
				remediation: "Avoid dynamic command invocation with child_process shell: true or unsanitized strings.",
				disposition: isPreexisting ? "preexisting" : "new",
			};

			findings.push({
				...findingObj,
				id: deriveFindingId(findingObj),
			});
		}

		const hasParserErrors = Array.isArray(rawReport.errors) && rawReport.errors.length > 0;
		const reasons: string[] = [];
		const hasFindings = findings.length > 0;
		if (hasFindings) {
			reasons.push(`Semgrep detected ${findings.length} vulnerability finding(s).`);
		}
		if (hasParserErrors) {
			reasons.push(
				`Semgrep encountered ${rawReport.errors!.length} parser error(s) during scan; coverage is incomplete.`,
			);
			for (const err of rawReport.errors!) {
				reasons.push(`Parser diagnostic: ${sanitizeDiagnostics(err.message)}`);
			}
		}
		if (!hasFindings && !hasParserErrors) {
			reasons.push("Semgrep completed with zero vulnerabilities detected.");
		}

		const completedAt = new Date().toISOString();
		const coverage = hasParserErrors ? "error" : "complete";
		let outcome: SecurityReportCheck["outcome"];
		if (hasParserErrors) {
			outcome = "inconclusive";
		} else {
			outcome = hasFindings ? "failed" : "passed";
		}

		return {
			check: {
				id: "semgrep",
				class: "vulnerability",
				producerProvenance: "host-observed",
				coverage,
				scannerName: "semgrep",
				scannerVersion,
				rulesDigest,
				startedAt,
				completedAt,
				durationMs: Date.now() - startTime,
				outcome,
				reasons,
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
