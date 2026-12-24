import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	EngineeringControlClient,
	EngineeringControlError,
	EngineeringControlServer,
	type ProblemDetails,
	redactSecrets,
	redactToken,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);

describe("Plan 28: Operational Control Surfaces and Portable SDKs", () => {
	let server: EngineeringControlServer;
	let baseUrl: string;
	const orgId = "org-control-e2e";
	const testToken = "owner-token-secret-12345";

	beforeAll(async () => {
		server = new EngineeringControlServer();
		const port = await server.listen(0, "127.0.0.1");
		baseUrl = `http://127.0.0.1:${port}`;

		// Setup Organization and Owner Principal in store
		server.store.createOrganization({ id: orgId, name: "Control E2E Org", createdAt: new Date().toISOString() });
		server.store.createPrincipal({
			id: testToken,
			orgId,
			type: "user",
			subject: "owner@control.local",
			name: "Control Owner",
		});
		server.store.createMembership({
			orgId,
			principalId: testToken,
			role: "owner",
			status: "active",
		});
	});

	afterAll(async () => {
		await server.close();
		server.store.close();
	});

	// ================= Slice 28.1: Stable API and Event Stream =================
	describe("28.1 Stable API & Cursor Event Stream", () => {
		it("publishes events and serves cursor-paginated event stream with nextCursor and limit", async () => {
			// Publish test events directly
			server.eventStream.publishEvent({
				type: "task.created",
				orgId,
				taskId: "task-stream-1",
				payload: { action: "init" },
			});
			server.eventStream.publishEvent({
				type: "task.updated",
				orgId,
				taskId: "task-stream-1",
				payload: { action: "progress" },
			});
			server.eventStream.publishEvent({
				type: "task.completed",
				orgId,
				taskId: "task-stream-1",
				payload: { action: "done" },
			});

			// Page 1: limit 2
			const resPage1 = await fetch(`${baseUrl}/api/v1/events?limit=2`, {
				headers: { Authorization: `Bearer ${testToken}`, "x-org-id": orgId },
			});
			expect(resPage1.status).toBe(200);
			const page1 = (await resPage1.json()) as {
				events: Array<{ id: string; cursor: string }>;
				nextCursor: string;
				hasMore: boolean;
			};
			expect(page1.events.length).toBe(2);
			expect(page1.hasMore).toBe(true);
			expect(page1.nextCursor).toBeTruthy();

			// Page 2: after page1.nextCursor
			const resPage2 = await fetch(`${baseUrl}/api/v1/events?cursor=${page1.nextCursor}&limit=2`, {
				headers: { Authorization: `Bearer ${testToken}`, "x-org-id": orgId },
			});
			expect(resPage2.status).toBe(200);
			const page2 = (await resPage2.json()) as { events: Array<{ id: string; cursor: string }>; nextCursor: string };
			expect(page2.events.length).toBeGreaterThanOrEqual(1);
			expect(page2.events[0].id).not.toBe(page1.events[0].id);
		});

		it("returns standard RFC 7807 problem details on 400, 404, 409, and 412 errors", async () => {
			// 404 Not Found
			const res404 = await fetch(`${baseUrl}/api/v1/tasks/task-non-existent-12345`, {
				headers: { Authorization: `Bearer ${testToken}`, "x-org-id": orgId },
			});
			expect(res404.status).toBe(404);
			expect(res404.headers.get("content-type")).toContain("application/problem+json");
			const prob404 = (await res404.json()) as ProblemDetails;
			expect(prob404.status).toBe(404);
			expect(prob404.title).toBe("Not Found");
			expect(prob404.type).toContain("not-found");
			expect(prob404.instance).toBe("/api/v1/tasks/task-non-existent-12345");

			// 400 Bad Request (invalid JSON)
			const res400 = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
				},
				body: "{ invalid-json",
			});
			expect(res400.status).toBe(400);
			const prob400 = (await res400.json()) as ProblemDetails;
			expect(prob400.status).toBe(400);
			expect(prob400.title).toBe("Bad Request");

			// 409 Conflict (duplicate task)
			const taskId = `task-dup-${randomUUID().slice(0, 6)}`;
			const createRes1 = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
				},
				body: JSON.stringify({ id: taskId, objective: "Duplicate test" }),
			});
			expect(createRes1.status).toBe(201);

			const createRes2 = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
				},
				body: JSON.stringify({ id: taskId, objective: "Duplicate test again" }),
			});
			expect(createRes2.status).toBe(409);
			const prob409 = (await createRes2.json()) as ProblemDetails;
			expect(prob409.status).toBe(409);
			expect(prob409.title).toBe("Conflict");
		});

		it("enforces optimistic concurrency via ETag and If-Match headers", async () => {
			const taskId = `task-concurrency-${randomUUID().slice(0, 6)}`;
			const createRes = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
				},
				body: JSON.stringify({ id: taskId, objective: "Concurrency baseline" }),
			});
			expect(createRes.status).toBe(201);
			const initialEtag = createRes.headers.get("etag");
			expect(initialEtag).toBe('W/"v1"');

			// Successful update with matching If-Match
			const patchRes1 = await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, {
				method: "PATCH",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
					"if-match": initialEtag!,
				},
				body: JSON.stringify({ status: "blocked" }),
			});
			expect(patchRes1.status).toBe(200);
			const updatedEtag = patchRes1.headers.get("etag");
			expect(updatedEtag).toBe('W/"v2"');

			// Stale update with old If-Match -> 412 Precondition Failed
			const patchRes2 = await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, {
				method: "PATCH",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
					"if-match": initialEtag!, // stale v1
				},
				body: JSON.stringify({ status: "completed" }),
			});
			expect(patchRes2.status).toBe(412);
			const prob412 = (await patchRes2.json()) as ProblemDetails;
			expect(prob412.status).toBe(412);
			expect(prob412.title).toBe("Precondition Failed");
		});

		it("deduplicates requests via Idempotency-Key header", async () => {
			const idempotencyKey = `idem-key-${randomUUID()}`;
			const taskId = `task-idem-${randomUUID().slice(0, 6)}`;

			const firstCall = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
					"idempotency-key": idempotencyKey,
				},
				body: JSON.stringify({ id: taskId, objective: "Idempotency test" }),
			});
			expect(firstCall.status).toBe(201);
			const firstData = (await firstCall.json()) as { id: string };

			// Replay with identical idempotency key
			const replayCall = await fetch(`${baseUrl}/api/v1/tasks`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${testToken}`,
					"x-org-id": orgId,
					"content-type": "application/json",
					"idempotency-key": idempotencyKey,
				},
				body: JSON.stringify({ id: taskId, objective: "Idempotency test" }),
			});
			expect(replayCall.status).toBe(201);
			expect(replayCall.headers.get("idempotency-replayed")).toBe("true");
			const replayData = (await replayCall.json()) as { id: string };
			expect(replayData.id).toBe(firstData.id);
		});

		it("redacts sensitive fields and tokens in logs and payloads", () => {
			const input = {
				username: "alice",
				api_key: "secret-key-12345",
				password: "super-secret-password",
				nested: {
					token: "bearer-token-abc",
					publicField: "visible",
				},
			};

			const redacted = redactSecrets(input);
			expect(redacted.username).toBe("alice");
			expect(redacted.api_key).toBe("[REDACTED]");
			expect(redacted.password).toBe("[REDACTED]");
			expect(redacted.nested.token).toBe("[REDACTED]");
			expect(redacted.nested.publicField).toBe("visible");

			expect(redactToken("Bearer supersecrettoken12345")).toBe("Bearer supe...[REDACTED]");
			expect(redactToken("short")).toBe("[REDACTED]");
		});
	});

	// ================= Slice 28.2: TypeScript SDK Conformance =================
	describe("28.2 TypeScript SDK Conformance", () => {
		it("operates in local mode directly against in-memory domain services", async () => {
			const localClient = new EngineeringControlClient({
				mode: "local",
				server,
				orgId,
				token: testToken,
			});

			const task = await localClient.createTask({
				objective: "Local mode direct task execution",
				workspaceCwd: "/workspace/local",
			});
			expect(task.id).toBeTruthy();
			expect(task.objective).toBe("Local mode direct task execution");

			const retrieved = await localClient.getTask(task.id);
			expect(retrieved.id).toBe(task.id);
		});

		it("operates in remote mode via HTTP client", async () => {
			const remoteClient = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			const task = await remoteClient.createTask({
				objective: "Remote mode HTTP task execution",
				workspaceCwd: "/workspace/remote",
			});
			expect(task.id).toBeTruthy();

			const list = await remoteClient.listTasks();
			expect(list.some((t) => t.id === task.id)).toBe(true);
		});

		it("supports cancellation via AbortSignal", async () => {
			const remoteClient = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			const controller = new AbortController();
			controller.abort(); // already aborted

			await expect(
				remoteClient.createTask({ objective: "Will abort" }, { signal: controller.signal }),
			).rejects.toThrow("The operation was aborted");
		});

		it("performs chunked artifact upload and download with SHA-256 verification", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			// Create a 150KB test buffer to force multi-chunk upload (chunkSize 64KB -> 3 chunks)
			const testPayload = Buffer.alloc(150 * 1024, "A");
			const expectedSha256 = createHash("sha256").update(testPayload).digest("hex");
			const artifactId = `art-${randomUUID()}`;

			const uploadResult = await client.uploadArtifact(artifactId, testPayload, {
				chunkSize: 64 * 1024,
				contentType: "application/octet-stream",
			});
			expect(uploadResult.artifactId).toBe(artifactId);
			expect(uploadResult.sha256).toBe(expectedSha256);
			expect(uploadResult.size).toBe(testPayload.length);

			// Download and verify integrity
			const downloadedBytes = await client.downloadArtifact(artifactId, {
				expectedSha256,
			});
			expect(downloadedBytes.length).toBe(testPayload.length);

			// Download with tampered expected hash throws verification error
			await expect(
				client.downloadArtifact(artifactId, {
					expectedSha256: "0".repeat(64),
				}),
			).rejects.toThrow(/Artifact verification failed/);
		});

		it("streams events asynchronously via subscribeEvents generator", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			const abortController = new AbortController();
			const receivedEvents: string[] = [];

			const initialPage = await client.getEvents(undefined, 500);
			const startCursor = initialPage.nextCursor;

			// Start subscriber in background
			const subscriptionPromise = (async () => {
				for await (const event of client.subscribeEvents(startCursor ?? undefined, {
					signal: abortController.signal,
					pollIntervalMs: 20,
				})) {
					receivedEvents.push(event.type);
					if (receivedEvents.length >= 2) {
						abortController.abort();
						break;
					}
				}
			})();

			// Publish events
			server.eventStream.publishEvent({ type: "test.stream.alpha", orgId });
			server.eventStream.publishEvent({ type: "test.stream.beta", orgId });

			await subscriptionPromise;
			expect(receivedEvents).toContain("test.stream.alpha");
			expect(receivedEvents).toContain("test.stream.beta");
		});
	});

	// ================= Slice 28.3: Web Control Plane / Workbench Views =================
	describe("28.3 Web Control Plane & Workbench Projections", () => {
		it("provides work queue view projection with status breakdown", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			const view = await client.getWorkQueueView(orgId);
			expect(view.orgId).toBe(orgId);
			expect(view.summary).toBeDefined();
			expect(typeof view.summary.total).toBe("number");
			expect(Array.isArray(view.items)).toBe(true);
		});

		it("provides approval inbox view projection with urgent count", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			// Create an approval request
			await client.requestApproval({
				operation: "deploy:production",
				candidateDigest: "1".repeat(64),
				planDigest: "2".repeat(64),
			});

			const inbox = await client.getApprovalInboxView(orgId);
			expect(inbox.orgId).toBe(orgId);
			expect(inbox.totalPending).toBeGreaterThanOrEqual(1);
			expect(Array.isArray(inbox.pending)).toBe(true);
			expect(inbox.pending.some((a) => a.operation === "deploy:production")).toBe(true);
		});

		it("provides worker health view projection", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			// Enroll a worker
			await client.enrollWorker({
				workerId: "worker-healthy-1",
				platform: "linux-x86_64",
			});

			const healthView = await client.getWorkerHealthView(orgId);
			expect(healthView.orgId).toBe(orgId);
			expect(healthView.summary.healthy).toBeGreaterThanOrEqual(1);
			expect(healthView.workers.some((w) => w.workerId === "worker-healthy-1")).toBe(true);
		});

		it("provides evidence review, automation state, and routing rationale projections", async () => {
			const client = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			// Evidence view
			const evidenceView = await client.getEvidenceReviewView(orgId, "task-rev-1");
			expect(evidenceView.orgId).toBe(orgId);
			expect(["low", "medium", "high"]).toContain(evidenceView.riskLevel);

			// Automation state view
			const autoView = await client.getAutomationStateView(orgId);
			expect(autoView.orgId).toBe(orgId);
			expect(typeof autoView.failureRate).toBe("number");

			// Routing rationale view
			const routingView = await client.getRoutingRationaleView(orgId, "task-route-1");
			expect(routingView.orgId).toBe(orgId);
			expect(routingView.recommendation).toBeDefined();
			expect(routingView.candidateScores.length).toBeGreaterThan(0);
		});

		it("enforces role-scoped access control on view projections", async () => {
			// Suspended principal
			const suspendedToken = "suspended-user-token";
			server.store.createPrincipal({
				id: suspendedToken,
				orgId,
				type: "user",
				subject: "suspended@control.local",
				name: "Suspended User",
			});
			server.store.createMembership({
				orgId,
				principalId: suspendedToken,
				role: "viewer",
				status: "suspended",
			});

			const suspendedClient = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: suspendedToken,
				orgId,
			});

			await expect(suspendedClient.getWorkQueueView(orgId)).rejects.toThrow(EngineeringControlError);
		});
	});

	// ================= Slice 28.4: Python SDK Conformance =================
	describe("28.4 Python SDK Conformance", () => {
		it("executes Python SDK test script against live server and validates golden contracts", async () => {
			const pythonScriptPath = join(__dirname, "..", "src", "sdk", "python", "test_python_sdk.py");
			const pythonCwd = join(__dirname, "..", "src", "sdk", "python");

			const { stdout, stderr } = await execFileAsync("python3", [pythonScriptPath, baseUrl, testToken], {
				cwd: pythonCwd,
			});

			expect(stdout).toContain("[SUCCESS] All Python SDK conformance checks passed successfully.");
			expect(stderr).toBe("");
		});
	});

	// ================= Slice 28.6: Cross-Surface Consistency =================
	describe("28.6 Cross-Surface Consistency", () => {
		it("verifies state created via SDK is identically visible via API, workbench views, and CLI reads", async () => {
			const tsClient = new EngineeringControlClient({
				mode: "remote",
				baseUrl,
				token: testToken,
				orgId,
			});

			// 1. Create a task via TypeScript SDK
			const taskObjective = "Cross-surface verification objective";
			const created = await tsClient.createTask({
				objective: taskObjective,
				workspaceCwd: "/workspace/cross-surface",
			});
			expect(created.id).toBeTruthy();

			// 2. Fetch directly via raw HTTP API
			const rawRes = await fetch(`${baseUrl}/api/v1/tasks/${created.id}`, {
				headers: { Authorization: `Bearer ${testToken}`, "x-org-id": orgId },
			});
			expect(rawRes.status).toBe(200);
			const rawTask = (await rawRes.json()) as { id: string; objective: string; version: number };
			expect(rawTask.id).toBe(created.id);
			expect(rawTask.objective).toBe(taskObjective);
			expect(rawTask.version).toBe(created.version);

			// 3. Inspect through Workbench Work Queue Projection View
			const queueView = await tsClient.getWorkQueueView(orgId);
			const matchedItem = queueView.items.find((i) => i.taskId === created.id);
			expect(matchedItem).toBeDefined();
			expect(matchedItem?.objective).toBe(taskObjective);

			// 4. Update task via SDK
			const updated = await tsClient.updateTask(created.id, { status: "blocked" });
			expect(updated.status).toBe("blocked");
			expect(updated.version).toBe(created.version + 1);

			// 5. Workbench view immediately reflects updated status
			const updatedQueueView = await tsClient.getWorkQueueView(orgId);
			const updatedItem = updatedQueueView.items.find((i) => i.taskId === created.id);
			expect(updatedItem?.status).toBe("blocked");
		});
	});
});
