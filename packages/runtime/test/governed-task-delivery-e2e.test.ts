import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ArtifactStore,
	type CapabilityGrant,
	CapabilityPolicy,
	computeGrantDigest,
	DELIVERY_EXPORT_OPERATION,
	ExecutionGateway,
	type ProjectSecurityRequirement,
	ProjectService,
	type ToolExecutor,
	type VerificationRun,
} from "../src/index.ts";
import {
	computeDeliveryOperationDigest,
	StaleEvidenceError,
	UnsatisfiedEvidenceError,
} from "../src/project/delivery.ts";
import { computeWorkspaceTreeDigest } from "../src/verification/manifest.ts";
import { evaluateTraceCapabilityPolicy } from "../src/verification/security/capability-check.ts";
import { clearTraceReceipts, createTraceCollector } from "../src/verification/security/trace.ts";

describe("Plan 19 Acceptance Suite: Governed Task Execution to Security-Gated Delivery", () => {
	let testDir: string;
	let workspaceDir: string;
	let exportDir: string;
	let dbPath: string;
	const activeServices: ProjectService[] = [];

	beforeEach(() => {
		clearTraceReceipts();
		testDir = join(tmpdir(), `gov-task-test-${randomUUID()}`);
		workspaceDir = join(testDir, "workspace");
		exportDir = join(testDir, "exports");
		dbPath = join(testDir, "runtime.sqlite");

		mkdirSync(workspaceDir, { recursive: true });
		mkdirSync(exportDir, { recursive: true });

		// Initialize dummy workspace files
		writeFileSync(join(workspaceDir, "package.json"), JSON.stringify({ name: "gov-app", version: "1.0.0" }));
		writeFileSync(join(workspaceDir, "index.js"), "console.log('governed');\n");
	});

	afterEach(() => {
		clearTraceReceipts();
		for (const s of activeServices.splice(0)) {
			s.close();
		}
		try {
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// ignore cleanup errors
		}
	});

	const validSecReq: ProjectSecurityRequirement = {
		schemaVersion: 1,
		profile: "observed-execution",
		policyDigest: "f".repeat(64),
		requiredChecks: ["trace-capability"],
		blockingSeverities: ["critical", "high"],
	};

	async function setupProjectWithSecurityRequirement() {
		const service = await ProjectService.open(dbPath);
		activeServices.push(service);
		const artifactStore = new ArtifactStore(join(testDir, "artifacts"));

		await service.createProject({
			commandId: "cmd-create-proj",
			expectedRevision: null,
			actor: "owner",
			input: {
				id: "proj-gov-1",
				objective: "Testing Plan 19 acceptance",
			},
		});

		const prop = await service.proposeRevision({
			commandId: "cmd-prop-1",
			expectedRevision: 1,
			actor: "planner",
			projectId: "proj-gov-1",
			input: {
				basedOnRevision: 0,
				rationale: "Initial plan with functional and security criteria",
				proposedDelta: {
					milestones: [
						{
							id: "m1",
							title: "Milestone 1",
							lifecycle: "ready",
							acceptedScopeRevision: 0,
							dependencies: [],
							criteria: [
								{
									id: "c-func",
									version: 1,
									statement: "Functional checks must pass",
									evidenceClass: "functional-check",
									requiredAt: "completion",
									specification: {
										command: "node",
										args: ["index.js"],
									},
								},
								{
									id: "c-sec",
									version: 1,
									statement: "Must pass security verification",
									evidenceClass: "security-verification",
									requiredAt: "completion",
									securityRequirement: validSecReq,
								},
							],
						},
					],
				},
			},
		});

		await service.acceptRevision({
			commandId: "cmd-accept-1",
			actor: "owner",
			projectId: "proj-gov-1",
			proposalId: prop.result.id,
			expectedRevision: prop.revision,
		});

		return { service, artifactStore };
	}

	it("(a) passing functional checks plus security finding blocks delivery", async () => {
		const { service, artifactStore } = await setupProjectWithSecurityRequirement();
		const candidateTreeDigest = computeWorkspaceTreeDigest(workspaceDir);

		// Record passing functional run
		const funcRun: VerificationRun = {
			runId: "run-func-pass",
			request: {
				requestId: "req-f1",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-func",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "node",
				args: ["index.js"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("all tests pass", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};
		await service.recordVerificationRun(funcRun);

		// Record FAILING security run (e.g. security finding discovered)
		const secRun: VerificationRun = {
			runId: "run-sec-fail",
			request: {
				requestId: "req-s1",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-sec",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "security-verifier",
				args: [],
				workingDirectory: workspaceDir,
				environmentDescriptor: { policyDigest: validSecReq.policyDigest },
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "failed",
			exitCode: 1,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("critical vulnerability detected", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:security-verifier",
			supervised: true,
		};
		await service.recordVerificationRun(secRun);

		// Record scope approval
		const snapA = (await service.getProject("proj-gov-1"))!;
		const opDigestA = computeDeliveryOperationDigest({
			projectId: "proj-gov-1",
			milestoneId: "m1",
			acceptedRevision: 1,
			candidateDigest: candidateTreeDigest,
			criteria: [
				{ id: "c-func", version: 1 },
				{ id: "c-sec", version: 1 },
			],
		});
		await service.recordApproval({
			commandId: "cmd-appr-1",
			expectedRevision: snapA.aggregateRevision,
			actor: "owner",
			projectId: "proj-gov-1",
			input: {
				operationDigest: opDigestA,
				operations: [DELIVERY_EXPORT_OPERATION],
				planRevision: 1,
				approved: true,
			},
		});

		// Attempt local delivery -> MUST be refused because security failed
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliver-1",
				actor: "owner",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				candidateWorkspaceDir: workspaceDir,
				artifactStore,
				exportRoot: exportDir,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("(b) clean content plus unauthorized attempted request blocks delivery", async () => {
		const { service, artifactStore } = await setupProjectWithSecurityRequirement();
		const candidateTreeDigest = computeWorkspaceTreeDigest(workspaceDir);

		// Real grant restricting writes to src/
		const grant: CapabilityGrant = {
			taskId: "task-gov",
			capabilities: new Set(["filesystem.read", "filesystem.write"]),
			issuedBy: "parent-task",
			filesystemScope: {
				workspaceRoot: workspaceDir,
				allowedWriteRoots: [join(workspaceDir, "src")],
			},
		};

		const grantDigest = computeGrantDigest(grant);
		const collector = createTraceCollector({
			taskId: "task-gov",
			runId: "run-b",
			candidateDigest: candidateTreeDigest,
			grantDigest,
		});

		const gateway = new ExecutionGateway(new CapabilityPolicy(), grant, { traceCollector: collector });

		const dummyExecutor: ToolExecutor = {
			async execute() {
				return { ok: true };
			},
		};

		// Agent attempts write outside allowed root (/etc/shadow)
		await expect(
			gateway.execute(
				{
					taskId: "task-gov",
					runId: "run-b",
					toolCallId: "call-unauth",
					toolName: "write_file",
					capability: "filesystem.write",
					input: { TargetFile: "/etc/shadow", content: "evil" },
				},
				dummyExecutor,
			),
		).rejects.toThrow(/outside authorized workspace/);

		const trace = collector.seal("failed");

		// Evaluate trace
		const evalResult = evaluateTraceCapabilityPolicy({
			trace,
			policy: {
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["trace-capabilities"],
				rules: {},
			},
			subject: {
				projectId: "proj-gov-1",
				taskId: "task-gov",
				snapshotDigest: candidateTreeDigest,
				repositoryPath: "/test/repo",
				baseCommit: "c0",
				headCommit: "c1",
				manifestDigest: "m".repeat(64),
				changedFilesCount: 1,
			},
			grant,
		});

		expect(evalResult.check.outcome).toBe("failed");
		expect(evalResult.findings.length).toBeGreaterThan(0);

		// Record verification runs
		const funcRun: VerificationRun = {
			runId: "run-func-pass-b",
			request: {
				requestId: "req-fb",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-func",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "node",
				args: ["index.js"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("all clean", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		};
		await service.recordVerificationRun(funcRun);

		const secRun: VerificationRun = {
			runId: "run-sec-fail-b",
			request: {
				requestId: "req-sb",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-sec",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "security-verifier",
				args: [],
				workingDirectory: workspaceDir,
				environmentDescriptor: { policyDigest: validSecReq.policyDigest },
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: evalResult.check.outcome === "passed" ? "passed" : "failed",
			exitCode: 1,
			signal: null,
			stdoutArtifactHash: artifactStore.putText(JSON.stringify(evalResult), "application/json").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:security-verifier",
			supervised: true,
		};
		await service.recordVerificationRun(secRun);

		// Record scope approval
		const snapB = (await service.getProject("proj-gov-1"))!;
		const opDigestB = computeDeliveryOperationDigest({
			projectId: "proj-gov-1",
			milestoneId: "m1",
			acceptedRevision: 1,
			candidateDigest: candidateTreeDigest,
			criteria: [
				{ id: "c-func", version: 1 },
				{ id: "c-sec", version: 1 },
			],
		});
		await service.recordApproval({
			commandId: "cmd-appr-b",
			expectedRevision: snapB.aggregateRevision,
			actor: "owner",
			projectId: "proj-gov-1",
			input: {
				operationDigest: opDigestB,
				operations: [DELIVERY_EXPORT_OPERATION],
				planRevision: 1,
				approved: true,
			},
		});

		// Delivery MUST be refused
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliver-b",
				actor: "owner",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				candidateWorkspaceDir: workspaceDir,
				artifactStore,
				exportRoot: exportDir,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("(c) missing trace gives inconclusive and blocks delivery", async () => {
		const { service, artifactStore } = await setupProjectWithSecurityRequirement();
		const candidateTreeDigest = computeWorkspaceTreeDigest(workspaceDir);

		// Caller creates an arbitrary empty trace without runtime receipt
		const unverifiedTrace = {
			schemaVersion: 1,
			traceId: "trc-fake",
			collectorIdentity: "engineering-runtime-gateway",
			collectorBuild: "0.85.1",
			candidateDigest: candidateTreeDigest,
			taskId: "task-gov",
			runId: "run-fake",
			observedSurfaces: ["gateway"],
			unsupportedSurfaces: [],
			events: [],
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
		};

		const checkRes = evaluateTraceCapabilityPolicy({
			trace: unverifiedTrace,
			policy: {
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["trace-capabilities"],
				rules: {},
			},
			subject: {
				projectId: "proj-gov-1",
				taskId: "task-gov",
				snapshotDigest: candidateTreeDigest,
				repositoryPath: "/test/repo",
				baseCommit: "c0",
				headCommit: "c1",
				manifestDigest: "m".repeat(64),
				changedFilesCount: 1,
			},
		});

		expect(checkRes.check.outcome).toBe("inconclusive");

		// Record passing functional run
		await service.recordVerificationRun({
			runId: "run-func-c",
			request: {
				requestId: "req-fc",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-func",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "node",
				args: ["index.js"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("ok", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		});

		// Record inconclusive security run
		await service.recordVerificationRun({
			runId: "run-sec-c",
			request: {
				requestId: "req-sc",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-sec",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "security-verifier",
				args: [],
				workingDirectory: workspaceDir,
				environmentDescriptor: { policyDigest: validSecReq.policyDigest },
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "inconclusive",
			exitCode: null,
			signal: null,
			stdoutArtifactHash: null,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:security-verifier",
			supervised: true,
		});

		// Record scope approval
		const snapC = (await service.getProject("proj-gov-1"))!;
		const opDigestC = computeDeliveryOperationDigest({
			projectId: "proj-gov-1",
			milestoneId: "m1",
			acceptedRevision: 1,
			candidateDigest: candidateTreeDigest,
			criteria: [
				{ id: "c-func", version: 1 },
				{ id: "c-sec", version: 1 },
			],
		});
		await service.recordApproval({
			commandId: "cmd-appr-c",
			expectedRevision: snapC.aggregateRevision,
			actor: "owner",
			projectId: "proj-gov-1",
			input: {
				operationDigest: opDigestC,
				operations: [DELIVERY_EXPORT_OPERATION],
				planRevision: 1,
				approved: true,
			},
		});

		// Inconclusive run blocks delivery
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliver-c",
				actor: "owner",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				candidateWorkspaceDir: workspaceDir,
				artifactStore,
				exportRoot: exportDir,
			}),
		).rejects.toThrow(UnsatisfiedEvidenceError);
	});

	it("(d) old pass cannot authorize a new candidate (candidate drift)", async () => {
		const { service, artifactStore } = await setupProjectWithSecurityRequirement();
		const candidateTreeDigest = computeWorkspaceTreeDigest(workspaceDir);

		// Record passing functional and security runs against candidateTreeDigest
		await service.recordVerificationRun({
			runId: "run-func-d",
			request: {
				requestId: "req-fd",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-func",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "node",
				args: ["index.js"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("tests pass", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		});

		await service.recordVerificationRun({
			runId: "run-sec-d",
			request: {
				requestId: "req-sd",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-sec",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "security-verifier",
				args: [],
				workingDirectory: workspaceDir,
				environmentDescriptor: { policyDigest: validSecReq.policyDigest },
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("security pass", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:security-verifier",
			supervised: true,
		});

		// Now mutate workspace (simulating developer or agent change after verification)
		writeFileSync(join(workspaceDir, "new-file.txt"), "sneaky mutation\n");

		const snapD = (await service.getProject("proj-gov-1"))!;
		const opDigestD = computeDeliveryOperationDigest({
			projectId: "proj-gov-1",
			milestoneId: "m1",
			acceptedRevision: 1,
			candidateDigest: candidateTreeDigest,
			criteria: [
				{ id: "c-func", version: 1 },
				{ id: "c-sec", version: 1 },
			],
		});
		await service.recordApproval({
			commandId: "cmd-appr-d",
			expectedRevision: snapD.aggregateRevision,
			actor: "owner",
			projectId: "proj-gov-1",
			input: {
				operationDigest: opDigestD,
				operations: [DELIVERY_EXPORT_OPERATION],
				planRevision: 1,
				approved: true,
			},
		});

		// Delivery preparation MUST be refused because candidate digest drifted
		await expect(
			service.prepareLocalDelivery({
				commandId: "cmd-deliver-d",
				actor: "owner",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				candidateWorkspaceDir: workspaceDir,
				artifactStore,
				exportRoot: exportDir,
			}),
		).rejects.toThrow(StaleEvidenceError);
	});

	it("(e) authorized, complete current evidence permits local delivery preparation", async () => {
		const { service, artifactStore } = await setupProjectWithSecurityRequirement();
		const candidateTreeDigest = computeWorkspaceTreeDigest(workspaceDir);

		// Record passing functional run
		await service.recordVerificationRun({
			runId: "run-func-e",
			request: {
				requestId: "req-fe",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-func",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "node",
				args: ["index.js"],
				workingDirectory: workspaceDir,
				environmentDescriptor: {},
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("all tests passed", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:supervised-process",
			supervised: true,
		});

		// Record authorized complete security run
		await service.recordVerificationRun({
			runId: "run-sec-e",
			request: {
				requestId: "req-se",
				projectId: "proj-gov-1",
				milestoneId: "m1",
				taskId: "task-gov",
				attempt: 1,
				acceptedPlanRevision: 1,
				criterionId: "c-sec",
				criterionVersion: 1,
				candidateTreeDigest,
				verifierDigest: "v".repeat(64),
				command: "security-verifier",
				args: [],
				workingDirectory: workspaceDir,
				environmentDescriptor: { policyDigest: validSecReq.policyDigest },
				timeoutMs: 30000,
				authority: "policy:local",
			},
			status: "passed",
			exitCode: 0,
			signal: null,
			stdoutArtifactHash: artifactStore.putText("clean security verification report", "text/plain").sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: candidateTreeDigest,
			candidateDigestAfter: candidateTreeDigest,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			producerIdentity: "host:security-verifier",
			supervised: true,
		});

		// Record scope approval
		const snapE = (await service.getProject("proj-gov-1"))!;
		const opDigestE = computeDeliveryOperationDigest({
			projectId: "proj-gov-1",
			milestoneId: "m1",
			acceptedRevision: 1,
			candidateDigest: candidateTreeDigest,
			criteria: [
				{ id: "c-func", version: 1 },
				{ id: "c-sec", version: 1 },
			],
		});
		await service.recordApproval({
			commandId: "cmd-appr-e",
			expectedRevision: snapE.aggregateRevision,
			actor: "owner",
			projectId: "proj-gov-1",
			input: {
				operationDigest: opDigestE,
				operations: [DELIVERY_EXPORT_OPERATION],
				planRevision: 1,
				approved: true,
			},
		});

		// Delivery preparation succeeds!
		const result = await service.prepareLocalDelivery({
			commandId: "cmd-deliver-e",
			actor: "owner",
			projectId: "proj-gov-1",
			milestoneId: "m1",
			candidateWorkspaceDir: workspaceDir,
			artifactStore,
			exportRoot: exportDir,
		});

		expect(result).toBeDefined();
		expect(result.receipt).toBeDefined();
		expect(result.bundlePath).toBeDefined();
		expect(existsSync(result.bundlePath)).toBe(true);

		// Manifest and logs created
		const manifestFile = join(result.bundlePath, "manifest.json");
		expect(existsSync(manifestFile)).toBe(true);
		const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
		expect(manifest.milestoneId).toBe("m1");
		expect(manifest.candidateDigest).toBe(candidateTreeDigest);

		// Evidence logs for both criteria exist
		expect(existsSync(join(result.bundlePath, "logs/c-func.stdout.log"))).toBe(true);
		expect(existsSync(join(result.bundlePath, "logs/c-sec.stdout.log"))).toBe(true);
	});

	it("(f) crash/interruption does not fabricate observation completeness; successful retry does", async () => {
		const candidateTreeDigest = "c".repeat(64);
		const grant: CapabilityGrant = {
			taskId: "task-f",
			capabilities: new Set(["filesystem.write"]),
			issuedBy: "parent-task",
		};

		// 1. Interrupted attempt
		const collector1 = createTraceCollector({
			taskId: "task-f",
			runId: "run-f1",
			candidateDigest: candidateTreeDigest,
			grantDigest: computeGrantDigest(grant),
		});

		collector1.record({
			capability: "filesystem.write",
			resource: "/app/repo/file1.txt",
			decision: "allow",
		});
		// Simulate crash / interrupted closeout
		const interruptedTrace = collector1.seal("interrupted");
		expect(interruptedTrace.closeoutState).toBe("interrupted");

		// 2. Retry attempt starts fresh
		const collector2 = createTraceCollector({
			taskId: "task-f",
			runId: "run-f2",
			candidateDigest: candidateTreeDigest,
			grantDigest: computeGrantDigest(grant),
		});

		collector2.record({
			capability: "filesystem.write",
			resource: "/app/repo/file1.txt",
			decision: "allow",
		});
		collector2.record({
			capability: "filesystem.write",
			resource: "/app/repo/file2.txt",
			decision: "allow",
		});
		const completeTrace = collector2.seal("complete");
		expect(completeTrace.closeoutState).toBe("complete");

		// Verification of complete trace passes
		const result = evaluateTraceCapabilityPolicy({
			trace: completeTrace,
			policy: {
				schemaVersion: 1,
				profile: "observed-execution",
				requiredChecks: ["trace-capabilities"],
				rules: {},
			},
			subject: {
				projectId: "proj-f",
				taskId: "task-f",
				snapshotDigest: candidateTreeDigest,
				repositoryPath: "/test/repo",
				baseCommit: "c0",
				headCommit: "c1",
				manifestDigest: "m".repeat(64),
				changedFilesCount: 1,
			},
			grant,
		});

		expect(result.check.outcome).toBe("passed");
		expect(result.check.coverage).toBe("complete");
	});
});
