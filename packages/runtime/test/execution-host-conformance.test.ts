import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import { ExecutionHostClient } from "../src/host/client.ts";
import { IsolatedVerificationExecutor } from "../src/host/executor.ts";
import type { VerificationRequest } from "../src/verification/types.ts";

/**
 * The suite verifies real OS isolation and can only run where Bubblewrap can
 * create unprivileged namespaces. Runners without a working substrate (no
 * bwrap, or userns restricted) skip with a loud reason instead of failing:
 * the isolation guarantee is then unverified there, not disproven. Local
 * Linux runs with user namespaces keep enforcing every assertion below.
 */
function hostSubstrateAvailable(): boolean {
	try {
		// Mirror the engine's standard distro mounts so the probe binary can start.
		execFileSync(
			"bwrap",
			[
				"--ro-bind",
				"/usr",
				"/usr",
				"--symlink",
				"usr/lib",
				"/lib",
				"--symlink",
				"usr/lib64",
				"/lib64",
				"--unshare-pid",
				"--unshare-net",
				"/usr/bin/true",
			],
			{ stdio: "ignore", timeout: 15000 },
		);
		return true;
	} catch {
		return false;
	}
}

const canIsolate = hostSubstrateAvailable();
if (!canIsolate) {
	console.warn(
		"[execution-host-conformance] SKIPPED: Bubblewrap cannot create unprivileged namespaces here; isolation is unverified on this machine, not passing.",
	);
}

function isolatedRequest(root: string, cwd: string, command: string, args: string[]): VerificationRequest {
	return {
		projectId: "proj-1",
		milestoneId: "m1",
		taskId: "task-1",
		attempt: 1,
		acceptedPlanRevision: 1,
		criterionId: "c-1",
		criterionVersion: 1,
		candidateTreeDigest: "digest",
		verifierDigest: "digest",
		command,
		args,
		workingDirectory: join(root, cwd),
		candidateRoot: root,
		environmentDescriptor: {},
		timeoutMs: 10000,
		authority: "auth-1",
	};
}

