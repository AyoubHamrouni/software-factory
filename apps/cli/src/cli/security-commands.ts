import chalk from "chalk";
import { runSecurityDoctor, type SecurityDoctorOptions } from "../core/security/doctor.ts";
import { initSecurityPolicy, type PolicyInitOptions } from "../core/security/policy-init.ts";
import { readSecurityBundle } from "../core/security/report-reader.ts";
import {
	SecurityVerificationInputError,
	type VerifySecurityDiffOptions,
	verifySecurityDiff,
} from "../core/security/verify.ts";

function printSecurityHelp(): void {
	console.log(`Usage:
  engineering-runtime security <subcommand> [options]

Independently inspect committed git changes between base and head for security findings.

Subcommands:
  verify       Perform standalone security verification on a git diff
  doctor       Check platform, toolchain, rules, and environment prerequisites
  policy init  Initialize an owner security policy from a verified profile and lock
  report       Read, validate, and inspect a local security verification report bundle

Run 'engineering-runtime security <subcommand> --help' for options on a specific subcommand.

Exit codes:
  0   Passed / Ready
  1   Failed / Invalid
  2   Inconclusive / Review needed
  3   Error (invalid CLI arguments, schema violation, or storage error)
`);
}

function printVerifyHelp(): void {
	console.log(`Usage:
  engineering-runtime security verify --repo <path> --base <commit> --head <commit> --policy <file> --output <dir> [--trace <file>] [--gitleaks-path <p>] [--semgrep-path <p>] [--json]

Options:
  --repo <path>         Local candidate repository path (required)
  --base <commit>       Base commit SHA or reference (required, must be ancestor of head)
  --head <commit>       Head commit SHA or reference (required)
  --policy <file>       Path to trusted owner policy JSON file outside candidate (required)
  --output <dir>        Directory to write report.json, report.md, and manifest.json (required)
  --trace <file>        Optional observed execution trace file
  --gitleaks-path <p>   Path to explicit gitleaks binary executable
  --semgrep-path <p>    Path to explicit semgrep binary executable
  --json                Output report JSON to stdout
  --help, -h            Show this help message
`);
}

function printDoctorHelp(): void {
	console.log(`Usage:
  engineering-runtime security doctor [--policy <file>] [--gitleaks-path <p>] [--semgrep-path <p>] [--json]

Options:
  --policy <file>       Optional owner policy file to check version pins and rule availability
  --gitleaks-path <p>   Path to explicit gitleaks binary executable
  --semgrep-path <p>    Path to explicit semgrep binary executable
  --json                Output doctor diagnostic JSON to stdout
  --help, -h            Show this help message
`);
}

function printPolicyHelp(): void {
	console.log(`Usage:
  engineering-runtime security policy init --profile <profile> --output <file> [--toolchain <lock>] [--repo <path>] [--force] [--json]

Options:
  --profile <profile>   Policy profile: 'preview-secrets' (minimal-diff), 'diff-only' (standard-diff), or 'observed-execution' (required)
  --output <file>       Output policy JSON file path outside candidate repository (required)
  --toolchain <lock>    Optional path to custom toolchain lock file (defaults to certified release lock)
  --repo <path>         Candidate repository path to ensure output policy stays outside candidate control
  --force               Overwrite existing output file
  --json                Output generated policy JSON to stdout
  --help, -h            Show this help message
`);
}

function printReportHelp(): void {
	console.log(`Usage:
  engineering-runtime security report <bundle-dir> [--json]

Options:
  <bundle-dir>          Directory containing report.json and manifest.json (required)
  --json                Output report JSON to stdout
  --help, -h            Show this help message
`);
}

interface ParsedSecurityArgs {
	subcommand?: string;
	policyAction?: string;
	help: boolean;
	json: boolean;
	force: boolean;
	repo?: string;
	base?: string;
	head?: string;
	policy?: string;
	output?: string;
	trace?: string;
	profile?: string;
	toolchain?: string;
	bundleDir?: string;
	gitleaksPath?: string;
	semgrepPath?: string;
	unknownOption?: string;
	missingOptionValue?: string;
}

