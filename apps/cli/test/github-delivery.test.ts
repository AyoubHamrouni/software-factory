import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@engineering-runtime/providers";
import {
	ArtifactStore,
	buildGitHubPrBody,
	buildGitHubPrMarker,
	buildGitHubPrTitle,
	type CreatePrTransportOutcome,
	type Criterion,
	computeDeliveryOperationDigest,
	computeGitHubPrOperationDigest,
	computeWorkspaceTreeDigest,
	type DeliveryOutboxEntry,
	GITHUB_PR_DELIVERY_OPERATION,
	type GitHubPrTransport,
	MAX_REMOTE_DELIVERY_ATTEMPTS,
	MAX_RETRY_AFTER_MS,
	ProjectService,
	type RemotePrIdentity,
	validateGitHubPrTarget,
} from "@engineering-runtime/runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
	createGitHubPrHttpTransport,
	type GitHubFetchFn,
	reconcileGitHubPrDelivery,
	requestGitHubPrDelivery,
	sendGitHubPrDelivery,
} from "../src/integrations/github-delivery.ts";

const tempRoots: string[] = [];
const services: ProjectService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) {
		service.close();
	}
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "github-delivery-test-"));
	tempRoots.push(root);
	return root;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Fixture {
	root: string;
	dbPath: string;
	service: ProjectService;
	artifacts: ArtifactStore;
	exportRoot: string;
	credentials: InMemoryCredentialStore;
}

async function openFixture(): Promise<Fixture> {
	const root = makeRoot();
	const dbPath = join(root, "runtime.sqlite");
	const service = await ProjectService.open(dbPath);
	services.push(service);
	return {
		root,
		dbPath,
		service,
		artifacts: new ArtifactStore(join(root, "artifacts")),
		exportRoot: join(root, "deliveries"),
		credentials: new InMemoryCredentialStore(),
	};
}

function criterion(id: string, evidenceClass: "functional-check" | "inspection" = "functional-check"): Criterion {
	return { id, version: 1, statement: `criterion ${id} holds`, evidenceClass, requiredAt: "completion" };
}

async function setupAcceptedProject(
	fx: Fixture,
	projectId: string,
	milestones: Array<{ id: string; title: string; criteria: Criterion[] }>,
): Promise<{ acceptedRevision: number }> {
	const { service } = fx;
	await service.createProject({
		commandId: `cmd-gh-create-${projectId}`,
		expectedRevision: null,
		actor: "tester",
		input: { id: projectId, objective: `github delivery test ${projectId}` },
	});
	let current = (await service.getProject(projectId))!;
	await service.proposeRevision({
		commandId: `cmd-gh-prop-${projectId}`,
		expectedRevision: current.aggregateRevision,
		actor: "tester",
		projectId,
		input: {
			basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
			rationale: "initial github delivery scope",
			proposedDelta: {
				milestones: milestones.map((m) => ({
					id: m.id,
					title: m.title,
					acceptedScopeRevision: 0,
					lifecycle: "draft" as const,
					dependencies: [],
					criteria: m.criteria,
				})),
			},
		},
	});
	current = (await service.getProject(projectId))!;
	await service.acceptRevision({
		commandId: `cmd-gh-accept-${projectId}`,
		expectedRevision: current.aggregateRevision,
		actor: "tester",
		projectId,
		proposalId: Object.keys(current.proposals)[0]!,
	});
	current = (await service.getProject(projectId))!;
	return { acceptedRevision: current.acceptedPlanRevision };
}

async function recordPassingRun(
	fx: Fixture,
	opts: {
		projectId: string;
		milestoneId: string;
		criterionId: string;
		acceptedRevision: number;
		digest: string;
		stdout: string;
	},
	runSuffix: string,
): Promise<void> {
	const stdoutRef = fx.artifacts.putText(opts.stdout);
	const now = new Date().toISOString();
	await fx.service.recordVerificationRun({
		runId: `run-gh-${opts.criterionId}-${runSuffix}`,
		request: {
			projectId: opts.projectId,
			milestoneId: opts.milestoneId,
			taskId: "task-gh-delivery",
			attempt: 1,
			acceptedPlanRevision: opts.acceptedRevision,
			criterionId: opts.criterionId,
			criterionVersion: 1,
			candidateTreeDigest: opts.digest,
			verifierDigest: "test-verifier-digest",
			command: "node",
			args: ["-e", "process.exit(0)"],
			workingDirectory: "",
			environmentDescriptor: {},
			timeoutMs: 1000,
			authority: "policy:local",
		},
		status: "passed",
		exitCode: 0,
		signal: null,
		stdoutArtifactHash: stdoutRef.sha256,
		stderrArtifactHash: null,
		candidateDigestBefore: opts.digest,
		candidateDigestAfter: opts.digest,
		startedAt: now,
		completedAt: now,
		producerIdentity: "host:supervised-process",
	});
}

let approvalCounter = 0;

async function approveExportScope(
	fx: Fixture,
	opts: {
		projectId: string;
		milestoneId: string;
		acceptedRevision: number;
		digest: string;
		criteria: Array<{ id: string; version: number }>;
		limitations?: string[];
	},
): Promise<void> {
	approvalCounter += 1;
	const project = (await fx.service.getProject(opts.projectId))!;
	await fx.service.recordApproval({
		commandId: `cmd-gh-export-approval-${approvalCounter}`,
		expectedRevision: project.aggregateRevision,
		actor: "tester",
		projectId: opts.projectId,
		input: {
			operationDigest: computeDeliveryOperationDigest({
				projectId: opts.projectId,
				milestoneId: opts.milestoneId,
				acceptedRevision: opts.acceptedRevision,
				candidateDigest: opts.digest,
				criteria: opts.criteria,
				...(opts.limitations !== undefined ? { limitations: opts.limitations } : {}),
			}),
			planRevision: opts.acceptedRevision,
			operations: ["delivery.export"],
			approved: true,
		},
	});
}