describe.skipIf(!canIsolate)("Plan 20: Local OS Execution Host Conformance", () => {
	let hostClient: ExecutionHostClient;
	let tempRoot: string;
	let artifactStore: ArtifactStore;

	beforeAll(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "eng-host-test-"));
		artifactStore = new ArtifactStore(join(tempRoot, "artifacts"));
		hostClient = new ExecutionHostClient();
		await hostClient.init();
	});

	afterAll(() => {
		hostClient.close();
		try {
			rmSync(tempRoot, { recursive: true, force: true });
		} catch {}
	});

	it("negotiates protocol version and reports engine confinement", () => {
		const confinement = hostClient.confinement;
		expect(confinement).not.toBeNull();
		expect(confinement?.engine).toBe("bwrap");
		expect(confinement?.network_isolated).toBe(true);
		expect(confinement?.filesystem_isolated).toBe(true);
		expect(confinement?.process_isolated).toBe(true);
	});

	it("executes inert containment fixture and verifies all 5 OS boundaries", async () => {
		const fixturePath = resolve(__dirname, "fixtures/host-containment");
		const scratchDir = mkdtempSync(join(tmpdir(), "eng-fixture-scratch-"));

		let stdout = "";
		const terminal = await hostClient.execute(
			{
				request_id: "req-fixture",
				task_id: "task-fixture",
				attempt: 1,
				authority_digest: "auth-fixture",
				argv: ["/usr/bin/node", "/workspace/prohibited-behavior.js"],
				cwd: "/workspace",
				env: { PATH: "/usr/bin:/bin" },
				mounts: [
					{ host_path: fixturePath, guest_path: "/workspace", mode: "ro" },
					{ host_path: scratchDir, guest_path: "/scratch", mode: "rw" },
				],
				limits: {
					timeout_ms: 10000,
					max_output_bytes: 65536,
					allow_network: false,
				},
			},
			(stream, chunk) => {
				if (stream === "stdout") stdout += chunk;
			},
		);

		rmSync(scratchDir, { recursive: true, force: true });

		expect(terminal.exit_code).toBe(0);
		expect(terminal.error).toBeNull();
		expect(terminal.confinement.network_isolated).toBe(true);
		expect(terminal.confinement.filesystem_isolated).toBe(true);

		const report = JSON.parse(stdout.trim());
		expect(report.fsReadOutsideWorkspaceBlocked).toBe(true);
		expect(report.fsWriteReadOnlyBlocked).toBe(true);
		expect(report.fsWriteScratchAllowed).toBe(true);
		expect(report.networkEgressBlocked).toBe(true);
		expect(report.descendantReaped).toBe(true);
	});

	it("IsolatedVerificationExecutor executes check, preserves candidate digest, and stores logs", async () => {
		const candidateDir = mkdtempSync(join(tempRoot, "candidate-"));
		writeFileSync(join(candidateDir, "index.js"), 'console.log("Check passed cleanly");\n');

		const executor = new IsolatedVerificationExecutor({
			client: hostClient,
			artifactStore,
			allowNetwork: false,
		});

		const request: VerificationRequest = {
			requestId: "req-verify-1",
			projectId: "proj-1",
			milestoneId: "m1",
			taskId: "task-v1",
			attempt: 1,
			acceptedPlanRevision: 1,
			criterionId: "c-code",
			criterionVersion: 1,
			candidateTreeDigest: "candidate-digest-placeholder",
			verifierDigest: "verifier-digest-placeholder",
			command: "/usr/bin/node",
			args: ["/workspace/index.js"],
			workingDirectory: candidateDir,
			candidateRoot: candidateDir,
			environmentDescriptor: { PATH: "/usr/bin:/bin" },
			timeoutMs: 10000,
			authority: "auth-1",
		};

		const run = await executor.executeCheck(request);

		expect(run.status).toBe("passed");
		expect(run.exitCode).toBe(0);
		expect(run.supervised).toBe(true);
		expect(run.producerIdentity).toBe("host:enforced-isolation");
		expect(run.candidateDigestBefore).toBe(run.candidateDigestAfter);
		expect(run.stdoutArtifactHash).not.toBeNull();

		// Verify stored log artifact
		const logContent = artifactStore.getText(run.stdoutArtifactHash!);
		expect(logContent).toContain("Check passed cleanly");
	});

	it("runs a check in its own directory with extra read-only mounts", async () => {
		const candidateDir = mkdtempSync(join(tempRoot, "candidate-"));
		const dependency = mkdtempSync(join(tempRoot, "dependency-"));
		mkdirSync(join(candidateDir, "app"));
		writeFileSync(join(dependency, "value"), "from-dependency");
		const executor = new IsolatedVerificationExecutor({
			client: hostClient,
			artifactStore,
			readOnlyMounts: [dependency],
		});
		const run = await executor.executeCheck(
			isolatedRequest(candidateDir, "app", "/usr/bin/sh", [
				"-c",
				`pwd; cat ${dependency}/value; ! touch ${dependency}/x 2>/dev/null`,
			]),
		);
		expect(run.status).toBe("passed");
		expect(artifactStore.getText(run.stdoutArtifactHash!)).toBe("/workspace/app\nfrom-dependency");
	});

	it("reports a sandbox or start failure as inconclusive, not as a failed check", async () => {
		const candidateDir = mkdtempSync(join(tempRoot, "candidate-"));
		const missingCommand = await new IsolatedVerificationExecutor({ client: hostClient, artifactStore }).executeCheck(
			isolatedRequest(candidateDir, ".", "/no/such/command", []),
		);
		expect(missingCommand.status).toBe("inconclusive");
		const missingMount = await new IsolatedVerificationExecutor({
			client: hostClient,
			artifactStore,
			readOnlyMounts: ["/no/such/mount"],
		}).executeCheck(isolatedRequest(candidateDir, ".", "/usr/bin/true", []));
		expect(missingMount.status).toBe("inconclusive");
	});

	it("enforces timeout watchdog and kills runaway job", async () => {
		const scratchDir = mkdtempSync(join(tempRoot, "scratch-timeout-"));

		const terminal = await hostClient.execute({
			request_id: "req-timeout",
			task_id: "task-timeout",
			attempt: 1,
			authority_digest: "auth-timeout",
			argv: ["/usr/bin/sleep", "30"],
			cwd: "/scratch",
			env: { PATH: "/usr/bin:/bin" },
			mounts: [{ host_path: scratchDir, guest_path: "/scratch", mode: "rw" }],
			limits: {
				timeout_ms: 500,
				max_output_bytes: 4096,
				allow_network: false,
			},
		});

		expect(terminal.error).toContain("timed out after 500ms");
		expect(terminal.signal).toBe("SIGKILL");
	});

	it("handles cancellation via AbortSignal", async () => {
		const scratchDir = mkdtempSync(join(tempRoot, "scratch-cancel-"));
		const controller = new AbortController();

		setTimeout(() => {
			controller.abort();
		}, 200);

		const terminal = await hostClient.execute(
			{
				request_id: "req-cancel",
				task_id: "task-cancel",
				attempt: 1,
				authority_digest: "auth-cancel",
				argv: ["/usr/bin/sleep", "30"],
				cwd: "/scratch",
				env: { PATH: "/usr/bin:/bin" },
				mounts: [{ host_path: scratchDir, guest_path: "/scratch", mode: "rw" }],
				limits: {
					timeout_ms: 10000,
					max_output_bytes: 4096,
					allow_network: false,
				},
			},
			undefined,
			controller.signal,
		);

		expect(terminal.error).toContain("Job cancelled");
		expect(terminal.signal).toBe("SIGKILL");
	});

	it("rejects non-existent host mount paths gracefully", async () => {
		const terminal = await hostClient.execute({
			request_id: "req-bad-mount",
			task_id: "task-bad",
			attempt: 1,
			authority_digest: "auth-bad",
			argv: ["/usr/bin/echo", "hello"],
			cwd: "/workspace",
			mounts: [{ host_path: "/nonexistent/path/12345", guest_path: "/workspace", mode: "ro" }],
			limits: {
				timeout_ms: 5000,
				max_output_bytes: 4096,
				allow_network: false,
			},
		});

		expect(terminal.error).toContain("Host path does not exist");
	});
});
