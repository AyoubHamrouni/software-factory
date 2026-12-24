import { describe, expect, it } from "vitest";
import {
	ArtifactIntegrityError,
	ArtifactQuotaExceededError,
	chunkBuffer,
	DuplicateWorkerError,
	EnrollmentError,
	EnvelopeVerificationError,
	JobStateError,
	LeaseExpiredError,
	NonceReplayCache,
	RemoteArtifactStore,
	RemoteEnvelopeManager,
	RemoteLeaseManager,
	StaleFencingTokenError,
	sha256,
	WorkerEnrollmentManager,
} from "../src/remote/index.ts";

describe("Remote Worker Foundation (Plan 23)", () => {
	describe("Slice 23.1: Worker Identity and Enrollment", () => {
		it("issues an enrollment token and successfully enrolls an active worker", () => {
			const manager = new WorkerEnrollmentManager();
			const now = Date.now();

			const { token, secret } = manager.createEnrollmentToken(
				{
					maxCapabilities: ["filesystem.read", "process.execute"],
					labels: { pool: "linux-x64", tier: "customer-premise" },
					expiresInMs: 3600_000,
					singleUse: true,
				},
				now,
			);

			expect(token.tokenId).toBeDefined();
			expect(token.secretHash).toBe(sha256(secret));
			expect(token.used).toBe(false);

			const worker = manager.enrollWorker(
				{
					workerId: "worker-node-1",
					tokenId: token.tokenId,
					secret,
					publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGworkerkey123",
					supportedHostEngines: ["bwrap", "process"],
					platform: "linux-x86_64",
					requestedCapabilities: ["filesystem.read"],
					labels: { hostname: "cust-worker-01" },
				},
				now + 1000,
			);

			expect(worker.workerId).toBe("worker-node-1");
			expect(worker.status).toBe("active");
			expect(worker.maxCapabilities).toEqual(["filesystem.read"]);
			expect(worker.supportedHostEngines).toEqual(["bwrap", "process"]);
			expect(worker.labels).toEqual({
				hostname: "cust-worker-01",
				pool: "linux-x64",
				tier: "customer-premise",
			});

			const stored = manager.getWorker("worker-node-1", now + 2000);
			expect(stored).toBeDefined();
			expect(stored?.status).toBe("active");
			expect(manager.isWorkerActive("worker-node-1", now + 2000)).toBe(true);

			// Token is now marked used
			expect(manager.getToken(token.tokenId)?.used).toBe(true);
		});

		it("rejects reuse of single-use enrollment token", () => {
			const manager = new WorkerEnrollmentManager();
			const { token, secret } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
				singleUse: true,
			});

			manager.enrollWorker({
				workerId: "worker-1",
				tokenId: token.tokenId,
				secret,
				publicKey: "pubkey-1",
				supportedHostEngines: ["process"],
				platform: "linux-x86_64",
			});

			expect(() => {
				manager.enrollWorker({
					workerId: "worker-2",
					tokenId: token.tokenId,
					secret,
					publicKey: "pubkey-2",
					supportedHostEngines: ["process"],
					platform: "linux-x86_64",
				});
			}).toThrowError(EnrollmentError);
		});

		it("rejects expired enrollment token", () => {
			const manager = new WorkerEnrollmentManager();
			const baseTime = 1_000_000;

			const { token, secret } = manager.createEnrollmentToken(
				{
					maxCapabilities: ["filesystem.read"],
					expiresInMs: 10_000, // expires at baseTime + 10_000
				},
				baseTime,
			);

			expect(() => {
				manager.enrollWorker(
					{
						workerId: "worker-late",
						tokenId: token.tokenId,
						secret,
						publicKey: "pubkey-late",
						supportedHostEngines: ["process"],
						platform: "linux-x86_64",
					},
					baseTime + 20_000,
				);
			}).toThrowError(EnrollmentError);
		});

		it("rejects invalid secret during enrollment", () => {
			const manager = new WorkerEnrollmentManager();
			const { token } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
			});

			expect(() => {
				manager.enrollWorker({
					workerId: "worker-bad-secret",
					tokenId: token.tokenId,
					secret: "wrong-secret-content",
					publicKey: "pubkey-bad",
					supportedHostEngines: ["process"],
					platform: "linux-x86_64",
				});
			}).toThrowError("Invalid enrollment secret");
		});

		it("rejects duplicate active worker ID", () => {
			const manager = new WorkerEnrollmentManager();
			const { token: t1, secret: s1 } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
			});
			const { token: t2, secret: s2 } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
			});

			manager.enrollWorker({
				workerId: "worker-same-id",
				tokenId: t1.tokenId,
				secret: s1,
				publicKey: "pubkey-1",
				supportedHostEngines: ["process"],
				platform: "linux-x86_64",
			});

			expect(() => {
				manager.enrollWorker({
					workerId: "worker-same-id",
					tokenId: t2.tokenId,
					secret: s2,
					publicKey: "pubkey-2",
					supportedHostEngines: ["process"],
					platform: "linux-x86_64",
				});
			}).toThrowError(DuplicateWorkerError);
		});

		it("prevents self-upgrade of capabilities beyond token grant", () => {
			const manager = new WorkerEnrollmentManager();
			const { token, secret } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
			});

			expect(() => {
				manager.enrollWorker({
					workerId: "worker-greedy",
					tokenId: token.tokenId,
					secret,
					publicKey: "pubkey-greedy",
					supportedHostEngines: ["bwrap"],
					platform: "linux-x86_64",
					requestedCapabilities: ["filesystem.read", "filesystem.write"],
				});
			}).toThrowError(/unauthorized capability 'filesystem\.write'/);
		});

		it("handles worker revocation, draining, and key rotation", () => {
			const manager = new WorkerEnrollmentManager();
			const { token, secret } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read", "process.execute"],
			});

			const worker = manager.enrollWorker({
				workerId: "worker-ops",
				tokenId: token.tokenId,
				secret,
				publicKey: "pubkey-initial",
				supportedHostEngines: ["process"],
				platform: "linux-x86_64",
			});
			expect(worker.status).toBe("active");

			// Rotate key
			manager.rotateWorkerKey("worker-ops", "pubkey-rotated");
			expect(manager.getWorker("worker-ops")?.publicKey).toBe("pubkey-rotated");

			// Drain worker
			manager.drainWorker("worker-ops");
			expect(manager.getWorker("worker-ops")?.status).toBe("draining");

			// Revoke worker
			manager.revokeWorker("worker-ops");
			expect(manager.getWorker("worker-ops")?.status).toBe("revoked");
			expect(manager.isWorkerActive("worker-ops")).toBe(false);

			// Revoked worker cannot rotate key or re-enroll
			expect(() => {
				manager.rotateWorkerKey("worker-ops", "pubkey-after-revocation");
			}).toThrowError(/status 'revoked'/);

			const { token: t2, secret: s2 } = manager.createEnrollmentToken({
				maxCapabilities: ["filesystem.read"],
			});
			expect(() => {
				manager.enrollWorker({
					workerId: "worker-ops",
					tokenId: t2.tokenId,
					secret: s2,
					publicKey: "pubkey-new",
					supportedHostEngines: ["process"],
					platform: "linux-x86_64",
				});
			}).toThrowError(/revoked and cannot re-enroll/);
		});

		it("marks active worker as expired once expiresAt timestamp passes", () => {
			const manager = new WorkerEnrollmentManager();
			const base = 2_000_000;
			const { token, secret } = manager.createEnrollmentToken({ maxCapabilities: ["filesystem.read"] }, base);

			manager.enrollWorker(
				{
					workerId: "worker-short-lived",
					tokenId: token.tokenId,
					secret,
					publicKey: "key",
					supportedHostEngines: ["process"],
					platform: "linux-x86_64",
					expiresInMs: 10_000,
				},
				base,
			);

			expect(manager.isWorkerActive("worker-short-lived", base + 5_000)).toBe(true);
			expect(manager.isWorkerActive("worker-short-lived", base + 15_000)).toBe(false);
			expect(manager.getWorker("worker-short-lived", base + 15_000)?.status).toBe("expired");
		});
	});

	describe("Slice 23.2: Versioned Remote Envelope", () => {
		const controllerId = "controller-main";
		const workerId = "worker-remote-1";
		const secret = "super-secret-hmac-key-1234567890abcdef";

		it("creates a signed envelope and verifies successfully", () => {
			const manager = new RemoteEnvelopeManager();
			const payload = {
				taskId: "task-001",
				command: "verify-build",
				context: { ref: "main", commit: "abcdef123456" },
			};

			const now = 5_000_000;
			const envelope = manager.createEnvelope(
				{
					controllerId,
					targetWorkerId: workerId,
					payload,
					secretOrKey: secret,
				},
				now,
			);

			expect(envelope.version).toBe("1.0");
			expect(envelope.controllerId).toBe(controllerId);
			expect(envelope.targetWorkerId).toBe(workerId);
			expect(envelope.payloadDigest).toBeDefined();
			expect(envelope.signature).toBeDefined();

			const verified = manager.verifyEnvelope(
				envelope,
				{
					secretOrKey: secret,
					expectedControllerId: controllerId,
					expectedTargetWorkerId: workerId,
				},
				now + 1000,
			);

			expect(verified).toEqual(payload);
		});

		it("rejects envelope when payload has been tampered with", () => {
			const manager = new RemoteEnvelopeManager();
			const payload = { amount: 100, target: "safe-worker" };

			const envelope = manager.createEnvelope({
				controllerId,
				targetWorkerId: workerId,
				payload,
				secretOrKey: secret,
			});

			// Tamper with payload
			const tamperedEnvelope = {
				...envelope,
				payload: { amount: 999999, target: "safe-worker" },
			};

			expect(() => {
				manager.verifyEnvelope(tamperedEnvelope, { secretOrKey: secret });
			}).toThrowError(EnvelopeVerificationError);
		});

		it("rejects envelope when signature is invalid or forged", () => {
			const manager = new RemoteEnvelopeManager();
			const envelope = manager.createEnvelope({
				controllerId,
				targetWorkerId: workerId,
				payload: { op: "run" },
				secretOrKey: secret,
			});

			// Wrong secret
			expect(() => {
				manager.verifyEnvelope(envelope, { secretOrKey: "wrong-secret-key" });
			}).toThrowError(/Invalid envelope signature/);

			// Tampered signature hex: guarantee mutation regardless of initial character
			const firstChar = envelope.signature[0];
			const forgedFirstChar = firstChar === "a" ? "b" : "a";
			const forgedEnvelope = {
				...envelope,
				signature: `${forgedFirstChar}${envelope.signature.slice(1)}`,
			};
			expect(() => {
				manager.verifyEnvelope(forgedEnvelope, { secretOrKey: secret });
			}).toThrowError(/Invalid envelope signature/);
		});

		it("rejects envelope with wrong controller or target worker", () => {
			const manager = new RemoteEnvelopeManager();
			const envelope = manager.createEnvelope({
				controllerId: "controller-A",
				targetWorkerId: "worker-A",
				payload: { msg: "hello" },
				secretOrKey: secret,
			});

			expect(() => {
				manager.verifyEnvelope(envelope, {
					secretOrKey: secret,
					expectedControllerId: "controller-B",
				});
			}).toThrowError(/controller mismatch/);

			expect(() => {
				manager.verifyEnvelope(envelope, {
					secretOrKey: secret,
					expectedTargetWorkerId: "worker-B",
				});
			}).toThrowError(/target worker mismatch/);
		});

		it("detects and rejects replayed envelopes using NonceReplayCache", () => {
			const nonceCache = new NonceReplayCache({ ttlMs: 60_000 });
			const manager = new RemoteEnvelopeManager(nonceCache);

			const now = 10_000_000;
			const envelope = manager.createEnvelope(
				{
					controllerId,
					targetWorkerId: workerId,
					payload: { once: true },
					secretOrKey: secret,
				},
				now,
			);

			// First verification passes
			const firstPass = manager.verifyEnvelope(envelope, { secretOrKey: secret }, now + 500);
			expect(firstPass).toEqual({ once: true });

			// Second verification with the same nonce fails as replay
			expect(() => {
				manager.verifyEnvelope(envelope, { secretOrKey: secret }, now + 1000);
			}).toThrowError(/Envelope replay detected/);
		});

		it("rejects expired envelopes or envelopes with future timestamp exceeding clock skew", () => {
			const manager = new RemoteEnvelopeManager();
			const base = 20_000_000;

			const oldEnvelope = manager.createEnvelope(
				{
					controllerId,
					targetWorkerId: workerId,
					payload: { old: true },
					secretOrKey: secret,
				},
				base,
			);

			// 2 hours later with maxAgeMs = 1 hour
			expect(() => {
				manager.verifyEnvelope(
					oldEnvelope,
					{
						secretOrKey: secret,
						maxAgeMs: 3600_000,
						allowClockSkewMs: 60_000,
					},
					base + 7200_000,
				);
			}).toThrowError(/outside allowed window/);
		});
	});

	describe("Slice 23.3: Durable Pull, Lease, and Fencing", () => {
		it("manages complete job lease lifecycle with monotonic fencing tokens", () => {
			const manager = new RemoteLeaseManager();
			const now = 1_000_000;

			// Create job
			const job = manager.createJob(
				{
					jobId: "job-101",
					taskId: "task-root",
					attempt: 1,
					controllerId: "ctrl-1",
				},
				now,
			);

			expect(job.state).toBe("queued");
			expect(job.fencingToken).toBe(0);

			// Worker 1 acquires lease
			const lease1 = manager.acquireLease("job-101", "worker-1", { ttlMs: 30_000 }, now + 100);
			expect(lease1.fencingToken).toBe(1);
			expect(lease1.workerId).toBe("worker-1");

			const leasedJob = manager.getJob("job-101");
			expect(leasedJob?.state).toBe("leased");
			expect(leasedJob?.fencingToken).toBe(1);

			// Worker 1 heartbeats to extend lease
			const extended = manager.heartbeat("job-101", "worker-1", 1, 30_000, now + 10_000);
			expect(new Date(extended.expiresAt).getTime()).toBe(now + 40_000);

			// Worker 1 transitions job to running and uploading
			manager.transitionJobState("job-101", "worker-1", 1, "running", now + 12_000);
			expect(manager.getJob("job-101")?.state).toBe("running");

			manager.transitionJobState("job-101", "worker-1", 1, "uploading", now + 15_000);
			expect(manager.getJob("job-101")?.state).toBe("uploading");

			// Worker 1 settles job
			manager.settleJob(
				"job-101",
				"worker-1",
				1,
				{
					jobId: "job-101",
					workerId: "worker-1",
					fencingToken: 1,
					status: "completed",
					candidateDigest: "cand-digest-123",
					artifacts: ["sha256:art1"],
					executionUsage: {
						inputTokens: 100,
						outputTokens: 50,
						cost: 0.002,
						durationMs: 15_000,
					},
				},
				now + 20_000,
			);

			expect(manager.getJob("job-101")?.state).toBe("settled");
			expect(manager.getResult("job-101")?.status).toBe("completed");
		});

		it("rejects heartbeat or operation from stale fencing token", () => {
			const manager = new RemoteLeaseManager();
			const t0 = 1_000_000;

			manager.createJob({ jobId: "job-fence", taskId: "task-f", controllerId: "ctrl" }, t0);
			const lease1 = manager.acquireLease("job-fence", "worker-1", { ttlMs: 10_000 }, t0);
			expect(lease1.fencingToken).toBe(1);

			// Time passes, lease expires
			const tExpired = t0 + 15_000;
			manager.checkAndReconcileExpiredLeases(tExpired);
			expect(manager.getJob("job-fence")?.state).toBe("needs-reconciliation");

			// Worker 2 acquires new lease after reconciliation/reoffer
			const lease2 = manager.acquireLease("job-fence", "worker-2", { ttlMs: 20_000 }, tExpired + 100);
			expect(lease2.fencingToken).toBe(2);

			// Worker 1 (stale) attempts heartbeat with fencing token 1
			expect(() => {
				manager.heartbeat("job-fence", "worker-1", 1, 10_000, tExpired + 200);
			}).toThrowError(StaleFencingTokenError);

			// Worker 1 attempts operation with fencing token 1
			expect(() => {
				manager.validateOperation("job-fence", "worker-1", 1, tExpired + 300);
			}).toThrowError(StaleFencingTokenError);

			// Worker 1 attempts settlement with fencing token 1
			expect(() => {
				manager.settleJob(
					"job-fence",
					"worker-1",
					1,
					{
						jobId: "job-fence",
						workerId: "worker-1",
						fencingToken: 1,
						status: "completed",
						candidateDigest: "cand",
						artifacts: [],
						executionUsage: {
							inputTokens: null,
							outputTokens: null,
							cost: null,
							durationMs: 1000,
						},
					},
					tExpired + 400,
				);
			}).toThrowError(StaleFencingTokenError);
		});

		it("fences out active lease on controller cancellation", () => {
			const manager = new RemoteLeaseManager();
			manager.createJob({ jobId: "job-cancel", taskId: "task-c", controllerId: "ctrl" });
			manager.acquireLease("job-cancel", "worker-1", { ttlMs: 30_000 });

			manager.cancelJob("job-cancel", "Aborted by operator");
			expect(manager.getJob("job-cancel")?.state).toBe("cancelled");

			// Any subsequent operation by worker fails because lease was removed/fenced
			expect(() => {
				manager.validateOperation("job-cancel", "worker-1", 1);
			}).toThrowError(StaleFencingTokenError);

			expect(() => {
				manager.acquireLease("job-cancel", "worker-2");
			}).toThrowError(JobStateError);
		});

		it("rejects operations when lease has expired without renewal", () => {
			const manager = new RemoteLeaseManager();
			const start = 5_000_000;
			manager.createJob({ jobId: "job-timeout", taskId: "task-t", controllerId: "ctrl" }, start);
			manager.acquireLease("job-timeout", "worker-slow", { ttlMs: 5000 }, start);

			// Within lease: valid
			expect(() => {
				manager.validateOperation("job-timeout", "worker-slow", 1, start + 2000);
			}).not.toThrow();

			// Expired: throws LeaseExpiredError and transitions state to needs-reconciliation
			expect(() => {
				manager.validateOperation("job-timeout", "worker-slow", 1, start + 6000);
			}).toThrowError(LeaseExpiredError);

			expect(manager.getJob("job-timeout")?.state).toBe("needs-reconciliation");
		});
	});

	describe("Slice 23.4: Content-Addressed Chunked Artifact Transfer", () => {
		it("chunks, uploads, verifies, and commits an artifact", () => {
			const store = new RemoteArtifactStore({
				maxChunkSizeBytes: 64, // Small chunk size for test
				maxArtifactSizeBytes: 1024,
			});

			const content = Buffer.from(
				"This is a sample artifact payload that is transferred in multiple content-addressed chunks.",
			);
			const fullDigest = sha256(content);

			// Split into chunks using chunkBuffer
			const chunks = chunkBuffer(content, 32);
			expect(chunks.length).toBeGreaterThan(1);

			// 1. Declare artifact
			const declared = store.declareArtifact({
				digest: fullDigest,
				sizeBytes: content.length,
				mediaType: "text/plain",
				filename: "sample.txt",
				totalChunks: chunks.length,
			});
			expect(declared.state).toBe("declared");

			// 2. Upload chunks
			for (const chunk of chunks) {
				const res = store.uploadChunk({
					digest: fullDigest,
					chunkIndex: chunk.chunkIndex,
					totalChunks: chunk.totalChunks,
					data: chunk.data,
					chunkDigest: chunk.chunkDigest,
				});
				expect(res.state).toBe("transferring");
			}

			// 3. Verify and commit
			const committed = store.verifyAndCommit(fullDigest);
			expect(committed.state).toBe("committed");
			expect(committed.assembledContent).toEqual(content);

			// Retrieve content
			const fetched = store.getArtifactContent(fullDigest);
			expect(fetched).toEqual(content);
			expect(store.hasArtifact(fullDigest)).toBe(true);

			// Check manifest
			const manifest = store.getManifest();
			expect(manifest.artifacts.length).toBe(1);
			expect(manifest.artifacts[0].digest).toBe(fullDigest);
			expect(manifest.artifacts[0].state).toBe("committed");
		});

		it("rejects tampered chunk with mismatched chunk digest", () => {
			const store = new RemoteArtifactStore();
			const originalData = Buffer.from("Valid chunk content");
			const validDigest = sha256(originalData);

			store.declareArtifact({
				digest: validDigest,
				sizeBytes: originalData.length,
			});

			expect(() => {
				store.uploadChunk({
					digest: validDigest,
					chunkIndex: 0,
					totalChunks: 1,
					data: Buffer.from("Tampered chunk data"),
					chunkDigest: sha256(Buffer.from("Valid chunk content")),
				});
			}).toThrowError(ArtifactIntegrityError);

			expect(store.getArtifact(validDigest)?.state).toBe("rejected");
		});

		it("rejects committed artifact when full assembled hash mismatches declared digest", () => {
			const store = new RemoteArtifactStore();
			const fakeDigest = sha256("expected-digest");
			const realData = Buffer.from("different-data");

			store.declareArtifact({
				digest: fakeDigest,
				sizeBytes: realData.length,
			});

			store.uploadChunk({
				digest: fakeDigest,
				chunkIndex: 0,
				totalChunks: 1,
				data: realData,
			});

			expect(() => {
				store.verifyAndCommit(fakeDigest);
			}).toThrowError(/Full artifact digest mismatch/);

			expect(store.getArtifact(fakeDigest)?.state).toBe("rejected");
		});

		it("rejects commit when not all chunks have been uploaded", () => {
			const store = new RemoteArtifactStore();
			const data = Buffer.from("Two chunk artifact test");
			const digest = sha256(data);

			store.declareArtifact({
				digest,
				sizeBytes: data.length,
				totalChunks: 2,
			});

			// Upload chunk 0 only
			store.uploadChunk({
				digest,
				chunkIndex: 0,
				totalChunks: 2,
				data: data.subarray(0, 10),
			});

			expect(() => {
				store.verifyAndCommit(digest);
			}).toThrowError(/Missing chunk 1 of 2/);
		});

		it("enforces artifact and chunk size quota limits", () => {
			const store = new RemoteArtifactStore({
				maxChunkSizeBytes: 50,
				maxArtifactSizeBytes: 100,
			});

			const validDigest = sha256("test");

			// Artifact exceeding total size
			expect(() => {
				store.declareArtifact({
					digest: validDigest,
					sizeBytes: 150,
				});
			}).toThrowError(ArtifactQuotaExceededError);

			// Declare normal artifact
			store.declareArtifact({
				digest: validDigest,
				sizeBytes: 80,
			});

			// Chunk exceeding maxChunkSizeBytes
			expect(() => {
				store.uploadChunk({
					digest: validDigest,
					chunkIndex: 0,
					totalChunks: 1,
					data: Buffer.alloc(60),
				});
			}).toThrowError(ArtifactQuotaExceededError);
		});
	});
});
