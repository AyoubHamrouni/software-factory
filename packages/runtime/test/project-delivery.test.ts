import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../src/artifact-store.ts";
import {
	computeBundleHash,
	computeDeliveryOperationDigest,
	computeDeliveryReceipt,
	MissingEvidenceError,
	redactSecretsText,
	ScopeApprovalError,
	StaleEvidenceError,
	UnsatisfiedEvidenceError,
} from "../src/project/delivery.ts";
import { ProjectService } from "../src/project/service.ts";
import { CommandConflictError } from "../src/project/store.ts";
import type { Criterion } from "../src/project/types.ts";
import { computeWorkspaceTreeDigest } from "../src/verification/runner.ts";
import type { VerificationRun } from "../src/verification/types.ts";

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
	const root = mkdtempSync(join(tmpdir(), "project-delivery-test-"));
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
		commandId: `cmd-deliver-create-${projectId}`,
		expectedRevision: null,
		actor: "tester",
		input: { id: projectId, objective: `delivery test ${projectId}` },
	});
	let current = (await service.getProject(projectId))!;
	const propRes = await service.proposeRevision({
		commandId: `cmd-deliver-prop-${projectId}`,
		expectedRevision: current.aggregateRevision,
		actor: "tester",
		projectId,
		input: {
			basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
			rationale: "initial delivery scope",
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
	void propRes;
	current = (await service.getProject(projectId))!;
	await service.acceptRevision({
		commandId: `cmd-deliver-accept-${projectId}`,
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
		criterionVersion: number;
		acceptedRevision: number;
		digest: string;
		stdout: string;
		stderr?: string;
	},
): Promise<VerificationRun> {
	const stdoutRef = fx.artifacts.putText(opts.stdout);
	const stderrRef = opts.stderr !== undefined ? fx.artifacts.putText(opts.stderr) : null;
	const now = new Date().toISOString();
	const run: VerificationRun = {
		runId: `run-${opts.criterionId}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
		request: {
			projectId: opts.projectId,
			milestoneId: opts.milestoneId,
			taskId: "task-deliver",
			attempt: 1,
			acceptedPlanRevision: opts.acceptedRevision,
			criterionId: opts.criterionId,
			criterionVersion: opts.criterionVersion,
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
		stderrArtifactHash: stderrRef ? stderrRef.sha256 : null,
		candidateDigestBefore: opts.digest,
		candidateDigestAfter: opts.digest,
		startedAt: now,
		completedAt: now,
		producerIdentity: "host:supervised-process",
	};
	await fx.service.recordVerificationRun(run);
	return run;
}

async function approveDeliveryScope(
	fx: Fixture,
	opts: {
		projectId: string;
		milestoneId: string;
		acceptedRevision: number;
		digest: string;
		criteria: Array<{ id: string; version: number }>;
		actor?: string;
		commandId?: string;
		limitations?: string[];
	},
): Promise<void> {
	const project = (await fx.service.getProject(opts.projectId))!;
	await fx.service.recordApproval({
		commandId: opts.commandId ?? `cmd-deliver-approval-${opts.projectId}-${opts.milestoneId}`,
		expectedRevision: project.aggregateRevision,
		actor: opts.actor ?? "tester",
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

/** Candidate workspace backed by a real git repo with one uncommitted change. */
function makeGitCandidate(root: string, name: string): { dir: string; changedLine: string } {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "test@local");
	git(dir, "config", "user.name", "test");
	writeFileSync(join(dir, "ship.txt"), "base content line one\n");
	writeFileSync(join(dir, "notes.txt"), "ordinary project notes\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "base");
	const changedLine = "shipped feature acts as specified";
	writeFileSync(join(dir, "ship.txt"), `base content line one\n${changedLine}\n`);
	return { dir, changedLine };
}

function readBundleText(bundlePath: string): string {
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

describe("Local delivery package (Plan 11 slice 11.1)", () => {
	it("exports a review bundle and manifest from actual artifacts", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-happy";
		const milestoneId = "m-ship";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{
				id: milestoneId,
				title: "ship milestone",
				criteria: [criterion("c-auto"), criterion("c-look", "inspection")],
			},
		]);
		const { dir: candidateDir, changedLine } = makeGitCandidate(fx.root, "candidate");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		const logText = "All 12 automated checks passed in 340ms";
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-auto",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: logText,
		});
		await fx.service.recordHumanReview({
			projectId,
			milestoneId,
			criterionId: "c-look",
			reviewer: "ada",
			decision: "approved",
			notes: "layout matches spec",
			candidateTreeDigest: digest,
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [
				{ id: "c-auto", version: 1 },
				{ id: "c-look", version: 1 },
			],
			limitations: ["load testing deferred"],
		});

		const result = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-happy",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
			limitations: ["load testing deferred"],
		});

		expect(result.receipt).toBe(
			computeDeliveryReceipt({
				projectId,
				milestoneId,
				acceptedRevision,
				candidateDigest: digest,
				criteria: [
					{ id: "c-auto", version: 1 },
					{ id: "c-look", version: 1 },
				],
				limitations: ["load testing deferred"],
			}),
		);
		expect(result.package.status).toBe("prepared");
		expect(result.package.reviewDecision).toBeNull();
		expect(existsSync(result.bundlePath)).toBe(true);

		const manifestRaw = readFileSync(join(result.bundlePath, "manifest.json"), "utf8");
		const manifest = JSON.parse(manifestRaw);
		expect(manifest.receipt).toBe(result.receipt);
		expect(manifest.acceptedRevision).toBe(acceptedRevision);
		expect(manifest.candidateDigest).toBe(digest);
		expect(manifest.limitations).toContain("load testing deferred");
		expect(manifest.acceptance).toBeNull();

		// Bundle hash matches the manifest over the actual files on disk.
		expect(manifest.bundleHash).toBe(computeBundleHash(manifest.files));
		for (const file of manifest.files) {
			const bytes = readFileSync(join(result.bundlePath, file.path));
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
		}

		// Actual artifacts: the real git diff line and the real verification log.
		const diffText = readFileSync(join(result.bundlePath, "candidate.diff"), "utf8");
		expect(diffText).toContain(changedLine);
		const autoLog = readFileSync(join(result.bundlePath, "logs", "c-auto.stdout.log"), "utf8");
		expect(autoLog).toContain(logText);
		const assessment = JSON.parse(readFileSync(join(result.bundlePath, "assessment.json"), "utf8"));
		expect(assessment.overallStatus).toBe("satisfied");
	});

	it("refuses export when evidence is missing, with an actionable reason", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-missing";
		const milestoneId = "m-empty";
		await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "empty milestone", criteria: [criterion("c-miss")] },
		]);
		const candidateDir = join(fx.root, "candidate-missing");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "some work\n");

		await expect(
			fx.service.prepareLocalDelivery({
				commandId: "cmd-deliver-missing",
				actor: "tester",
				projectId,
				milestoneId,
				candidateWorkspaceDir: candidateDir,
				artifactStore: fx.artifacts,
				exportRoot: fx.exportRoot,
			}),
		).rejects.toBeInstanceOf(MissingEvidenceError);
	});

	it("refuses stale evidence when the accepted revision advanced", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-rev";
		const milestoneId = "m-rev";
		const first = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "rev milestone", criteria: [criterion("c-rev")] },
		]);
		const candidateDir = join(fx.root, "candidate-rev");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "candidate work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-rev",
			criterionVersion: 1,
			acceptedRevision: first.acceptedRevision,
			digest,
			stdout: "revidence at first revision",
		});

		// Advance the accepted plan revision with a reviewed scope change.
		let current = (await fx.service.getProject(projectId))!;
		await fx.service.proposeRevision({
			commandId: "cmd-deliver-rev-prop2",
			expectedRevision: current.aggregateRevision,
			actor: "tester",
			projectId,
			input: {
				basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
				rationale: "add follow-up milestone",
				proposedDelta: {
					milestones: [
						{
							id: "m-follow",
							title: "follow-up",
							acceptedScopeRevision: 0,
							lifecycle: "draft",
							dependencies: [],
							criteria: [criterion("c-follow")],
						},
					],
				},
			},
		});
		current = (await fx.service.getProject(projectId))!;
		await fx.service.acceptRevision({
			commandId: "cmd-deliver-rev-acc2",
			expectedRevision: current.aggregateRevision,
			actor: "tester",
			projectId,
			proposalId: Object.keys(current.proposals).find((id) => current.proposals[id]!.status === "proposed")!,
		});

		const attempt = fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-rev",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		await expect(attempt).rejects.toBeInstanceOf(StaleEvidenceError);
		await expect(attempt).rejects.toMatchObject({ staleKind: "revision-advanced" });
	});

	it("refuses stale evidence when a criterion version changed", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-crit";
		const milestoneId = "m-crit";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "criterion milestone", criteria: [criterion("c-shift")] },
		]);
		const candidateDir = join(fx.root, "candidate-crit");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "candidate work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);

		// Reviewed revision bumps the criterion to v2. A verification run
		// recorded against the CURRENT revision but the SUPERSEDED criterion
		// version must still refuse as criterion-changed (the statement the
		// evidence verified is no longer the bar).
		let current = (await fx.service.getProject(projectId))!;
		await fx.service.proposeRevision({
			commandId: "cmd-deliver-crit-prop2",
			expectedRevision: current.aggregateRevision,
			actor: "tester",
			projectId,
			input: {
				basedOnAcceptedPlanRevision: current.acceptedPlanRevision,
				rationale: "tighten criterion",
				proposedDelta: {
					criteria: [{ ...criterion("c-shift"), version: 2, statement: "criterion c-shift holds strictly" }],
				},
			},
		});
		current = (await fx.service.getProject(projectId))!;
		await fx.service.acceptRevision({
			commandId: "cmd-deliver-crit-acc2",
			expectedRevision: current.aggregateRevision,
			actor: "tester",
			projectId,
			proposalId: Object.keys(current.proposals).find((id) => current.proposals[id]!.status === "proposed")!,
		});
		current = (await fx.service.getProject(projectId))!;
		expect(current.milestones[milestoneId]!.criteria[0]!.version).toBe(2);
		const stdoutRef = fx.artifacts.putText("evidence against superseded v1 wording");
		const now = new Date().toISOString();
		await fx.service.recordVerificationRun({
			runId: "run-crit-superseded-version",
			request: {
				projectId,
				milestoneId,
				taskId: "task-deliver",
				attempt: 1,
				acceptedPlanRevision: current.acceptedPlanRevision,
				criterionId: "c-shift",
				criterionVersion: 1,
				candidateTreeDigest: digest,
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
			candidateDigestBefore: digest,
			candidateDigestAfter: digest,
			startedAt: now,
			completedAt: now,
			producerIdentity: "host:supervised-process",
		});
		void acceptedRevision;

		const attempt = fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-crit",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		await expect(attempt).rejects.toBeInstanceOf(StaleEvidenceError);
		await expect(attempt).rejects.toMatchObject({ staleKind: "criterion-changed" });
	});

	it("refuses stale evidence when the candidate digest drifted", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-digest";
		const milestoneId = "m-digest";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "digest milestone", criteria: [criterion("c-drift")] },
		]);
		const candidateDir = join(fx.root, "candidate-drift");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "original candidate\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-drift",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "evidence at original digest",
		});
		// Candidate changed after verification: content hash recheck must refuse.
		writeFileSync(join(candidateDir, "file.txt"), "original candidate\nunverified late edit\n");

		const attempt = fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-drift",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		await expect(attempt).rejects.toBeInstanceOf(StaleEvidenceError);
		await expect(attempt).rejects.toMatchObject({ staleKind: "digest-drifted" });
	});

	it("records preparation and acceptance as separate records", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-sep";
		const milestoneId = "m-sep";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "separate milestone", criteria: [criterion("c-sep")] },
		]);
		const candidateDir = join(fx.root, "candidate-sep");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "separate work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-sep",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "separate evidence",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [{ id: "c-sep", version: 1 }],
		});

		const prepared = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-sep-prep",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		expect(prepared.package.status).toBe("prepared");
		expect(prepared.package.reviewDecision).toBeNull();

		const before = (await fx.service.getDelivery(prepared.receipt))!;
		expect(before.reviewDecision).toBeNull();

		const accepted = await fx.service.recordDeliveryAcceptance({
			commandId: "cmd-deliver-sep-acc",
			actor: "tester",
			receipt: prepared.receipt,
			reviewer: "ada",
			decision: "approved",
			notes: "bundle reviewed against acceptance bar",
		});
		expect(accepted.receipt).toBe(prepared.receipt);
		expect(accepted.reviewDecision).toMatchObject({ reviewer: "ada", decision: "approved" });
		// Preparation record is untouched by the separate acceptance record.
		expect(accepted.preparation.commandId).toBe("cmd-deliver-sep-prep");
		expect(accepted.status).toBe("prepared");
		expect(existsSync(join(prepared.bundlePath, "review-decision.json"))).toBe(true);

		// Bundle hash still matches the manifest after acceptance was recorded.
		const manifest = JSON.parse(readFileSync(join(prepared.bundlePath, "manifest.json"), "utf8"));
		expect(manifest.bundleHash).toBe(computeBundleHash(manifest.files));
		expect(manifest.acceptance).toMatchObject({ reviewer: "ada", decision: "approved" });
	});

	it("returns the same receipt for repeated exports of the same request", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-repeat";
		const milestoneId = "m-repeat";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "repeat milestone", criteria: [criterion("c-rep")] },
		]);
		const candidateDir = join(fx.root, "candidate-repeat");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "repeat work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-rep",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "repeat evidence",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [{ id: "c-rep", version: 1 }],
		});

		const base = {
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		};
		const first = await fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-rep-1" });
		const second = await fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-rep-2" });
		expect(second.receipt).toBe(first.receipt);
		expect(second.bundlePath).toBe(first.bundlePath);

		// Same commandId with the identical payload replays the original result.
		const replay = await fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-rep-1" });
		expect(replay.receipt).toBe(first.receipt);

		// Same commandId with a different payload conflicts instead of forking.
		await expect(
			fx.service.prepareLocalDelivery({
				...base,
				commandId: "cmd-deliver-rep-1",
				limitations: ["changed payload"],
			}),
		).rejects.toBeInstanceOf(CommandConflictError);
	});

	it("keeps the receipt stable across service reopen", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-reopen";
		const milestoneId = "m-reopen";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "reopen milestone", criteria: [criterion("c-reo")] },
		]);
		const candidateDir = join(fx.root, "candidate-reopen");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "reopen work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-reo",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "reopen evidence",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [{ id: "c-reo", version: 1 }],
		});
		const first = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-reopen-1",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});

		fx.service.close();
		services.splice(services.indexOf(fx.service), 1);
		const reopened = await ProjectService.open(fx.dbPath);
		services.push(reopened);

		const stored = await reopened.getDelivery(first.receipt);
		expect(stored?.receipt).toBe(first.receipt);
		expect(stored?.bundleHash).toBe(first.package.bundleHash);

		const again = await reopened.prepareLocalDelivery({
			commandId: "cmd-deliver-reopen-2",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		expect(again.receipt).toBe(first.receipt);
	});

	it("never includes secrets in the exported bundle", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-secrets";
		const milestoneId = "m-sec";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "secrets milestone", criteria: [criterion("c-sec")] },
		]);
		const decoys = [
			"AKIAIOSFODNN7EXAMPLE",
			"sk-test-abcdefgh12345678ABCDEFGH",
			"ghp_abcdefghijklmnopqrstuvwx1234567890ABCD",
			["xoxb", "123456789012", "abcdefghijklmnopqrstuvwx"].join("-"),
		];
		const candidateDir = join(fx.root, "candidate-sec");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(
			join(candidateDir, "config.txt"),
			`legit setting = enabled\naws_access_key_id = ${decoys[0]}\napi_key: ${decoys[1]}\n`,
		);
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-sec",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: `checks green\ntoken ${decoys[2]}\nreport ${decoys[3]}\npassword = SuperHunter2!\n`,
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [{ id: "c-sec", version: 1 }],
		});

		const result = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-sec",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});

		const bundleText = readBundleText(result.bundlePath);
		for (const decoy of [...decoys, "SuperHunter2!"]) {
			expect(bundleText).not.toContain(decoy);
		}
		// Legitimate content survives redaction; redaction markers show work happened.
		expect(bundleText).toContain("legit setting = enabled");
		expect(bundleText).toContain("checks green");
		expect(bundleText).toContain("[REDACTED]");
	});

	it("excludes unrelated source data and other milestones' artifacts", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-scope";
		const milestoneA = "m-scope-a";
		const milestoneB = "m-scope-b";
		const unrelatedSourceMarker = "unrelated-source-marker-XYZ-9917";
		const milestoneBMarker = "milestone-b-private-log-marker-4412";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneA, title: "scoped milestone", criteria: [criterion("c-a")] },
			{ id: milestoneB, title: "other milestone", criteria: [criterion("c-b")] },
		]);

		let current = (await fx.service.getProject(projectId))!;
		await fx.service.recordSourceReference({
			commandId: "cmd-deliver-scope-src",
			expectedRevision: current.aggregateRevision,
			actor: "tester",
			projectId,
			input: {
				uri: "source:unrelated",
				content: `background research ${unrelatedSourceMarker}`,
				provenance: "user-supplied",
				accessScope: "project-local",
			},
			artifactStore: fx.artifacts,
		});
		current = (await fx.service.getProject(projectId))!;

		const candidateDir = join(fx.root, "candidate-scope");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "scoped work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId: milestoneA,
			criterionId: "c-a",
			criterionVersion: 1,
			acceptedRevision: current.acceptedPlanRevision,
			digest,
			stdout: "milestone A evidence",
		});
		await recordPassingRun(fx, {
			projectId,
			milestoneId: milestoneB,
			criterionId: "c-b",
			criterionVersion: 1,
			acceptedRevision: current.acceptedPlanRevision,
			digest,
			stdout: `milestone B evidence ${milestoneBMarker}`,
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId: milestoneA,
			acceptedRevision: current.acceptedPlanRevision,
			digest,
			criteria: [{ id: "c-a", version: 1 }],
		});

		const result = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-scope",
			actor: "tester",
			projectId,
			milestoneId: milestoneA,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});

		const bundleText = readBundleText(result.bundlePath);
		expect(bundleText).toContain("milestone A evidence");
		expect(bundleText).not.toContain(unrelatedSourceMarker);
		expect(bundleText).not.toContain(milestoneBMarker);
		// The unrelated source revision bump did not move the accepted revision under test.
		expect(acceptedRevision).toBe(current.acceptedPlanRevision);
	});

	it("rechecks scope approval before export and refuses unapproved scope", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-approval";
		const milestoneId = "m-appr";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "approval milestone", criteria: [criterion("c-appr")] },
		]);
		const candidateDir = join(fx.root, "candidate-appr");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "approval work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		const criteria = [{ id: "c-appr", version: 1 }];
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-appr",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "approval evidence",
		});
		const base = {
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		};

		// No approval recorded: refused with an actionable reason naming the digest.
		const refused = fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-appr-none" });
		await expect(refused).rejects.toBeInstanceOf(ScopeApprovalError);
		await expect(refused).rejects.toThrow(
			computeDeliveryOperationDigest({
				projectId,
				milestoneId,
				acceptedRevision,
				candidateDigest: digest,
				criteria,
			}),
		);

		// Approval for a different actor does not authorize this exporter.
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria,
			actor: "someone-else",
			commandId: "cmd-deliver-appr-other",
		});
		await expect(
			fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-appr-other-attempt" }),
		).rejects.toBeInstanceOf(ScopeApprovalError);

		// Bound approval for the exporting actor authorizes the export.
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria,
			commandId: "cmd-deliver-appr-tester",
		});
		const result = await fx.service.prepareLocalDelivery({ ...base, commandId: "cmd-deliver-appr-ok" });
		expect(result.receipt).toBe(
			computeDeliveryReceipt({ projectId, milestoneId, acceptedRevision, candidateDigest: digest, criteria }),
		);
	});

	it("refuses export when the latest check failed instead of passing", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-failed";
		const milestoneId = "m-fail";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "failed milestone", criteria: [criterion("c-fail")] },
		]);
		const candidateDir = join(fx.root, "candidate-fail");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "failing work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		const stdoutRef = fx.artifacts.putText("1 failing assertion");
		const now = new Date().toISOString();
		await fx.service.recordVerificationRun({
			runId: "run-failed-check",
			request: {
				projectId,
				milestoneId,
				taskId: "task-deliver",
				attempt: 1,
				acceptedPlanRevision: acceptedRevision,
				criterionId: "c-fail",
				criterionVersion: 1,
				candidateTreeDigest: digest,
				verifierDigest: "test-verifier-digest",
				command: "node",
				args: ["-e", "process.exit(1)"],
				workingDirectory: "",
				environmentDescriptor: {},
				timeoutMs: 1000,
				authority: "policy:local",
			},
			status: "failed",
			exitCode: 1,
			signal: null,
			stdoutArtifactHash: stdoutRef.sha256,
			stderrArtifactHash: null,
			candidateDigestBefore: digest,
			candidateDigestAfter: digest,
			startedAt: now,
			completedAt: now,
			producerIdentity: "host:supervised-process",
		});

		await expect(
			fx.service.prepareLocalDelivery({
				commandId: "cmd-deliver-fail",
				actor: "tester",
				projectId,
				milestoneId,
				candidateWorkspaceDir: candidateDir,
				artifactStore: fx.artifacts,
				exportRoot: fx.exportRoot,
			}),
		).rejects.toBeInstanceOf(UnsatisfiedEvidenceError);
	});

	it("maps a rejected delivery acceptance to failed while approved stays prepared", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-reject";
		const milestoneId = "m-reject";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "reject milestone", criteria: [criterion("c-rej")] },
		]);
		const candidateDir = join(fx.root, "candidate-reject");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "reject work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-rej",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "reject evidence",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria: [{ id: "c-rej", version: 1 }],
		});
		const prepared = await fx.service.prepareLocalDelivery({
			commandId: "cmd-deliver-rej-prep",
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		});
		expect(prepared.package.status).toBe("prepared");

		const rejected = await fx.service.recordDeliveryAcceptance({
			commandId: "cmd-deliver-rej-acc",
			actor: "tester",
			receipt: prepared.receipt,
			reviewer: "ada",
			decision: "rejected",
			notes: "evidence bar not met for edge cases",
		});
		// A rejected review is a terminal owner refusal, not an uncertain
		// effect: the package maps to failed (needs-reconciliation is
		// reserved for uncertain remote effects in 11.2).
		expect(rejected.status).toBe("failed");
		expect(rejected.reviewDecision).toMatchObject({ reviewer: "ada", decision: "rejected" });
		// Preparation is untouched; the bundle hash still matches the manifest.
		expect(rejected.preparation.commandId).toBe("cmd-deliver-rej-prep");
		const manifest = JSON.parse(readFileSync(join(prepared.bundlePath, "manifest.json"), "utf8"));
		expect(manifest.bundleHash).toBe(computeBundleHash(manifest.files));
		expect(manifest.acceptance).toMatchObject({ reviewer: "ada", decision: "rejected" });
		// The mapping is durable across reads.
		const reread = await fx.service.getDelivery(prepared.receipt);
		expect(reread?.status).toBe("failed");
	});

	it("binds limitations into the receipt so different limitations yield different receipts", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-limits";
		const milestoneId = "m-limits";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "limits milestone", criteria: [criterion("c-lim")] },
		]);
		const candidateDir = join(fx.root, "candidate-limits");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "limits work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		const criteria = [{ id: "c-lim", version: 1 }];
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-lim",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "limits evidence",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria,
			limitations: ["alpha scope"],
			commandId: "cmd-deliver-lim-appr-alpha",
		});
		await approveDeliveryScope(fx, {
			projectId,
			milestoneId,
			acceptedRevision,
			digest,
			criteria,
			limitations: ["beta scope"],
			commandId: "cmd-deliver-lim-appr-beta",
		});
		const base = {
			actor: "tester",
			projectId,
			milestoneId,
			candidateWorkspaceDir: candidateDir,
			artifactStore: fx.artifacts,
			exportRoot: fx.exportRoot,
		};
		const first = await fx.service.prepareLocalDelivery({
			...base,
			commandId: "cmd-deliver-lim-1",
			limitations: ["alpha scope"],
		});
		const second = await fx.service.prepareLocalDelivery({
			...base,
			commandId: "cmd-deliver-lim-2",
			limitations: ["beta scope"],
		});
		// Limitations are bundle content: different limitations are different
		// deliveries with different receipts (no fail-closed collision).
		expect(second.receipt).not.toBe(first.receipt);
		expect(second.package.status).toBe("prepared");
		expect(second.receipt).toBe(
			computeDeliveryReceipt({
				projectId,
				milestoneId,
				acceptedRevision,
				candidateDigest: digest,
				criteria,
				limitations: ["beta scope"],
			}),
		);
		// Repeating the same limitations returns the same receipt.
		const repeat = await fx.service.prepareLocalDelivery({
			...base,
			commandId: "cmd-deliver-lim-3",
			limitations: ["alpha scope"],
		});
		expect(repeat.receipt).toBe(first.receipt);
	});

	it("refuses export when the scope approval binds different limitations", async () => {
		const fx = await openFixture();
		const projectId = "proj-deliver-lim-appr";
		const milestoneId = "m-lim-appr";
		const { acceptedRevision } = await setupAcceptedProject(fx, projectId, [
			{ id: milestoneId, title: "limit approval milestone", criteria: [criterion("c-lap")] },
		]);
		const candidateDir = join(fx.root, "candidate-lim-appr");
		mkdirSync(candidateDir, { recursive: true });
		writeFileSync(join(candidateDir, "file.txt"), "limit approval work\n");
		const digest = computeWorkspaceTreeDigest(candidateDir);
		const criteria = [{ id: "c-lap", version: 1 }];
		await recordPassingRun(fx, {
			projectId,
			milestoneId,
			criterionId: "c-lap",
			criterionVersion: 1,
			acceptedRevision,
			digest,
			stdout: "limit approval evidence",
		});
		// Approval binds no limitations; exporting with limitations changes
		// the approved content, so the approval must not authorize it.
		await approveDeliveryScope(fx, { projectId, milestoneId, acceptedRevision, digest, criteria });
		await expect(
			fx.service.prepareLocalDelivery({
				commandId: "cmd-deliver-lim-appr-1",
				actor: "tester",
				projectId,
				milestoneId,
				candidateWorkspaceDir: candidateDir,
				artifactStore: fx.artifacts,
				exportRoot: fx.exportRoot,
				limitations: ["extra caveat"],
			}),
		).rejects.toBeInstanceOf(ScopeApprovalError);
	});
});

describe("delivery redaction and hashing units", () => {
	it("redacts credential-looking values while keeping ordinary text", () => {
		const input = [
			"aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
			"token: sk-test-abcdefgh12345678ABCDEFGH",
			"password = hunter2-secret",
			"ordinary configuration line",
		].join("\n");
		const redacted = redactSecretsText(input);
		expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(redacted).not.toContain("sk-test-abcdefgh12345678ABCDEFGH");
		expect(redacted).not.toContain("hunter2-secret");
		expect(redacted).toContain("ordinary configuration line");
		expect(redacted).toContain("[REDACTED]");
	});

	it("computes deterministic receipts and bundle hashes", () => {
		const binding = {
			projectId: "p",
			milestoneId: "m",
			acceptedRevision: 3,
			candidateDigest: "abc123",
			criteria: [
				{ id: "c-2", version: 1 },
				{ id: "c-1", version: 2 },
			],
		};
		expect(computeDeliveryReceipt(binding)).toBe(computeDeliveryReceipt(binding));
		expect(computeDeliveryOperationDigest(binding)).toBe(computeDeliveryOperationDigest(binding));
		expect(computeBundleHash([])).toMatch(/^[0-9a-f]{64}$/);
	});

	it("binds redacted limitations into receipts and operation digests", () => {
		const base = {
			projectId: "p",
			milestoneId: "m",
			acceptedRevision: 3,
			candidateDigest: "abc123",
			criteria: [{ id: "c-1", version: 1 }],
		};
		const withLimits = { ...base, limitations: ["load testing deferred"] };
		// Limitations change the binding: different content, different receipt.
		expect(computeDeliveryReceipt(withLimits)).not.toBe(computeDeliveryReceipt(base));
		expect(computeDeliveryOperationDigest(withLimits)).not.toBe(computeDeliveryOperationDigest(base));
		// Order-insensitive: the same set in any order binds identically.
		expect(computeDeliveryReceipt({ ...base, limitations: ["b note", "a note"] })).toBe(
			computeDeliveryReceipt({ ...base, limitations: ["a note", "b note"] }),
		);
		// Binding covers redacted text, so raw secrets never perturb digests.
		const rawSecret = "api_key: sk-test-abcdefgh12345678ABCDEFGH";
		expect(computeDeliveryReceipt({ ...base, limitations: [rawSecret] })).toBe(
			computeDeliveryReceipt({ ...base, limitations: [redactSecretsText(rawSecret)] }),
		);
	});
});