async function approveGitHubPr(
	fx: Fixture,
	opts: {
		projectId: string;
		receipt: string;
		repository: string;
		baseBranch: string;
		headBranch: string;
		candidateDigest: string;
		acceptedRevision: number;
		actor?: string;
		commandId?: string;
		expiresAt?: string;
	},
): Promise<void> {
	approvalCounter += 1;
	const project = (await fx.service.getProject(opts.projectId))!;
	await fx.service.recordApproval({
		commandId: opts.commandId ?? `cmd-gh-pr-approval-${approvalCounter}`,
		expectedRevision: project.aggregateRevision,
		actor: opts.actor ?? "tester",
		projectId: opts.projectId,
		input: {
			operationDigest: computeGitHubPrOperationDigest({
				projectId: opts.projectId,
				receipt: opts.receipt,
				repository: opts.repository,
				baseBranch: opts.baseBranch,
				headBranch: opts.headBranch,
				candidateDigest: opts.candidateDigest,
			}),
			planRevision: opts.acceptedRevision,
			operations: [GITHUB_PR_DELIVERY_OPERATION],
			approved: true,
			...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
		},
	});
}

const TARGET = { repository: "octo/hello", baseBranch: "main", headBranch: "delivery/m-1" };

/** A prepared local delivery ready for remote request, with export approval recorded. */
async function prepareReadyDelivery(
	fx: Fixture,
	opts: { projectId: string; milestoneId: string; runSuffix: string; limitations?: string[] },
): Promise<{ receipt: string; digest: string; acceptedRevision: number; bundlePath: string }> {
	const { acceptedRevision } = await setupAcceptedProject(fx, opts.projectId, [
		{ id: opts.milestoneId, title: "github milestone", criteria: [criterion("c-gh")] },
	]);
	const candidateDir = join(fx.root, `candidate-${opts.runSuffix}`);
	mkdirSync(candidateDir, { recursive: true });
	writeFileSync(join(candidateDir, "file.txt"), `github work ${opts.runSuffix}\n`);
	const digest = computeWorkspaceTreeDigest(candidateDir);
	await recordPassingRun(
		fx,
		{
			projectId: opts.projectId,
			milestoneId: opts.milestoneId,
			criterionId: "c-gh",
			acceptedRevision,
			digest,
			stdout: `github evidence ${opts.runSuffix}`,
		},
		opts.runSuffix,
	);
	await approveExportScope(fx, {
		projectId: opts.projectId,
		milestoneId: opts.milestoneId,
		acceptedRevision,
		digest,
		criteria: [{ id: "c-gh", version: 1 }],
		...(opts.limitations !== undefined ? { limitations: opts.limitations } : {}),
	});
	const prepared = await fx.service.prepareLocalDelivery({
		commandId: `cmd-gh-prep-${opts.runSuffix}`,
		actor: "tester",
		projectId: opts.projectId,
		milestoneId: opts.milestoneId,
		candidateWorkspaceDir: candidateDir,
		artifactStore: fx.artifacts,
		exportRoot: fx.exportRoot,
		...(opts.limitations !== undefined ? { limitations: opts.limitations } : {}),
	});
	return { receipt: prepared.receipt, digest, acceptedRevision, bundlePath: prepared.bundlePath };
}

async function expectErrorName(promise: Promise<unknown>, name: string, contains?: string): Promise<Error> {
	try {
		await promise;
	} catch (error: unknown) {
		const err = error as Error;
		expect(err?.name).toBe(name);
		if (contains !== undefined) expect(err.message).toContain(contains);
		return err;
	}
	throw new Error(`expected error '${name}' but the promise resolved`);
}

/** Scriptable mock of the GitHub PR transport: mock HTTP establishing protocol behavior only. */
class MockGitHubPrTransport implements GitHubPrTransport {
	createCalls: Array<{
		repository: string;
		baseBranch: string;
		headBranch: string;
		title: string;
		body: string;
		authToken: string;
	}> = [];
	findCalls: Array<{ repository: string; headBranch: string; marker: string }> = [];
	/** Queued create outcomes (or thrown transport failures). */
	createScript: Array<CreatePrTransportOutcome | { throwMessage: string }> = [];
	/** PRs the "remote" already holds (adopted by marker query). */
	remotePrs: Array<{ repository: string; headBranch: string; body: string; identity: RemotePrIdentity }> = [];
	findFailure?: string;

	prNumberCounter = 100;

	nextIdentity(prUrlBase: string): RemotePrIdentity {
		this.prNumberCounter += 1;
		return {
			prNumber: this.prNumberCounter,
			prUrl: `${prUrlBase}/pull/${this.prNumberCounter}`,
		};
	}

	async createPullRequest(input: {
		repository: string;
		baseBranch: string;
		headBranch: string;
		title: string;
		body: string;
		authToken: string;
	}): Promise<CreatePrTransportOutcome> {
		this.createCalls.push({ ...input });
		const next = this.createScript.shift();
		if (!next) throw new Error("unexpected createPullRequest call: no scripted outcome");
		if ("throwMessage" in next) throw new Error(next.throwMessage);
		if (next.outcome === "created" || next.outcome === "already-exists") {
			this.remotePrs.push({
				repository: input.repository,
				headBranch: input.headBranch,
				body: input.body,
				identity: next.identity,
			});
		}
		return next;
	}

