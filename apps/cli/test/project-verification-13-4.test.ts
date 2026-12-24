import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@engineering-runtime/runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SupervisedVerificationExecutor } from "../src/core/project-verification.ts";

describe("Plan 13.4 — Verifier Supervision and Host Execution Isolation", () => {
	let tempDir: string;
	let artifactStore: ArtifactStore;
	let executor: SupervisedVerificationExecutor;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "plan-13-4-"));
		artifactStore = new ArtifactStore(join(tempDir, "artifacts"));
		executor = new SupervisedVerificationExecutor(artifactStore);
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("proves environment allowlisting and non-inheritance of synthetic sentinel credentials", async () => {
		// Set a synthetic secret on process.env of host
		const sentinelSecret = "sentinel-vault-key-SUPERSECRET999";
		process.env.SENTINEL_HOST_CREDENTIAL = sentinelSecret;
		process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-key-12345";

		try {
			const run = await executor.executeCheck({
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "task-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "tree-digest",
				verifierDigest: "verifier-digest",
				command: process.execPath,
				args: [
					"-e",
					`
					const s1 = process.env.SENTINEL_HOST_CREDENTIAL ?? "NOT_FOUND";
					const s2 = process.env.AWS_SECRET_ACCESS_KEY ?? "NOT_FOUND";
					const explicit = process.env.EXPLICIT_TEST_VAR ?? "NOT_FOUND";
					const verifierFlag = process.env.ENGINEERING_RUNTIME_VERIFICATION ?? "NOT_FOUND";
					console.log(JSON.stringify({ s1, s2, explicit, verifierFlag }));
					`,
				],
				workingDirectory: tempDir,
				environmentDescriptor: {
					EXPLICIT_TEST_VAR: "explicit-value-ok",
				},
				timeoutMs: 5000,
				authority: "policy:local",
			});

			expect(run.status).toBe("passed");
			expect(run.exitCode).toBe(0);
			expect(run.stdoutArtifactHash).toBeDefined();

			const content = artifactStore.readText(run.stdoutArtifactHash!);
			const parsed = JSON.parse(content);

			// Host credentials must NOT be inherited
			expect(parsed.s1).toBe("NOT_FOUND");
			expect(parsed.s2).toBe("NOT_FOUND");
			// Verification flag and explicitly declared descriptor MUST be present
			expect(parsed.explicit).toBe("explicit-value-ok");
			expect(parsed.verifierFlag).toBe("1");
		} finally {
			delete process.env.SENTINEL_HOST_CREDENTIAL;
			delete process.env.AWS_SECRET_ACCESS_KEY;
		}
	});

	it("terminates process tree including child descendants on timeout", async () => {
		const pidFile = join(tempDir, "grandchild.pid");

		// Spawn a process that spawns a background grandchild writing its PID to a file
		const script = `
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: "ignore",
			});
			fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
			setInterval(() => {}, 1000);
		`;

		const run = await executor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: process.execPath,
			args: ["-e", script],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 300,
			authority: "policy:local",
		});

		expect(run.status).toBe("timeout");

		// Wait briefly to ensure signal propagation
		await new Promise((r) => setTimeout(r, 100));

		if (existsSync(pidFile)) {
			const grandchildPid = parseInt(readFileSync(pidFile, "utf8").trim(), 10);
			// Process kill check: process.kill(pid, 0) throws ESRCH if process is dead
			let isAlive = false;
			try {
				process.kill(grandchildPid, 0);
				isAlive = true;
			} catch {
				isAlive = false;
			}
			expect(isAlive).toBe(false);
		}
	});

	it("distinguishes failure to run (missing executable) from check failure", async () => {
		// A. Missing executable: status is 'inconclusive', exitCode is null
		const runMissing = await executor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: "nonexistent-cmd-binary-12345",
			args: [],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(runMissing.status).toBe("inconclusive");
		expect(runMissing.exitCode).toBeNull();
		expect(runMissing.signal).toBeNull();

		// B. Existing executable that fails with non-zero exit code: status is 'failed'
		const runFailed = await executor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 2,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: process.execPath,
			args: ["-e", "process.exit(17)"],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(runFailed.status).toBe("failed");
		expect(runFailed.exitCode).toBe(17);
	});

	it("handles large multibyte output with byte-accurate truncation without UTF-8 corruption", async () => {
		// Set small limit of 300 bytes
		const boundedExecutor = new SupervisedVerificationExecutor(artifactStore, 300);

		// Japanese string (3 bytes per character in UTF-8)
		const multibytePattern = "こんにちは世界！🚀テスト出力";

		const run = await boundedExecutor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: process.execPath,
			args: ["-e", `for (let i = 0; i < 50; i++) console.log(${JSON.stringify(multibytePattern)});`],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("passed");
		expect(run.stdoutArtifactHash).toBeDefined();

		const content = artifactStore.readText(run.stdoutArtifactHash!);

		// Must contain truncation marker
		expect(content).toContain("[... stdout truncated by verification supervisor ...]");

		// Must not contain unicode replacement character (which indicates corrupt multibyte split)
		expect(content).not.toContain("\uFFFD");
	});

	it("supports external cancellation via AbortSignal", async () => {
		const controller = new AbortController();

		// Trigger cancellation after 100ms
		setTimeout(() => controller.abort(), 100);

		const run = await executor.executeCheck(
			{
				projectId: "proj-1",
				milestoneId: "m-1",
				taskId: "task-1",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-1",
				criterionVersion: 1,
				candidateTreeDigest: "tree-digest",
				verifierDigest: "verifier-digest",
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000);"],
				workingDirectory: tempDir,
				environmentDescriptor: {},
				timeoutMs: 10000,
				authority: "policy:local",
			},
			controller.signal,
		);

		expect(run.status).toBe("cancelled");
	});

	it("keeps raw sensitive output out of general artifacts via redaction", async () => {
		const rawApiKey = "sk-ant-api03-abcdef1234567890abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJK";
		const rawBearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-IDcSemACt8x4iTMCda8Yhe3iZaWbvV5XKSTbuAn0M";

		const run = await executor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: process.execPath,
			args: [
				"-e",
				`
				console.log("Normal log line");
				console.log("Authorization: ${rawBearer}");
				console.log("ANTHROPIC_API_KEY=${rawApiKey}");
				`,
			],
			workingDirectory: tempDir,
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("passed");
		expect(run.stdoutArtifactHash).toBeDefined();

		const content = artifactStore.readText(run.stdoutArtifactHash!);

		// Ordinary output preserved
		expect(content).toContain("Normal log line");

		// Raw secrets must be redacted
		expect(content).not.toContain(rawApiKey);
		expect(content).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
		expect(content).toContain("[REDACTED]");
	});

	it("enforces working directory confinement within candidate root", async () => {
		const candidateRoot = join(tempDir, "workspace");
		mkdirSync(candidateRoot, { recursive: true });

		const escapingCwd = join(tempDir, "outside");
		mkdirSync(escapingCwd, { recursive: true });

		const run = await executor.executeCheck({
			projectId: "proj-1",
			milestoneId: "m-1",
			taskId: "task-1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-1",
			criterionVersion: 1,
			candidateRoot,
			candidateTreeDigest: "tree-digest",
			verifierDigest: "verifier-digest",
			command: process.execPath,
			args: ["-e", "console.log('escape')"],
			workingDirectory: escapingCwd, // Escaping candidate root!
			environmentDescriptor: {},
			timeoutMs: 5000,
			authority: "policy:local",
		});

		expect(run.status).toBe("inconclusive");
	});
});
