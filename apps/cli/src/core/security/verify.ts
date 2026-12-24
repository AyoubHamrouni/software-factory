import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	buildSecurityReport,
	computePolicyDigest,
	evaluateTraceCapabilityPolicy,
	formatSecurityReportMarkdown,
	type SecurityPolicyV1,
	type SecurityReportCheck,
	type SecurityReportEnvironment,
	type SecurityReportFinding,
	type SecurityReportSubject,
	type SecurityReportTraceCoverage,
	type SecurityReportV1,
	validateSecurityPolicy,
} from "@engineering-runtime/runtime";
import { runGitleaksScan } from "./scanner.ts";
import { runSemgrepScan } from "./semgrep.ts";
import {
	acquireCandidateSnapshot,
	type CandidateSnapshotResult,
	computeAddedLineRanges,
	SnapshotError,
	SnapshotLimitExceededError,
} from "./snapshot.ts";

export interface VerifySecurityDiffOptions {
	repoPath: string;
	baseRef: string;
	headRef: string;
	policyPath: string;
	outputDir: string;
	tracePath?: string;
	gitleaksPath?: string;
	semgrepPath?: string;
	signal?: AbortSignal;
}

export interface VerifySecurityDiffResult {
	report: SecurityReportV1;
	markdown: string;
	outputDir: string;
	manifest: {
		reportId: string;
		createdAt: string;
		files: Array<{ path: string; sha256: string }>;
	};
	exitCode: 0 | 1 | 2;
}

export class SecurityVerificationInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityVerificationInputError";
	}
}

/**
 * Computes sha256 of text buffer.
 */
function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Core security diff verification workflow adhering to Plan 14 contract.
 */
