import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteWorkerController, RemoteWorkerDaemon, sha256 } from "../src/remote/index.ts";
import type { WorkerClient, WorkerHandoffPackage, WorkerResultPackage } from "../src/worker/protocol.ts";

describe("Remote Worker End-to-End Suite (Plan 23, Slices 23.5 & 23.6)", () => {
	let cleanupDirs: string[] = [];
	let controllersToClose: RemoteWorkerController[] = [];
	let daemonsToStop: RemoteWorkerDaemon[] = [];

	afterEach(async () => {
		for (const daemon of daemonsToStop) {
			await daemon.stop().catch(() => {});
		}
		daemonsToStop = [];

		for (const controller of controllersToClose) {
			await controller.close().catch(() => {});
		}
		controllersToClose = [];

		for (const dir of cleanupDirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		cleanupDirs = [];
	});

	it("1. Clean enrollment, task execution, chunked artifact transfer, and settlement", async () => {
		const controller = new RemoteWorkerController();
		controllersToClose.push(controller);
		await controller.start();

		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-e2e-1-"));
		cleanupDirs.push(tempDir);

		// Issue enrollment token
		const { token, secret } = controller.issueEnrollmentToken({
			maxCapabilities: ["filesystem.read", "filesystem.write", "process.execute"],
			labels: { pool: "linux-x64", tier: "customer-premise" },
		});

		const testArtifactContent =
			"Candidate verified binary content. Transferred in chunks and re-verified on the controller.";
		const expectedArtifactDigest = sha256(Buffer.from(testArtifactContent, "utf-8"));

		const runner: WorkerClient = {
			async execute(handoff: WorkerHandoffPackage): Promise<WorkerResultPackage> {
				return {
					subtaskId: handoff.taskId,
					status: "completed",
					artifacts: [
						{
							id: "candidate-build.out",
							content: testArtifactContent,
							mediaType: "text/plain",
						},
					],
					verifications: [
						{
							evidenceId: "evidence-build-passes",
							passed: true,
						},
					],
					output: { exitCode: 0, status: "SUCCESS" },
				};
			},
		};

		const daemon = new RemoteWorkerDaemon({
			controllerUrl: controller.url,
			workerId: "worker-node-alpha",
			secretKey: secret,
			workspaceRoot: tempDir,
			runner,
			pollIntervalMs: 25,
			heartbeatIntervalMs: 50,
			chunkSize: 16, // small chunk size to test multi-chunk transfer
		});
		daemonsToStop.push(daemon);

		// Enroll worker
		const enrolled = await daemon.enroll(token.tokenId, {
			secret,
			requestedCapabilities: ["filesystem.read", "filesystem.write"],
		});
		expect(enrolled.workerId).toBe("worker-node-alpha");
		expect(enrolled.status).toBe("active");
		expect(enrolled.maxCapabilities).toEqual(["filesystem.read", "filesystem.write"]);

		// Dispatch remote job
		const job = controller.dispatchJob(
			"task-verify-01",
			1,
			{
				objective: "Compile and package candidate",
				authority: { capabilities: ["filesystem.read", "filesystem.write"] },
				expectedEvidence: ["evidence-build-passes"],
			},
			{
				requiredCapabilities: ["filesystem.read"],
			},
		);

		expect(job.state).toBe("queued");
		expect(job.fencingToken).toBe(0);

		// Start worker daemon poll loop
		daemon.start();

		// Wait for job to settle
		const startTime = Date.now();
		while (Date.now() - startTime < 5000) {
			const currentJob = controller.getJob(job.jobId);
			if (currentJob?.state === "settled") break;
			await new Promise((r) => setTimeout(r, 50));
		}

		// Verify job reached settled state
		const settledJob = controller.getJob(job.jobId);
		expect(settledJob?.state).toBe("settled");
		expect(settledJob?.fencingToken).toBeGreaterThanOrEqual(1);

		// Verify result and artifact store
		const result = controller.getLeaseManager().getResult(job.jobId);
		expect(result).toBeDefined();
		expect(result?.status).toBe("completed");
		expect(result?.workerId).toBe("worker-node-alpha");
		expect(result?.artifacts).toContain(expectedArtifactDigest);

		// Verify artifact store committed content
		const artifactStore = controller.getArtifactStore();
		expect(artifactStore.hasArtifact(expectedArtifactDigest)).toBe(true);
		const retrievedContent = artifactStore.getArtifactContent(expectedArtifactDigest);
		expect(retrievedContent?.toString("utf-8")).toBe(testArtifactContent);
	});

	it("2. Monotonic fencing token and rejection of stale settlement", async () => {
		const controller = new RemoteWorkerController();
		controllersToClose.push(controller);
		await controller.start();

		const t0 = 10_000_000;
		// Dispatch job
		const job = controller.dispatchJob(
			"task-fencing-race",
			1,
			{
				objective: "Test stale settlement rejection",
				authority: { capabilities: ["filesystem.read"] },
			},
			{ jobId: "job-fence-test" },
			t0,
		);
		expect(job.jobId).toBe("job-fence-test");

		// Worker 1 acquires initial lease (fencing token 1)
		const lease1 = controller.getLeaseManager().acquireLease("job-fence-test", "worker-1", { ttlMs: 1000 }, t0);
		expect(lease1.fencingToken).toBe(1);
		expect(controller.getJob("job-fence-test")?.fencingToken).toBe(1);

		// Simulate lease expiry and reconciliation
		controller.reconcileExpiredLeases(t0 + 2000);
		expect(controller.getJob("job-fence-test")?.state).toBe("needs-reconciliation");

		// Worker 2 acquires new lease (fencing token increments to 2)
		const lease2 = controller
			.getLeaseManager()
			.acquireLease("job-fence-test", "worker-2", { ttlMs: 10_000 }, t0 + 2100);
		expect(lease2.fencingToken).toBe(2);
		expect(controller.getJob("job-fence-test")?.fencingToken).toBe(2);

		// Worker 1 (stale) attempts settlement with fencing token 1 over HTTP
		const staleRes = await fetch(`${controller.url}/api/v1/job/job-fence-test/settle`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-worker-id": "worker-1" },
			body: JSON.stringify({
				jobId: "job-fence-test",
				workerId: "worker-1",
				fencingToken: 1, // Stale!
				status: "completed",
				candidateDigest: "cand-digest-stale",
				artifacts: [],
				executionUsage: {
					inputTokens: null,
					outputTokens: null,
					cost: null,
					durationMs: 50,
				},
			}),
		});

		expect(staleRes.status).toBe(409);
		const body = (await staleRes.json()) as { error: string; message: string };
		expect(body.error).toBe("StaleFencingToken");

		// Verify job was NOT settled by Worker 1 and remains active under Worker 2
		expect(controller.getJob("job-fence-test")?.state).toBe("leased");
		expect(controller.getJob("job-fence-test")?.workerId).toBe("worker-2");
	});

	it("3. Cancellation propagation from controller aborts running execution", async () => {
		const controller = new RemoteWorkerController();
		controllersToClose.push(controller);
		await controller.start();

		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-e2e-3-"));
		cleanupDirs.push(tempDir);

		const { token, secret } = controller.issueEnrollmentToken({
			maxCapabilities: ["filesystem.read"],
		});

		let aborted = false;
		let abortReason: string | undefined;

		const hangingRunner: WorkerClient = {
			async execute(_handoff: WorkerHandoffPackage, options?: { signal?: AbortSignal }) {
				return new Promise<WorkerResultPackage>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => {
						aborted = true;
						abortReason =
							options.signal?.reason instanceof Error
								? options.signal.reason.message
								: String(options.signal?.reason);
						reject(new Error("Aborted by cancellation"));
					});
				});
			},
		};

		const daemon = new RemoteWorkerDaemon({
			controllerUrl: controller.url,
			workerId: "worker-cancellable",
			secretKey: secret,
			workspaceRoot: tempDir,
			runner: hangingRunner,
			pollIntervalMs: 25,
			heartbeatIntervalMs: 50,
		});
		daemonsToStop.push(daemon);

		await daemon.enroll(token.tokenId, { secret });

		const job = controller.dispatchJob("task-cancel-01", 1, {
			objective: "Long running execution to be cancelled",
			authority: { capabilities: ["filesystem.read"] },
		});

		// Start daemon
		daemon.start();

		// Wait until job is leased
		const waitStart = Date.now();
		while (Date.now() - waitStart < 2000) {
			const j = controller.getJob(job.jobId);
			if (j?.state === "leased" || j?.state === "running") break;
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(controller.getJob(job.jobId)?.workerId).toBe("worker-cancellable");

		// Controller cancels job
		controller.cancelJob(job.jobId, "Aborted by admin");
		expect(controller.getJob(job.jobId)?.state).toBe("cancelled");

		// Worker daemon heartbeat runs every 50ms and receives cancellation response
		const cancelStart = Date.now();
		while (Date.now() - cancelStart < 3000) {
			if (aborted) break;
			await new Promise((r) => setTimeout(r, 50));
		}

		expect(aborted).toBe(true);
		expect(abortReason).toContain("Job cancelled by controller");

		// Fenced lease prevents any settlement
		const settleRes = await fetch(`${controller.url}/api/v1/job/${job.jobId}/settle`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-worker-id": "worker-cancellable" },
			body: JSON.stringify({
				jobId: job.jobId,
				workerId: "worker-cancellable",
				fencingToken: 1,
				status: "completed",
				candidateDigest: "cand-late",
				artifacts: [],
				executionUsage: { inputTokens: null, outputTokens: null, cost: null, durationMs: 10 },
			}),
		});
		expect(settleRes.status).toBe(409);
	});

	it("4. Operational management: list workers, drain worker, revoke worker, and reject poll", async () => {
		const controller = new RemoteWorkerController();
		controllersToClose.push(controller);
		await controller.start();

		const { token, secret } = controller.issueEnrollmentToken({
			maxCapabilities: ["filesystem.read"],
			labels: { environment: "ops-test" },
		});

		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-e2e-4-"));
		cleanupDirs.push(tempDir);

		const runner: WorkerClient = {
			async execute(handoff) {
				return {
					subtaskId: handoff.taskId,
					status: "completed",
					artifacts: [],
					verifications: [],
				};
			},
		};

		const daemon = new RemoteWorkerDaemon({
			controllerUrl: controller.url,
			workerId: "worker-ops-node",
			secretKey: secret,
			workspaceRoot: tempDir,
			runner,
		});
		daemonsToStop.push(daemon);

		// 1. Enroll
		await daemon.enroll(token.tokenId, { secret });

		// 2. List workers
		const workerList = controller.listWorkers();
		expect(workerList.length).toBe(1);
		expect(workerList[0].workerId).toBe("worker-ops-node");
		expect(workerList[0].status).toBe("active");
		expect(workerList[0].labels.environment).toBe("ops-test");

		// 3. Drain worker
		controller.drainWorker("worker-ops-node");
		expect(controller.listWorkers()[0].status).toBe("draining");

		// Draining worker polling should receive null (no new jobs)
		controller.dispatchJob("task-drained", 1, {
			objective: "Should not be picked up by draining worker",
			authority: { capabilities: ["filesystem.read"] },
		});
		const pollWhileDraining = await daemon.pollAndExecute();
		expect(pollWhileDraining).toBe(false);

		// 4. Revoke worker
		controller.revokeWorker("worker-ops-node");
		expect(controller.listWorkers()[0].status).toBe("revoked");

		// 5. Polling from revoked worker should fail with 403 Forbidden
		await expect(daemon.pollAndExecute()).rejects.toThrow(/Poll rejected \(forbidden\)/);
	});
});