function parseSecurityArgs(args: string[]): ParsedSecurityArgs {
	const parsed: ParsedSecurityArgs = {
		help: false,
		json: false,
		force: false,
	};

	if (args.length <= 1 || args[1] === "--help" || args[1] === "-h" || args[1] === "help") {
		parsed.help = true;
		return parsed;
	}

	parsed.subcommand = args[1];
	let subArgs = args.slice(2);

	if (parsed.subcommand === "policy") {
		if (subArgs.length > 0 && !subArgs[0].startsWith("-")) {
			parsed.policyAction = subArgs[0];
			subArgs = subArgs.slice(1);
		}
	}

	for (let i = 0; i < subArgs.length; i++) {
		const arg = subArgs[i];
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
		} else if (arg === "--json") {
			parsed.json = true;
		} else if (arg === "--force") {
			parsed.force = true;
		} else if (arg === "--repo") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--repo";
				return parsed;
			}
			parsed.repo = subArgs[i];
		} else if (arg.startsWith("--repo=")) {
			parsed.repo = arg.slice("--repo=".length);
		} else if (arg === "--base") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--base";
				return parsed;
			}
			parsed.base = subArgs[i];
		} else if (arg.startsWith("--base=")) {
			parsed.base = arg.slice("--base=".length);
		} else if (arg === "--head") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--head";
				return parsed;
			}
			parsed.head = subArgs[i];
		} else if (arg.startsWith("--head=")) {
			parsed.head = arg.slice("--head=".length);
		} else if (arg === "--policy") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--policy";
				return parsed;
			}
			parsed.policy = subArgs[i];
		} else if (arg.startsWith("--policy=")) {
			parsed.policy = arg.slice("--policy=".length);
		} else if (arg === "--output") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--output";
				return parsed;
			}
			parsed.output = subArgs[i];
		} else if (arg.startsWith("--output=")) {
			parsed.output = arg.slice("--output=".length);
		} else if (arg === "--profile") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--profile";
				return parsed;
			}
			parsed.profile = subArgs[i];
		} else if (arg.startsWith("--profile=")) {
			parsed.profile = arg.slice("--profile=".length);
		} else if (arg === "--toolchain") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--toolchain";
				return parsed;
			}
			parsed.toolchain = subArgs[i];
		} else if (arg.startsWith("--toolchain=")) {
			parsed.toolchain = arg.slice("--toolchain=".length);
		} else if (arg === "--bundle") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--bundle";
				return parsed;
			}
			parsed.bundleDir = subArgs[i];
		} else if (arg.startsWith("--bundle=")) {
			parsed.bundleDir = arg.slice("--bundle=".length);
		} else if (arg === "--trace") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--trace";
				return parsed;
			}
			parsed.trace = subArgs[i];
		} else if (arg.startsWith("--trace=")) {
			parsed.trace = arg.slice("--trace=".length);
		} else if (arg === "--gitleaks-path") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--gitleaks-path";
				return parsed;
			}
			parsed.gitleaksPath = subArgs[i];
		} else if (arg.startsWith("--gitleaks-path=")) {
			parsed.gitleaksPath = arg.slice("--gitleaks-path=".length);
		} else if (arg === "--semgrep-path") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--semgrep-path";
				return parsed;
			}
			parsed.semgrepPath = subArgs[i];
		} else if (arg.startsWith("--semgrep-path=")) {
			parsed.semgrepPath = arg.slice("--semgrep-path=".length);
		} else if (!arg.startsWith("-")) {
			// Positional argument for report bundle
			if (parsed.subcommand === "report" && !parsed.bundleDir) {
				parsed.bundleDir = arg;
			} else {
				parsed.unknownOption = arg;
				return parsed;
			}
		} else if (arg.startsWith("-")) {
			parsed.unknownOption = arg;
			return parsed;
		}
	}

	return parsed;
}

/**
 * Handles `engineering-runtime security ...` command invocations.
 * Returns true if the command was recognized, false otherwise.
 */