export async function verifySecurityDiff(options: VerifySecurityDiffOptions): Promise<VerifySecurityDiffResult> {
	// 1. Validate output directory
	const resolvedOutput = resolve(options.outputDir);
	if (existsSync(resolvedOutput)) {
		const existingEntries = readdirSync(resolvedOutput);
		if (existingEntries.length > 0) {
			throw new SecurityVerificationInputError(
				`Output directory '${resolvedOutput}' already exists and is not empty. Cannot overwrite existing bundle.`,
			);
		}
	}

	// 2. Read and validate owner policy
	const resolvedPolicyPath = resolve(options.policyPath);
	if (!existsSync(resolvedPolicyPath)) {
		throw new SecurityVerificationInputError(`Policy file does not exist: ${resolvedPolicyPath}`);
	}

	const resolvedRepoPath = resolve(options.repoPath);
	try {
		const realPolicyPath = realpathSync(resolvedPolicyPath);
		const realRepoPath = existsSync(resolvedRepoPath) ? realpathSync(resolvedRepoPath) : resolvedRepoPath;
		if (realPolicyPath === realRepoPath || realPolicyPath.startsWith(`${realRepoPath}/`)) {
			throw new SecurityVerificationInputError(
				`Security policy '${options.policyPath}' resolves inside candidate repository paths. Policy must reside in trusted location outside candidate control.`,
			);
		}
	} catch (err: unknown) {
		if (err instanceof SecurityVerificationInputError) throw err;
	}

	let rawPolicy: unknown;
	try {
		const policyContent = readFileSync(resolvedPolicyPath, "utf8");
		rawPolicy = JSON.parse(policyContent);
	} catch (err: unknown) {
		throw new SecurityVerificationInputError(
			`Failed to parse policy JSON at '${resolvedPolicyPath}': ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	let policy: SecurityPolicyV1;
	try {
		policy = validateSecurityPolicy(rawPolicy);
	} catch (err: unknown) {
		throw new SecurityVerificationInputError(
			`Invalid security policy: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const policyDigest = computePolicyDigest(policy);

	// 3. Acquire candidate snapshot
	let snapshot: CandidateSnapshotResult | null = null;
	let limitExceededMessage: string | null = null;

	try {
		snapshot = acquireCandidateSnapshot({
			repoPath: options.repoPath,
			baseRef: options.baseRef,
			headRef: options.headRef,
			limits: policy.limits,
		});
	} catch (err: unknown) {
		if (err instanceof SnapshotLimitExceededError) {
			limitExceededMessage = err.message;
		} else if (err instanceof SnapshotError) {
			throw new SecurityVerificationInputError(err.message);
		} else {
			throw err;
		}
	}

	const subject: SecurityReportSubject = {
		repositoryPath: resolve(options.repoPath),
		baseCommit: snapshot?.baseCommit ?? options.baseRef,
		headCommit: snapshot?.headCommit ?? options.headRef,
		snapshotDigest: snapshot?.snapshotDigest ?? "none",
		manifestDigest: snapshot?.manifestDigest ?? "none",
		changedFilesCount: snapshot?.changedFiles.length ?? 0,
	};

	const environment: SecurityReportEnvironment = {
		platform: process.platform,
		nodeVersion: process.version,
		isolation: "process-group",
		networkEnforcement: "unrestricted",
		limits: {
			maxChangedPaths: policy.limits?.maxChangedPaths ?? 10_000,
			maxFileSizeBytes: policy.limits?.maxFileSizeBytes ?? 10 * 1024 * 1024,
			maxCapturedContentBytes: policy.limits?.maxCapturedContentBytes ?? 100 * 1024 * 1024,
			maxTimeoutSeconds: policy.limits?.maxScannerTimeoutSeconds ?? 60,
		},
	};

	try {
		// If limits were exceeded during snapshot, construct inconclusive report
		if (limitExceededMessage || !snapshot) {
			const failedCheck = {
				id: "snapshot",
				class: "secret" as const,
				producerProvenance: "host-observed" as const,
				coverage: "unsupported" as const,
				outcome: "inconclusive" as const,
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				durationMs: 0,
				reasons: [limitExceededMessage ?? "Snapshot acquisition failed"],
			};

			const report = buildSecurityReport({
				subject,
				policy,
				policyDigest,
				environment,
				checks: [failedCheck],
				findings: [],
				limitations: ["Candidate snapshot exceeded configured policy limits."],
			});

			return writeBundle(report, resolvedOutput);
		}

		const checks: SecurityReportCheck[] = [];
		const findings: SecurityReportFinding[] = [];
		let traceCoverageResult: SecurityReportTraceCoverage | null = null;
		const manifestPaths = new Set(snapshot.changedFiles.map((f) => f.path));

		// Added-line ranges decide finding disposition: findings on added lines
		// are new, findings elsewhere in changed files are preexisting. When the
		// diff cannot be produced the scanners fail closed (all findings new).
		const addedLines = computeAddedLineRanges(resolvedRepoPath, snapshot.baseCommit, snapshot.headCommit);

		// 4. Run secret scanner check if required
		const wantsSecrets = policy.requiredChecks.includes("gitleaks");
		if (wantsSecrets) {
			const scanResult = await runGitleaksScan({
				snapshotDir: snapshot.snapshotDir,
				policy,
				executablePath: options.gitleaksPath,
				signal: options.signal,
				manifestPaths,
				addedLines,
			});
			checks.push(scanResult.check);
			findings.push(...scanResult.findings);
		}

		// 5. Run Semgrep vulnerability scanner check if required
		const wantsVulns = policy.requiredChecks.includes("semgrep");
		if (wantsVulns) {
			const semgrepResult = await runSemgrepScan({
				snapshotDir: snapshot.snapshotDir,
				policy,
				executablePath: options.semgrepPath,
				signal: options.signal,
				manifestPaths,
				addedLines,
			});
			checks.push(semgrepResult.check);
			findings.push(...semgrepResult.findings);
		}

		// 6. Run trace capability check if required
		const wantsTrace = policy.requiredChecks.includes("trace-capability");
		if (wantsTrace) {
			if (options.tracePath) {
				const resolvedTracePath = resolve(options.tracePath);
				if (!existsSync(resolvedTracePath)) {
					checks.push({
						id: "trace-capability",
						class: "capability",
						producerProvenance: "host-observed",
						coverage: "missing",
						outcome: "inconclusive",
						startedAt: new Date().toISOString(),
						completedAt: new Date().toISOString(),
						durationMs: 0,
						reasons: [`Specified trace file does not exist: ${resolvedTracePath}`],
					});
				} else {
					try {
						const traceJson = readFileSync(resolvedTracePath, "utf8");
						const rawTrace = JSON.parse(traceJson);
						const traceEval = evaluateTraceCapabilityPolicy({
							trace: rawTrace,
							policy,
							subject,
						});
						checks.push(traceEval.check);
						findings.push(...traceEval.findings);
						traceCoverageResult = traceEval.traceCoverage;
					} catch (err: unknown) {
						checks.push({
							id: "trace-capability",
							class: "capability",
							producerProvenance: "imported-claim",
							coverage: "error",
							outcome: "inconclusive",
							startedAt: new Date().toISOString(),
							completedAt: new Date().toISOString(),
							durationMs: 0,
							reasons: [
								`Failed to read or parse trace file: ${err instanceof Error ? err.message : String(err)}`,
							],
						});
					}
				}
			} else {
				checks.push({
					id: "trace-capability",
					class: "capability",
					producerProvenance: "host-observed",
					coverage: "missing",
					outcome: "inconclusive",
					startedAt: new Date().toISOString(),
					completedAt: new Date().toISOString(),
					durationMs: 0,
					reasons: ["Required check 'trace-capability' missing: --trace file was not provided."],
				});
			}
		}

		const limitations: string[] = [];
		if (policy.profile === "preview-secrets") {
			limitations.push(
				"Preview profile: scanning covers committed content diff only.",
				"No guarantee of total absence of unknown secrets or runtime network exfiltration.",
			);
		} else if (policy.profile === "diff-only") {
			limitations.push(
				"Diff-only profile: covers committed content diff only.",
				"Runtime behavior, tool execution, and network exfiltration are unobserved.",
			);
		} else if (policy.profile === "observed-execution") {
			limitations.push(
				"Observed-execution profile: includes verified gateway trace.",
				"Unmonitored subprocess internals, shell descendants, and off-gateway effects remain unobserved.",
			);
		}

		// Disclose dirty worktree if present
		if (snapshot.hasDirtyWorktree) {
			limitations.push(
				`Repository contains ${snapshot.dirtyFilesCount} uncommitted/dirty change(s) that were excluded from scan.`,
			);
		}

		// Disclose unsupported candidate items
		if (snapshot.unsupportedItems.length > 0) {
			for (const item of snapshot.unsupportedItems) {
				limitations.push(`Unsupported item '${item.path}': ${item.reason}`);
			}
			// Mark diff check coverage as unsupported if any relevant unsupported items were present
			for (const chk of checks) {
				if (chk.class === "secret" || chk.class === "vulnerability") {
					chk.coverage = "unsupported";
					chk.reasons.push(
						`Candidate contains ${snapshot.unsupportedItems.length} unsupported item(s) (binaries, symlinks, or LFS pointers).`,
					);
				}
			}
		}

		const report = buildSecurityReport({
			subject,
			policy,
			policyDigest,
			environment,
			checks,
			findings,
			traceCoverage: traceCoverageResult,
			limitations,
		});

		return writeBundle(report, resolvedOutput);
	} finally {
		snapshot?.cleanup();
	}
}

/**
 * Writes atomic bundle (report.json, report.md, manifest.json) via sibling staging directory.
 * Refuses symlink escapes and guarantees complete promotion.
 */
function writeBundle(report: SecurityReportV1, outputDir: string): VerifySecurityDiffResult {
	if (existsSync(outputDir)) {
		const stat = lstatSync(outputDir);
		if (stat.isSymbolicLink()) {
			throw new SecurityVerificationInputError(`Output directory cannot be a symbolic link: ${outputDir}`);
		}
	}

	const parentDir = dirname(outputDir);
	mkdirSync(parentDir, { recursive: true, mode: 0o700 });

	// Private sibling staging directory with ownership marker
	const stagingDir = join(parentDir, `.sec-staging-${randomUUID()}`);
	mkdirSync(stagingDir, { mode: 0o700 });

	try {
		const jsonText = JSON.stringify(report, null, 2);
		const mdText = formatSecurityReportMarkdown(report);

		const reportJsonPath = join(stagingDir, "report.json");
		const reportMdPath = join(stagingDir, "report.md");
		const manifestPath = join(stagingDir, "manifest.json");

		writeFileSync(reportJsonPath, jsonText, { encoding: "utf8", mode: 0o600 });
		writeFileSync(reportMdPath, mdText, { encoding: "utf8", mode: 0o600 });

		const manifest = {
			reportId: report.reportId,
			createdAt: report.createdAt,
			files: [
				{ path: "report.json", sha256: sha256(jsonText) },
				{ path: "report.md", sha256: sha256(mdText) },
			],
		};

		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });

		// Atomic promotion
		if (existsSync(outputDir)) {
			rmSync(outputDir, { recursive: true, force: true });
		}
		renameSync(stagingDir, outputDir);

		const exitCode: 0 | 1 | 2 = report.verdict === "pass" ? 0 : report.verdict === "fail" ? 1 : 2;

		return {
			report,
			markdown: mdText,
			outputDir,
			manifest,
			exitCode,
		};
	} catch (err) {
		try {
			rmSync(stagingDir, { recursive: true, force: true });
		} catch {
			// ignore cleanup
		}
		throw err;
	}
}