	async findPullRequestByMarker(input: {
		repository: string;
		headBranch: string;
		marker: string;
	}): Promise<RemotePrIdentity | undefined> {
		this.findCalls.push({ ...input });
		if (this.findFailure !== undefined) throw new Error(this.findFailure);
		return this.remotePrs.find(
			(pr) =>
				pr.repository === input.repository && pr.headBranch === input.headBranch && pr.body.includes(input.marker),
		)?.identity;
	}
}

const DECOY_TOKEN = "ghp_decoyTokenForTests0123456789ABCDEF";
const ECHO_DECOY = "ghp_echoedDecoyToken9876543210ABCDEF";

async function seedCredential(fx: Fixture, credentialId: string, token: string): Promise<void> {
	await fx.credentials.modify(credentialId, async () => ({ type: "api_key", key: token }));
}

function readBundleTree(bundlePath: string): string {
	const chunks: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) chunks.push(readFileSync(full, "utf8"));
		}
	};
	walk(bundlePath);
	return chunks.join("\n");
}

describe("GitHub PR durable delivery (Plan 11 slice 11.2)", () => {
	it("persists the outbox entry before any remote work, with envelope and actor", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-outbox",
			milestoneId: "m-gh",
			runSuffix: "outbox",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-outbox",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		const transport = new MockGitHubPrTransport();

		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-outbox",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});

		expect(entry.status).toBe("queued");
		expect(entry.attempts).toBe(0);
		expect(entry.actor).toBe("tester");
		expect(entry.commandId).toBe("cmd-gh-enqueue-outbox");
		expect(entry.remoteIdentity).toBeUndefined();
		// Persist-before-send: no remote work happened.
		expect(transport.createCalls).toHaveLength(0);
		const stored = await fx.service.getRemoteDelivery(entry.outboxId);
		expect(stored).toMatchObject({ outboxId: entry.outboxId, status: "queued", attempts: 0 });

		// Same commandId with the identical payload replays the same entry.
		const replay = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-outbox",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		expect(replay.outboxId).toBe(entry.outboxId);

		// Same commandId with a different payload conflicts instead of forking.
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-enqueue-outbox",
				actor: "tester",
				receipt,
				...TARGET,
				headBranch: "delivery/other",
				credentialId: "github-test",
			}),
			"CommandConflictError",
		);

		// Missing envelope is refused before any state change.
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "",
				actor: "tester",
				receipt,
				...TARGET,
				credentialId: "github-test",
			}),
			"ValidationError",
			"commandId",
		);
	});

	it("refuses remote sends without scoped authorization, including expired one-off approval", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-auth",
			milestoneId: "m-gh",
			runSuffix: "auth",
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);

		// No approval at all: unauthorized is refused with an actionable reason.
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-enqueue-noauth",
				actor: "tester",
				receipt,
				...TARGET,
				credentialId: "github-test",
			}),
			"ScopeApprovalError",
			GITHUB_PR_DELIVERY_OPERATION,
		);

		// Approval for a different actor does not authorize this requester.
		await approveGitHubPr(fx, {
			projectId: "proj-gh-auth",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
			actor: "someone-else",
			commandId: "cmd-gh-pr-approval-other",
		});
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-enqueue-other",
				actor: "tester",
				receipt,
				...TARGET,
				credentialId: "github-test",
			}),
			"ScopeApprovalError",
			"different actor",
		);

		// An expired one-off approval no longer authorizes.
		await approveGitHubPr(fx, {
			projectId: "proj-gh-auth",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
			commandId: "cmd-gh-pr-approval-expired",
			expiresAt: new Date(Date.now() - 60_000).toISOString(),
		});
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-enqueue-expired",
				actor: "tester",
				receipt,
				...TARGET,
				credentialId: "github-test",
			}),
			"ScopeApprovalError",
			"expired",
		);

		// A live one-off approval authorizes exactly one scoped request.
		await approveGitHubPr(fx, {
			projectId: "proj-gh-auth",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
			commandId: "cmd-gh-pr-approval-live",
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
		});
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-live",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		expect(entry.status).toBe("queued");

		// The send path rechecks the gate: a different actor is refused at send time.
		const transport = new MockGitHubPrTransport();
		await expectErrorName(
			fx.service.attemptRemoteDelivery({
				commandId: "cmd-gh-attempt-intruder",
				actor: "intruder",
				outboxId: entry.outboxId,
				authToken: DECOY_TOKEN,
				transport,
			}),
			"ScopeApprovalError",
			"not authorized",
		);
		expect(transport.createCalls).toHaveLength(0);
	});

	it("enforces explicit repository and branch configuration", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-target",
			milestoneId: "m-gh",
			runSuffix: "target",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-target",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		const base = {
			service: fx.service,
			credentials: fx.credentials,
			actor: "tester",
			receipt,
			credentialId: "github-test",
		} as const;

		await expectErrorName(
			requestGitHubPrDelivery({ ...base, commandId: "cmd-gh-t1", ...TARGET, repository: "" }),
			"ValidationError",
			"repository",
		);
		await expectErrorName(
			requestGitHubPrDelivery({
				...base,
				commandId: "cmd-gh-t2",
				repository: "not-a-repo",
				baseBranch: "main",
				headBranch: "h",
			}),
			"ValidationError",
			"owner/name",
		);
		await expectErrorName(
			requestGitHubPrDelivery({
				...base,
				commandId: "cmd-gh-t3",
				repository: "octo/hello",
				baseBranch: "",
				headBranch: "h",
			}),
			"ValidationError",
			"baseBranch",
		);
		await expectErrorName(
			requestGitHubPrDelivery({
				...base,
				commandId: "cmd-gh-t4",
				repository: "octo/hello",
				baseBranch: "main",
				headBranch: "",
			}),
			"ValidationError",
			"headBranch",
		);
		await expectErrorName(
			requestGitHubPrDelivery({
				...base,
				commandId: "cmd-gh-t5",
				repository: "octo/hello",
				baseBranch: "main",
				headBranch: "main",
			}),
			"ValidationError",
			"differ",
		);
	});

	it("enforces the current candidate digest and refuses stale digests", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-digest",
			milestoneId: "m-gh",
			runSuffix: "digest",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-digest",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		const base = {
			service: fx.service,
			credentials: fx.credentials,
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		} as const;

		// An explicit digest that moved past the preparation is refused.
		await expectErrorName(
			requestGitHubPrDelivery({ ...base, commandId: "cmd-gh-d1", candidateTreeDigest: `stale-${digest}` }),
			"StaleEvidenceError",
			"does not match the prepared digest",
		);

		// A workspace directory whose digest drifted is refused.
		const driftedDir = join(fx.root, "candidate-drifted");
		mkdirSync(driftedDir, { recursive: true });
		writeFileSync(join(driftedDir, "file.txt"), "drifted content\n");
		await expectErrorName(
			requestGitHubPrDelivery({ ...base, commandId: "cmd-gh-d2", candidateWorkspaceDir: driftedDir }),
			"StaleEvidenceError",
			"does not match the prepared digest",
		);

		// No explicit digest pins the prepared (current) digest.
		const entry = await requestGitHubPrDelivery({ ...base, commandId: "cmd-gh-d3" });
		expect(entry.candidateDigest).toBe(digest);
	});

	it("refuses remote delivery for rejected (failed) preparations", async () => {
		const fx = await openFixture();
		const { receipt } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-rejected",
			milestoneId: "m-gh",
			runSuffix: "rejected",
		});
		await fx.service.recordDeliveryAcceptance({
			commandId: "cmd-gh-reject-acc",
			actor: "tester",
			receipt,
			reviewer: "ada",
			decision: "rejected",
			notes: "not ready",
		});
		expect((await fx.service.getDelivery(receipt))?.status).toBe("failed");
		await expectErrorName(
			requestGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-enqueue-rejected",
				actor: "tester",
				receipt,
				...TARGET,
				credentialId: "github-test",
			}),
			"ValidationError",
			"Rejected content is never shipped",
		);
	});

	it("opens a pull request and records the remote receipt", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-happy",
			milestoneId: "m-gh",
			runSuffix: "happy",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-happy",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-happy",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		const identity: RemotePrIdentity = { prNumber: 42, prUrl: "https://github.com/octo/hello/pull/42" };
		transport.createScript.push({ outcome: "created", identity });

		const sent = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-happy",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});

		expect(sent.status).toBe("requested");
		expect(sent.attempts).toBe(1);
		expect(sent.remoteIdentity).toEqual(identity);
		expect(transport.createCalls).toHaveLength(1);
		const call = transport.createCalls[0]!;
		expect(call.repository).toBe("octo/hello");
		expect(call.baseBranch).toBe("main");
		expect(call.headBranch).toBe("delivery/m-1");
		expect(call.authToken).toBe(DECOY_TOKEN);
		// Evidence-linked PR content carries the receipt, digests, and marker.
		expect(call.body).toContain(receipt);
		expect(call.body).toContain(digest);
		expect(call.body).toContain(buildGitHubPrMarker(receipt, entry.outboxId));

		// A resolved entry sends nothing further: repeat sends are no-ops.
		const again = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-happy-2",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(again.status).toBe("requested");
		expect(transport.createCalls).toHaveLength(1);
	});

	it("reconciles a timeout after a potential write by adopting the existing PR, never a blind second PR", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-timeout",
			milestoneId: "m-gh",
			runSuffix: "timeout",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-timeout",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-timeout",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		// The write landed remotely before the transport timed out: the PR
		// exists carrying this delivery's marker.
		const remoteIdentity: RemotePrIdentity = {
			prNumber: 77,
			prUrl: "https://github.com/octo/hello/pull/77",
		};
		transport.createScript.push({ throwMessage: "socket hang up after potential write" });

		const uncertain = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-timeout",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(uncertain.status).toBe("needs-reconciliation");
		expect(uncertain.attempts).toBe(1);
		expect(uncertain.lastError).toContain("may have been created");
		transport.remotePrs.push({
			repository: TARGET.repository,
			headBranch: TARGET.headBranch,
			body: `delivery body\n${buildGitHubPrMarker(receipt, entry.outboxId)}\n`,
			identity: remoteIdentity,
		});

		// A further send without reconciling is refused: never blind retry.
		await expectErrorName(
			sendGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-send-timeout-blind",
				actor: "tester",
				outboxId: entry.outboxId,
				credentialId: "github-test",
				transport,
			}),
			"ValidationError",
			"must be reconciled",
		);
		expect(transport.createCalls).toHaveLength(1);

		// Reconciliation queries by marker and adopts the existing PR.
		const reconciled = await reconcileGitHubPrDelivery({
			service: fx.service,
			commandId: "cmd-gh-reconcile-timeout",
			actor: "tester",
			outboxId: entry.outboxId,
			transport,
		});
		expect(reconciled.status).toBe("confirmed");
		expect(reconciled.remoteIdentity).toEqual(remoteIdentity);
		expect(transport.findCalls).toHaveLength(1);
		expect(transport.findCalls[0]!.marker).toBe(buildGitHubPrMarker(receipt, entry.outboxId));
		expect(transport.createCalls).toHaveLength(1);
	});

	it("re-arms the entry when reconciliation finds no remote record, then sends", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-rearm",
			milestoneId: "m-gh",
			runSuffix: "rearm",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-rearm",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-rearm",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		transport.createScript.push({ outcome: "server-error", message: "upstream 502" });

		const uncertain = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-rearm-1",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(uncertain.status).toBe("needs-reconciliation");

		// The remote holds nothing with this marker: the entry is re-armed
		// (a verified absence, not a blind retry).
		const rearmed = await reconcileGitHubPrDelivery({
			service: fx.service,
			commandId: "cmd-gh-reconcile-rearm",
			actor: "tester",
			outboxId: entry.outboxId,
			transport,
		});
		expect(rearmed.status).toBe("queued");
		expect(rearmed.lastError).toContain("nothing was written");

		const identity: RemotePrIdentity = { prNumber: 88, prUrl: "https://github.com/octo/hello/pull/88" };
		transport.createScript.push({ outcome: "created", identity });
		const sent = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-rearm-2",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(sent.status).toBe("requested");
		expect(sent.attempts).toBe(2);
		expect(transport.createCalls).toHaveLength(2);
	});

	it("honors rate-limit and retry bounds, pausing quota exhaustion instead of completing", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-ratelimit",
			milestoneId: "m-gh",
			runSuffix: "ratelimit",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-ratelimit",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-ratelimit",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		transport.createScript.push({ outcome: "rate-limited", retryAfterMs: 60_000, message: "slow down" });
		const identity: RemotePrIdentity = { prNumber: 91, prUrl: "https://github.com/octo/hello/pull/91" };
		transport.createScript.push({ outcome: "created", identity });

		const limited = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-limited-1",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(limited.status).toBe("queued");
		expect(limited.attempts).toBe(1);
		// Retry-After is honored as the advisory next attempt time.
		const waitMs = Date.parse(limited.nextRetryAt!) - Date.now();
		expect(waitMs).toBeGreaterThan(30_000);
		expect(waitMs).toBeLessThanOrEqual(60_000 + 5_000);

		const sent = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-limited-2",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(sent.status).toBe("requested");
		expect(sent.attempts).toBe(2);

		// Exhausting the retry bound on rate limits pauses instead of completing.
		const fx2 = await openFixture();
		const ready2 = await prepareReadyDelivery(fx2, {
			projectId: "proj-gh-quota",
			milestoneId: "m-gh",
			runSuffix: "quota",
		});
		await approveGitHubPr(fx2, {
			projectId: "proj-gh-quota",
			receipt: ready2.receipt,
			...TARGET,
			candidateDigest: ready2.digest,
			acceptedRevision: ready2.acceptedRevision,
		});
		await seedCredential(fx2, "github-test", DECOY_TOKEN);
		const entry2 = await requestGitHubPrDelivery({
			service: fx2.service,
			credentials: fx2.credentials,
			commandId: "cmd-gh-enqueue-quota",
			actor: "tester",
			receipt: ready2.receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport2 = new MockGitHubPrTransport();
		for (let i = 0; i < MAX_REMOTE_DELIVERY_ATTEMPTS; i++) {
			transport2.createScript.push({ outcome: "rate-limited", retryAfterMs: 1_000, message: "quota spent" });
		}
		let paused: DeliveryOutboxEntry | undefined;
		for (let i = 0; i < MAX_REMOTE_DELIVERY_ATTEMPTS; i++) {
			paused = await sendGitHubPrDelivery({
				service: fx2.service,
				credentials: fx2.credentials,
				commandId: `cmd-gh-send-quota-${i}`,
				actor: "tester",
				outboxId: entry2.outboxId,
				credentialId: "github-test",
				transport: transport2,
			});
		}
		expect(paused!.status).toBe("paused");
		expect(paused!.attempts).toBe(MAX_REMOTE_DELIVERY_ATTEMPTS);
		expect(paused!.lastError).toContain("Quota pause");
		expect(paused!.lastError).toContain("not completion");
		expect(transport2.createCalls).toHaveLength(MAX_REMOTE_DELIVERY_ATTEMPTS);

		// A paused entry refuses further sends until reconciled.
		await expectErrorName(
			sendGitHubPrDelivery({
				service: fx2.service,
				credentials: fx2.credentials,
				commandId: "cmd-gh-send-quota-extra",
				actor: "tester",
				outboxId: entry2.outboxId,
				credentialId: "github-test",
				transport: transport2,
			}),
			"ValidationError",
			"must be reconciled",
		);
		expect(transport2.createCalls).toHaveLength(MAX_REMOTE_DELIVERY_ATTEMPTS);

		// Reconciliation verifies absence and re-arms the paused entry.
		const rearmed = await reconcileGitHubPrDelivery({
			service: fx2.service,
			commandId: "cmd-gh-reconcile-quota",
			actor: "tester",
			outboxId: entry2.outboxId,
			transport: transport2,
		});
		expect(rearmed.status).toBe("queued");

		// Retry-After beyond the cap is clamped to the bound.
		transport2.createScript.push({ outcome: "rate-limited", retryAfterMs: 3_600_000, message: "slow down" });
		const clamped = await sendGitHubPrDelivery({
			service: fx2.service,
			credentials: fx2.credentials,
			commandId: "cmd-gh-send-quota-clamped",
			actor: "tester",
			outboxId: entry2.outboxId,
			credentialId: "github-test",
			transport: transport2,
		});
		expect(clamped.status).toBe("paused");
		const clampedWaitMs = Date.parse(clamped.nextRetryAt!) - Date.now();
		expect(clampedWaitMs).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS + 5_000);
	});

	it("reports revoked permission, missing credential, and quota pause as actionable, never completion", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-actionable",
			milestoneId: "m-gh",
			runSuffix: "actionable",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-actionable",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-actionable",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});

		// Missing credential: actionable refusal, no attempt consumed, still queued.
		const missing = await expectErrorName(
			sendGitHubPrDelivery({
				service: fx.service,
				credentials: fx.credentials,
				commandId: "cmd-gh-send-missing-cred",
				actor: "tester",
				outboxId: entry.outboxId,
				credentialId: "github-absent",
			}),
			"ValidationError",
			"Missing credential",
		);
		expect(missing.message).toContain("not completion");
		const untouched = (await fx.service.getRemoteDelivery(entry.outboxId))!;
		expect(untouched.status).toBe("queued");
		expect(untouched.attempts).toBe(0);

		// Revoked permission at the remote: terminal, with re-authorization guidance.
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const transport = new MockGitHubPrTransport();
		transport.createScript.push({ outcome: "auth-error", message: "Bad credentials (403)" });
		const refused = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-revoked",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(refused.status).toBe("failed");
		expect(refused.lastError).toContain("revoked");
		expect(refused.lastError).toContain("re-authorize");
	});

	it("keeps receipts and outbox state stable across service reopen", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-reopen",
			milestoneId: "m-gh",
			runSuffix: "reopen",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-reopen",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-reopen",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		const identity: RemotePrIdentity = { prNumber: 55, prUrl: "https://github.com/octo/hello/pull/55" };
		transport.createScript.push({ outcome: "created", identity });
		await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-reopen",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});

		fx.service.close();
		services.splice(services.indexOf(fx.service), 1);
		const reopened = await ProjectService.open(fx.dbPath);
		services.push(reopened);

		const stored = await reopened.getRemoteDelivery(entry.outboxId);
		expect(stored).toMatchObject({ outboxId: entry.outboxId, status: "requested", attempts: 1 });
		expect(stored?.remoteIdentity).toEqual(identity);
		const listed = await reopened.listRemoteDeliveries(receipt);
		expect(listed.map((e) => e.outboxId)).toContain(entry.outboxId);
		expect((await reopened.getDelivery(receipt))?.receipt).toBe(receipt);
	});

	it("never stores tokens in project context, artifacts, or the durable ledger", async () => {
		const fx = await openFixture();
		const { receipt, digest, acceptedRevision, bundlePath } = await prepareReadyDelivery(fx, {
			projectId: "proj-gh-tokens",
			milestoneId: "m-gh",
			runSuffix: "tokens",
		});
		await approveGitHubPr(fx, {
			projectId: "proj-gh-tokens",
			receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		await seedCredential(fx, "github-test", DECOY_TOKEN);
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-tokens",
			actor: "tester",
			receipt,
			...TARGET,
			credentialId: "github-test",
		});
		const transport = new MockGitHubPrTransport();
		// The remote echoes the token inside a failure message: persistence
		// must still redact it.
		transport.createScript.push({ outcome: "timeout", message: `socket reset while sending ${ECHO_DECOY}` });
		const uncertain = await sendGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-send-tokens",
			actor: "tester",
			outboxId: entry.outboxId,
			credentialId: "github-test",
			transport,
		});
		expect(uncertain.status).toBe("needs-reconciliation");

		// The token traveled on the wire (header equivalent) and into PR
		// content only as... nowhere: bodies never carry it.
		expect(transport.createCalls[0]!.authToken).toBe(DECOY_TOKEN);
		expect(transport.createCalls[0]!.body).not.toContain(DECOY_TOKEN);
		expect(transport.createCalls[0]!.title).not.toContain(DECOY_TOKEN);

		const persisted = JSON.stringify({
			entry: await fx.service.getRemoteDelivery(entry.outboxId),
			delivery: await fx.service.getDelivery(receipt),
			listed: await fx.service.listRemoteDeliveries(receipt),
		});
		expect(persisted).not.toContain(DECOY_TOKEN);
		expect(persisted).not.toContain(ECHO_DECOY);
		expect(persisted).toContain("[REDACTED]");
		expect(readBundleTree(bundlePath)).not.toContain(DECOY_TOKEN);

		// Project source context carries no credential material either.
		const project = await fx.service.getProject("proj-gh-tokens");
		expect(JSON.stringify(project)).not.toContain(DECOY_TOKEN);
	});
});