export async function handleSecurityCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "security") {
		return false;
	}

	const parsed = parseSecurityArgs(args);

	if (parsed.help && (!parsed.subcommand || parsed.subcommand === "help")) {
		printSecurityHelp();
		process.exitCode = 0;
		return true;
	}

	if (parsed.missingOptionValue) {
		console.error(chalk.red(`Error: Missing value for ${parsed.missingOptionValue}`));
		process.exitCode = 3;
		return true;
	}

	if (parsed.unknownOption) {
		console.error(chalk.red(`Error: Unknown option '${parsed.unknownOption}' for security command`));
		process.exitCode = 3;
		return true;
	}

	// 1. DOCTOR
	if (parsed.subcommand === "doctor") {
		if (parsed.help) {
			printDoctorHelp();
			process.exitCode = 0;
			return true;
		}

		try {
			const doctorOptions: SecurityDoctorOptions = {
				policyPath: parsed.policy,
				gitleaksPath: parsed.gitleaksPath,
				semgrepPath: parsed.semgrepPath,
			};

			const report = await runSecurityDoctor(doctorOptions);

			if (parsed.json) {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(chalk.bold("Security Prerequisites Doctor\n"));
				console.log(
					`Platform: ${report.platform.os}-${report.platform.arch} (Node: ${report.platform.nodeVersion}) [${report.platform.certified ? chalk.green("CERTIFIED") : chalk.yellow("EXPERIMENTAL")}]`,
				);
				console.log(
					`Network Isolation: ${report.isolation.networkEnforcement} (Supervision: ${report.isolation.processSupervision})`,
				);
				console.log("\nScanners:");
				console.log(
					`- Git:      ${report.scanners.git.found ? `${chalk.green("Found")} (${report.scanners.git.version})` : chalk.red("Missing")}`,
				);
				console.log(
					`- Gitleaks: ${report.scanners.gitleaks.found ? `${chalk.green("Found")} (${report.scanners.gitleaks.version} @ ${report.scanners.gitleaks.path ?? ""})` : chalk.yellow("Missing")}`,
				);
				console.log(
					`- Semgrep:  ${report.scanners.semgrep.found ? `${chalk.green("Found")} (${report.scanners.semgrep.version} @ ${report.scanners.semgrep.path ?? ""})` : chalk.yellow("Missing")}`,
				);

				console.log("\nChecks:");
				for (const c of report.checks) {
					const badge =
						c.status === "pass"
							? chalk.green("PASS")
							: c.status === "warn"
								? chalk.yellow("WARN")
								: chalk.red("FAIL");
					console.log(`[${badge}] [${c.code}] ${c.message}`);
				}

				const statusColor =
					report.status === "ready" ? chalk.green : report.status === "inconclusive" ? chalk.yellow : chalk.red;
				console.log(`\nOverall Doctor Status: ${statusColor(report.status.toUpperCase())}`);
				console.log(`Next setup step: ${report.nextStep}\n`);
			}

			process.exitCode = report.status === "ready" ? 0 : report.status === "inconclusive" ? 2 : 1;
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(chalk.red(`Doctor execution failed: ${msg}`));
			process.exitCode = 3;
			return true;
		}
	}

	// 2. POLICY
	if (parsed.subcommand === "policy") {
		if (parsed.help || !parsed.policyAction || parsed.policyAction === "help") {
			printPolicyHelp();
			process.exitCode = 0;
			return true;
		}

		if (parsed.policyAction !== "init") {
			console.error(chalk.red(`Error: Unknown policy action '${parsed.policyAction}'. Supported actions: init`));
			process.exitCode = 3;
			return true;
		}

		if (!parsed.profile || !parsed.output) {
			console.error(chalk.red("Error: 'security policy init' requires --profile <profile> and --output <file>"));
			process.exitCode = 3;
			return true;
		}

		try {
			const options: PolicyInitOptions = {
				profile: parsed.profile,
				outputPath: parsed.output,
				toolchainPath: parsed.toolchain,
				repoPath: parsed.repo,
				force: parsed.force,
			};

			const result = initSecurityPolicy(options);

			if (parsed.json) {
				console.log(JSON.stringify(result.policy, null, 2));
			} else {
				console.log(chalk.green(`Security policy initialized successfully:`));
				console.log(`  File:    ${result.filePath}`);
				console.log(`  Profile: ${result.policy.profile}`);
				console.log(`  Checks:  ${result.policy.requiredChecks.join(", ")}`);
				console.log(
					`  Limits:  ${result.policy.limits?.maxChangedPaths} files, ${result.policy.limits?.maxTotalTimeoutSeconds}s timeout`,
				);
			}

			process.exitCode = 0;
			return true;
		} catch (err) {
			if (err instanceof SecurityVerificationInputError) {
				console.error(chalk.red(`Error: ${err.message}`));
			} else {
				const msg = err instanceof Error ? err.message : String(err);
				console.error(chalk.red(`Failed to initialize policy: ${msg}`));
			}
			process.exitCode = 3;
			return true;
		}
	}

	// 3. REPORT
	if (parsed.subcommand === "report") {
		if (parsed.help) {
			printReportHelp();
			process.exitCode = 0;
			return true;
		}

		if (!parsed.bundleDir) {
			console.error(chalk.red("Error: 'security report' requires a bundle directory path"));
			printReportHelp();
			process.exitCode = 3;
			return true;
		}

		try {
			const result = readSecurityBundle({ bundleDir: parsed.bundleDir });

			if (parsed.json) {
				console.log(JSON.stringify(result.report, null, 2));
			} else {
				const verdictColor =
					result.report.verdict === "pass"
						? chalk.green
						: result.report.verdict === "fail"
							? chalk.red
							: chalk.yellow;
				console.log(chalk.bold("Security Verification Report\n"));
				console.log(`Report ID: ${result.report.reportId}`);
				console.log(`Created:   ${result.report.createdAt}`);
				console.log(`Verdict:   ${verdictColor(result.report.verdict.toUpperCase())}`);
				console.log(`Profile:   ${result.report.policy.profile}`);
				console.log(
					`Subject:   ${result.report.subject.repositoryPath} (${result.report.subject.changedFilesCount} changed files)`,
				);
				console.log(
					`Commits:   ${result.report.subject.baseCommit.slice(0, 10)}..${result.report.subject.headCommit.slice(0, 10)}`,
				);

				console.log("\nChecks:");
				for (const c of result.report.checks) {
					const outcomeColor =
						c.outcome === "passed" ? chalk.green : c.outcome === "failed" ? chalk.red : chalk.yellow;
					console.log(
						`- [${outcomeColor(c.outcome.toUpperCase())}] ${c.id} (${c.coverage}, ${c.producerProvenance}) [${c.durationMs}ms]`,
					);
					for (const r of c.reasons) {
						console.log(`    Reason: ${r}`);
					}
				}

				if (result.report.findings.length > 0) {
					console.log(chalk.red(`\nFindings (${result.report.findings.length}):`));
					for (const f of result.report.findings) {
						console.log(`- [${f.severity.toUpperCase()}] ${f.path}:${f.lineStart ?? "?"} - ${f.message}`);
					}
				}

				if (result.report.limitations.length > 0) {
					console.log("\nLimitations:");
					for (const l of result.report.limitations) {
						console.log(`- ${l}`);
					}
				}
			}

			process.exitCode = result.exitCode;
			return true;
		} catch (err) {
			if (err instanceof SecurityVerificationInputError) {
				console.error(chalk.red(`Error: ${err.message}`));
			} else {
				const msg = err instanceof Error ? err.message : String(err);
				console.error(chalk.red(`Failed to read report bundle: ${msg}`));
			}
			process.exitCode = 3;
			return true;
		}
	}

	// 4. VERIFY
	if (parsed.subcommand !== "verify") {
		console.error(chalk.red(`Error: Unknown security subcommand '${parsed.subcommand}'`));
		printSecurityHelp();
		process.exitCode = 3;
		return true;
	}

	if (parsed.help) {
		printVerifyHelp();
		process.exitCode = 0;
		return true;
	}

	// Validate required options for verify
	const missingRequired: string[] = [];
	if (!parsed.repo) missingRequired.push("--repo <path>");
	if (!parsed.base) missingRequired.push("--base <commit>");
	if (!parsed.head) missingRequired.push("--head <commit>");
	if (!parsed.policy) missingRequired.push("--policy <file>");
	if (!parsed.output) missingRequired.push("--output <dir>");

	if (missingRequired.length > 0) {
		console.error(chalk.red(`Error: Missing required options: ${missingRequired.join(", ")}`));
		process.exitCode = 3;
		return true;
	}

	try {
		const options: VerifySecurityDiffOptions = {
			repoPath: parsed.repo!,
			baseRef: parsed.base!,
			headRef: parsed.head!,
			policyPath: parsed.policy!,
			outputDir: parsed.output!,
			tracePath: parsed.trace,
			gitleaksPath: parsed.gitleaksPath,
			semgrepPath: parsed.semgrepPath,
		};

		const result = await verifySecurityDiff(options);

		if (parsed.json) {
			console.log(JSON.stringify(result.report, null, 2));
		} else {
			const color =
				result.report.verdict === "pass"
					? chalk.green
					: result.report.verdict === "fail"
						? chalk.red
						: chalk.yellow;
			console.log(color(`Security verification verdict: ${result.report.verdict.toUpperCase()}`));
			console.log(`Report written to: ${result.outputDir}/report.json`);
			console.log(`Markdown summary: ${result.outputDir}/report.md`);
			if (result.report.findings.length > 0) {
				console.log(chalk.red(`\nFindings (${result.report.findings.length}):`));
				for (const f of result.report.findings) {
					console.log(`- [${f.severity.toUpperCase()}] ${f.path}:${f.lineStart ?? "?"} - ${f.message}`);
				}
			}
			if (result.report.verdict !== "pass") {
				console.log("\nReasons:");
				for (const r of result.report.reasons) {
					console.log(`- ${r}`);
				}
			}
		}

		process.exitCode = result.exitCode;
		return true;
	} catch (err: unknown) {
		if (err instanceof SecurityVerificationInputError) {
			console.error(chalk.red(`Error: ${err.message}`));
			process.exitCode = 3;
			return true;
		}
		const msg = err instanceof Error ? err.message : String(err);
		console.error(chalk.red(`Unexpected verification error: ${msg}`));
		process.exitCode = 3;
		return true;
	}
}
