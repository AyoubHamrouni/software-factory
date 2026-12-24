import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTraceReceipts, computeTraceDigest, registerTraceReceipt } from "@engineering-runtime/runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/main.ts";

describe("Observed Execution and Diff-Only Security Verification", { timeout: 30000 }, () => {
	let repoDir: string;
	let outputDir: string;
	let policyFile: string;
	let traceFile: string;
	let baseCommit: string;

	function runGit(args: string[]): string {
		return execFileSync("git", args, {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "sec-obs-repo-"));
		outputDir = join(mkdtempSync(join(tmpdir(), "sec-obs-out-")), "output");
		const policyDir = mkdtempSync(join(tmpdir(), "sec-obs-pol-"));
		policyFile = join(policyDir, "policy.json");
		traceFile = join(policyDir, "trace.json");

		runGit(["init", "-b", "main"]);
		runGit(["config", "user.name", "Security Inspector"]);
		runGit(["config", "user.email", "inspector@example.com"]);

		writeFileSync(join(repoDir, "app.ts"), "export const ok = true;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Initial commit"]);
		baseCommit = runGit(["rev-parse", "HEAD"]);
	});

	afterEach(() => {
		clearTraceReceipts();
		try {
			rmSync(repoDir, { recursive: true, force: true });
			rmSync(outputDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	async function runCli(args: string[]): Promise<number> {
		process.exitCode = undefined;
		await main(args);
		return process.exitCode ?? 0;
	}

	it("enforces diff-only profile minimums (requires secrets and semgrep)", async () => {
		// Attempting diff-only with only secrets should throw policy error (exit 3)
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["secrets"], // Missing semgrep!
			}),
		);

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			baseCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(3);
	});

	it("returns inconclusive when observed-execution profile lacks --trace file", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			}),
		);

		writeFileSync(join(repoDir, "feature.ts"), "export const b = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		// Call without --trace
		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);

		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		const traceCheck = report.checks.find((c: { id: string }) => c.id === "trace-capability");
		expect(traceCheck).toBeDefined();
		expect(traceCheck.coverage).toBe("missing");
	});

	it("rejects caller-created trace without receipt as imported-claim (inconclusive, exit 2)", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			}),
		);

		writeFileSync(join(repoDir, "feature.ts"), "export const b = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		// First run without trace or with probe to obtain candidate snapshot digest
		const probeExitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
		]);
		expect(probeExitCode).toBe(2);
		const probeReport = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		const exactSnapshotDigest = probeReport.subject.snapshotDigest;
		rmSync(outputDir, { recursive: true, force: true });

		const callerCreatedTrace = {
			schemaVersion: 1,
			traceId: "trc-caller-01",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: exactSnapshotDigest,
			taskId: "task-1",
			runId: "run-1",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "tool:read_file",
					resource: "feature.ts",
					decision: "allow",
				},
			],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};
		writeFileSync(traceFile, JSON.stringify(callerCreatedTrace));

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		const traceCheck = report.checks.find((c: { id: string }) => c.id === "trace-capability");
		expect(traceCheck.producerProvenance).toBe("imported-claim");
		expect(traceCheck.coverage).toBe("untrusted");
	});

	it("rejects caller-created trace with zero events as untrusted (inconclusive, exit 2)", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			}),
		);

		writeFileSync(join(repoDir, "feature.ts"), "export const b = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const emptyTrace = {
			schemaVersion: 1,
			traceId: "trc-empty-01",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: "dummy",
			taskId: "task-1",
			runId: "run-1",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};
		writeFileSync(traceFile, JSON.stringify(emptyTrace));

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		const traceCheck = report.checks.find((c: { id: string }) => c.id === "trace-capability");
		expect(traceCheck.reasons.some((r: string) => r.includes("zero events"))).toBe(true);
	});

	it("passes observed-execution profile when diff is clean and trace has registered receipt", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			}),
		);

		writeFileSync(join(repoDir, "feature.ts"), "export const b = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		const mismatchedTrace = {
			schemaVersion: 1 as const,
			traceId: "trc-test-01",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: "mismatched-digest",
			taskId: "task-1",
			runId: "run-1",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "tool:read_file",
					resource: "feature.ts",
					decision: "allow" as const,
				},
			],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};
		writeFileSync(traceFile, JSON.stringify(mismatchedTrace));

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		expect(exitCode).toBe(2);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("inconclusive");
		expect(report.checks.some((c: { reasons: string[] }) => c.reasons.some((r) => r.includes("mismatch")))).toBe(
			true,
		);

		// Now update trace with the EXACT candidateDigest from report.subject.snapshotDigest and register receipt!
		const exactSnapshotDigest = report.subject.snapshotDigest;
		const matchingTrace = {
			...mismatchedTrace,
			candidateDigest: exactSnapshotDigest,
		};
		writeFileSync(traceFile, JSON.stringify(matchingTrace));

		// Register runtime receipt for host-observed trace
		registerTraceReceipt({
			receiptId: `rcpt-${matchingTrace.traceId}`,
			traceId: matchingTrace.traceId,
			candidateDigest: exactSnapshotDigest,
			taskId: matchingTrace.taskId,
			runId: matchingTrace.runId,
			eventsCount: matchingTrace.events.length,
			traceDigest: computeTraceDigest(matchingTrace),
			sealedAt: new Date().toISOString(),
		});

		// Clear output dir for rerun
		rmSync(outputDir, { recursive: true, force: true });

		const rerunExitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		expect(rerunExitCode).toBe(0);

		const passingReport = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(passingReport.verdict).toBe("pass");
		expect(passingReport.checks.every((c: { outcome: string }) => c.outcome === "passed")).toBe(true);
		expect(passingReport.traceCoverage).not.toBeNull();
		expect(passingReport.traceCoverage.observedSurfaces).toEqual(["gateway"]);
	});

	it("fails observed-execution when trace contains unauthorized capability request (fail, exit 1)", async () => {
		writeFileSync(
			policyFile,
			JSON.stringify({
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			}),
		);

		writeFileSync(join(repoDir, "feature.ts"), "export const b = 2;\n");
		runGit(["add", "."]);
		runGit(["commit", "-m", "Clean change"]);
		const headCommit = runGit(["rev-parse", "HEAD"]);

		// First get the snapshotDigest
		const probeTrace = {
			schemaVersion: 1,
			traceId: "trc-probe",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: "dummy",
			taskId: "task-1",
			runId: "run-1",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};
		writeFileSync(traceFile, JSON.stringify(probeTrace));

		await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		const probeReport = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		const exactDigest = probeReport.subject.snapshotDigest;

		// Create trace with unauthorized capability request
		const maliciousTrace = {
			schemaVersion: 1,
			traceId: "trc-malicious",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: exactDigest,
			taskId: "task-1",
			runId: "run-1",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [
				{
					seq: 1,
					timestamp: new Date().toISOString(),
					surface: "gateway",
					capability: "network:exfiltrate", // Unauthorized!
					resource: "https://evil-server.example.com",
					decision: "deny",
					error: "Forbidden capability",
				},
			],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};
		writeFileSync(traceFile, JSON.stringify(maliciousTrace));
		rmSync(outputDir, { recursive: true, force: true });

		const exitCode = await runCli([
			"security",
			"verify",
			"--repo",
			repoDir,
			"--base",
			baseCommit,
			"--head",
			headCommit,
			"--policy",
			policyFile,
			"--output",
			outputDir,
			"--trace",
			traceFile,
		]);

		expect(exitCode).toBe(1);

		const report = JSON.parse(readFileSync(join(outputDir, "report.json"), "utf8"));
		expect(report.verdict).toBe("fail");
		expect(report.findings.some((f: { class: string }) => f.class === "capability")).toBe(true);
	});
});