describe("GitHub PR HTTP transport protocol (mock HTTP only)", () => {
	interface RecordedRequest {
		url: string;
		method: string;
		headers: Record<string, string>;
		bodyJson: unknown;
	}
	function stubFetch(
		responder: (request: RecordedRequest) => {
			status: number;
			headers?: Record<string, string>;
			bodyJson: unknown;
		},
	): { fetchFn: GitHubFetchFn; requests: RecordedRequest[] } {
		const requests: RecordedRequest[] = [];
		const fetchFn: GitHubFetchFn = async (url, init) => {
			const parsed = JSON.parse(init.body ?? "null") as unknown;
			const request: RecordedRequest = { url, method: init.method, headers: init.headers, bodyJson: parsed };
			requests.push(request);
			const response = responder(request);
			const headerMap = new Map(Object.entries(response.headers ?? {}));
			return {
				status: response.status,
				headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
				json: async () => response.bodyJson as unknown,
				text: async () => JSON.stringify(response.bodyJson),
			};
		};
		return { fetchFn, requests };
	}

	const CREATE_INPUT = {
		repository: "octo/hello",
		baseBranch: "main",
		headBranch: "delivery/m-1",
		title: "Delivery m-gh for proj-gh (receipt abc123)",
		body: "evidence\n<!-- engineering-runtime-delivery receipt:abc123 outbox:out-1 -->",
		authToken: DECOY_TOKEN,
	};

	it("posts pull requests with the token in the header only, mapping outcomes by status", async () => {
		const { fetchFn, requests } = stubFetch(() => ({
			status: 201,
			bodyJson: { number: 7, html_url: "https://github.com/octo/hello/pull/7", head: { sha: "deadbee" } },
		}));
		const transport = createGitHubPrHttpTransport({ fetchFn });
		const outcome = await transport.createPullRequest(CREATE_INPUT);

		expect(outcome).toEqual({
			outcome: "created",
			identity: { prNumber: 7, prUrl: "https://github.com/octo/hello/pull/7", headSha: "deadbee" },
		});
		expect(requests).toHaveLength(1);
		const request = requests[0]!;
		expect(request.url).toBe("https://api.github.com/repos/octo/hello/pulls");
		expect(request.method).toBe("POST");
		expect(request.headers.authorization).toBe(`Bearer ${DECOY_TOKEN}`);
		expect(request.headers.accept).toContain("application/vnd.github+json");
		expect(request.bodyJson).toEqual({
			title: CREATE_INPUT.title,
			head: "delivery/m-1",
			base: "main",
			body: CREATE_INPUT.body,
		});
		// The token never enters PR content.
		expect(JSON.stringify(request.bodyJson)).not.toContain(DECOY_TOKEN);
	});

	it("adopts an existing pull request on duplicate responses instead of failing", async () => {
		const { fetchFn, requests } = stubFetch((request) => {
			if (request.method === "POST") {
				return { status: 422, bodyJson: { message: "Validation Failed: A pull request already exists" } };
			}
			return {
				status: 200,
				bodyJson: [
					{
						number: 9,
						html_url: "https://github.com/octo/hello/pull/9",
						head: { sha: "cafe01" },
						body: "evidence\n<!-- engineering-runtime-delivery receipt:abc123 outbox:out-1 -->",
					},
				],
			};
		});
		const transport = createGitHubPrHttpTransport({ fetchFn });
		const outcome = await transport.createPullRequest(CREATE_INPUT);
		expect(outcome).toEqual({
			outcome: "already-exists",
			identity: { prNumber: 9, prUrl: "https://github.com/octo/hello/pull/9", headSha: "cafe01" },
		});
		expect(requests.map((r) => r.method)).toEqual(["POST", "GET"]);
		expect(requests[1]!.url).toContain("/repos/octo/hello/pulls?");
		expect(requests[1]!.url).toContain("head=octo%3Adelivery%2Fm-1");
	});

	it("maps auth, missing-target, rate-limit, and server statuses to actionable outcomes", async () => {
		async function outcomeFor(
			status: number,
			bodyJson: unknown,
			headers?: Record<string, string>,
		): Promise<CreatePrTransportOutcome> {
			const { fetchFn } = stubFetch(() => ({ status, bodyJson, headers }));
			return createGitHubPrHttpTransport({ fetchFn }).createPullRequest(CREATE_INPUT);
		}
		expect((await outcomeFor(401, { message: "Bad credentials" })).outcome).toBe("auth-error");
		expect((await outcomeFor(403, { message: "Resource not accessible" })).outcome).toBe("auth-error");
		expect((await outcomeFor(404, { message: "Not Found" })).outcome).toBe("not-found");
		const limited = await outcomeFor(429, { message: "slow down" }, { "retry-after": "120" });
		expect(limited).toEqual({ outcome: "rate-limited", retryAfterMs: 120_000, message: "slow down" });
		const limitedSilent = await outcomeFor(429, { message: "slow down" });
		expect(limitedSilent).toEqual({ outcome: "rate-limited", retryAfterMs: undefined, message: "slow down" });
		expect((await outcomeFor(500, { message: "boom" })).outcome).toBe("server-error");
		expect((await outcomeFor(422, { message: "Validation Failed: base is required" })).outcome).toBe(
			"validation-error",
		);
	});

	it("queries open pull requests by head branch to resolve the delivery marker", async () => {
		const marker = buildGitHubPrMarker("abc123", "out-1");
		const { fetchFn, requests } = stubFetch(() => ({
			status: 200,
			bodyJson: [
				{ number: 3, html_url: "https://github.com/octo/hello/pull/3", head: { sha: "aa" }, body: "other work" },
				{
					number: 4,
					html_url: "https://github.com/octo/hello/pull/4",
					head: { sha: "bb" },
					body: `evidence\n${marker}`,
				},
			],
		}));
		const transport = createGitHubPrHttpTransport({ fetchFn });
		const found = await transport.findPullRequestByMarker({
			repository: "octo/hello",
			headBranch: "delivery/m-1",
			marker,
		});
		expect(found).toEqual({ prNumber: 4, prUrl: "https://github.com/octo/hello/pull/4", headSha: "bb" });
		expect(requests).toHaveLength(1);
		expect(requests[0]!.method).toBe("GET");

		const { fetchFn: emptyFetch } = stubFetch(() => ({ status: 200, bodyJson: [] }));
		const missing = await createGitHubPrHttpTransport({ fetchFn: emptyFetch }).findPullRequestByMarker({
			repository: "octo/hello",
			headBranch: "delivery/m-1",
			marker,
		});
		expect(missing).toBeUndefined();
	});
});

describe("GitHub delivery boundaries and units", () => {
	it("keeps provider-specific transport behind the CLI adapter: runtime never imports CLI", () => {
		const runtimeDir = join(__dirname, "..", "..", "..", "packages", "runtime", "src", "project");
		for (const file of ["delivery.ts", "store.ts", "service.ts", "migrations.ts", "index.ts"]) {
			const source = readFileSync(join(runtimeDir, file), "utf8");
			expect(source).not.toContain("apps/cli");
			expect(source).not.toMatch(/from ["']\.\.\/\.\.\/cli/);
		}
	});

	it("exposes no remote delivery controls on the browser route (CLI-only)", () => {
		const routes = readFileSync(join(__dirname, "..", "src", "project-server", "routes.ts"), "utf8");
		expect(routes).not.toMatch(/deliver/i);
		expect(routes).not.toMatch(/github-delivery/i);
	});

	it("contains no force-push, auto-complete, or release code paths in the adapter", () => {
		const adapter = readFileSync(join(__dirname, "..", "src", "integrations", "github-delivery.ts"), "utf8");
		expect(adapter).not.toMatch(/\bforce\b/i);
		expect(adapter).not.toMatch(/\bmerge\b/i);
		expect(adapter).not.toMatch(/\bdeploy\b/i);
		expect(adapter).not.toMatch(/force.push/i);
		expect(adapter).not.toMatch(/auto.?complete/i);
		expect(adapter).not.toMatch(/\/pulls\/\d+\/reviews/);
	});

	it("validates remote targets and builds deterministic digests, markers, and bodies", () => {
		expect(validateGitHubPrTarget({ ...TARGET })).toEqual(TARGET);
		expect(() => validateGitHubPrTarget({ repository: "no-slash", baseBranch: "b", headBranch: "h" })).toThrow(
			"owner/name",
		);
		expect(() => validateGitHubPrTarget({ repository: "o/r", baseBranch: "b", headBranch: "b" })).toThrow("differ");
		const auth = {
			projectId: "p",
			receipt: "r",
			repository: "o/n",
			baseBranch: "main",
			headBranch: "h",
			candidateDigest: "d",
		};
		expect(computeGitHubPrOperationDigest(auth)).toBe(computeGitHubPrOperationDigest(auth));
		expect(computeGitHubPrOperationDigest(auth)).toMatch(/^[0-9a-f]{64}$/);
		expect(computeGitHubPrOperationDigest({ ...auth, headBranch: "other" })).not.toBe(
			computeGitHubPrOperationDigest(auth),
		);
		expect(buildGitHubPrMarker("receipt-1", "outbox-1")).toContain("receipt:receipt-1");
		expect(buildGitHubPrMarker("receipt-1", "outbox-1")).toContain("outbox:outbox-1");
		const body = buildGitHubPrBody({
			receipt: "receipt-1",
			projectId: "p",
			milestoneId: "m",
			acceptedRevision: 2,
			candidateDigest: "digest-9",
			bundleHash: "bundle-8",
			limitations: ["known gap"],
			repository: "o/n",
			baseBranch: "main",
			headBranch: "h",
			outboxId: "outbox-1",
		});
		expect(body).toContain("receipt-1");
		expect(body).toContain("digest-9");
		expect(body).toContain("known gap");
		expect(body).toContain(buildGitHubPrMarker("receipt-1", "outbox-1"));
		expect(buildGitHubPrTitle({ projectId: "p", milestoneId: "m", receipt: "receipt-1" })).toContain("receipt-");
	});

	it("uses a real candidate workspace digest in the delivery flow", async () => {
		const fx = await openFixture();
		const dir = join(fx.root, "candidate-git");
		mkdirSync(dir, { recursive: true });
		git(dir, "init", "-q", "-b", "main");
		git(dir, "config", "user.email", "test@local");
		git(dir, "config", "user.name", "test");
		writeFileSync(join(dir, "ship.txt"), "candidate content\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "base");
		writeFileSync(join(dir, "ship.txt"), "candidate content\nuncommitted follow-up\n");
		const { acceptedRevision } = await setupAcceptedProject(fx, "proj-gh-git", [
			{ id: "m-gh", title: "git milestone", criteria: [criterion("c-git")] },
		]);
		const digest = computeWorkspaceTreeDigest(dir);
		await recordPassingRun(
			fx,
			{
				projectId: "proj-gh-git",
				milestoneId: "m-gh",
				criterionId: "c-git",
				acceptedRevision,
				digest,
				stdout: "git evidence",
			},
			"gitws",
		);
		await approveExportScope(fx, {
			projectId: "proj-gh-git",
			milestoneId: "m-gh",
			acceptedRevision,
			digest,
			criteria: [{ id: "c-git", version: 1 }],
		});
		const prepared = await fx.service.prepareLocalDelivery({
			commandId: "cmd-gh-prep-git",
			actor: "tester",
			projectId: "proj-gh-git",
			milestoneId: "m-gh",
			candidateWorkspaceDir: dir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		const diffText = readFileSync(join(prepared.bundlePath, "candidate.diff"), "utf8");
		expect(existsSync(prepared.bundlePath)).toBe(true);
		expect(diffText).toContain("candidate content");
		await approveGitHubPr(fx, {
			projectId: "proj-gh-git",
			receipt: prepared.receipt,
			...TARGET,
			candidateDigest: digest,
			acceptedRevision,
		});
		const entry = await requestGitHubPrDelivery({
			service: fx.service,
			credentials: fx.credentials,
			commandId: "cmd-gh-enqueue-git",
			actor: "tester",
			receipt: prepared.receipt,
			...TARGET,
			credentialId: "github-test",
			candidateWorkspaceDir: dir,
		});
		expect(entry.candidateDigest).toBe(digest);
	});
});
