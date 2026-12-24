import { describe, expect, it } from "vitest";
import {
	type AttemptOutcomeLedgerEntry,
	ComparableOutcomeLedger,
	checkEligibility,
	computeWilsonScoreInterval,
	DriftMonitor,
	type ExecutorCapabilityProfile,
	ExecutorCapabilityRegistry,
	GovernedLearningManager,
	MeasuredRouter,
	TaskClassifier,
	type TaskRequirements,
} from "../src/index.ts";

describe("Plan 27 — Measured Executor Routing and Governed Learning", () => {
	const baseProfile: ExecutorCapabilityProfile = {
		executorId: "claude-3-7-sonnet-runner",
		adapterVersion: "1.0.0",
		modelId: "anthropic/claude-3-7-sonnet",
		supportedTaskClasses: ["bugfix", "feature", "refactor", "security-remediation"],
		supportedLanguages: ["typescript", "javascript", "python"],
		maxContextTokens: 200_000,
		requiredHostEngine: "bwrap",
		requiresNetwork: false,
		evidenceCapabilities: ["diff", "test-log", "sarif"],
		costPerInputToken: 0.000003,
		costPerOutputToken: 0.000015,
		isQuarantined: false,
	};

	describe("27.1 Taxonomy, Task Classification, and Strict Eligibility", () => {
		it("classifies task snapshot deterministically with confidence and reasons", () => {
			const securityTask = TaskClassifier.classify({
				title: "Fix CVE-2024-5512 security vulnerability in header sanitization",
				brief: "Remediate SQL injection vulnerability by properly parameterizing input",
				files: ["src/security.ts", "test/security.test.ts"],
			});
			expect(securityTask.taskClass).toBe("security-remediation");
			expect(securityTask.confidence).toBeGreaterThan(0.9);
			expect(securityTask.reasons.length).toBeGreaterThan(0);
			expect(securityTask.detectedLanguages).toContain("typescript");

			const bugfixTask = TaskClassifier.classify({
				title: "Fix crash on undefined options parameter",
				brief: "Function fails and throws error when options argument is not supplied",
				files: ["src/utils.py"],
			});
			expect(bugfixTask.taskClass).toBe("bugfix");
			expect(bugfixTask.confidence).toBeGreaterThan(0.8);
			expect(bugfixTask.detectedLanguages).toContain("python");

			const migrationTask = TaskClassifier.classify({
				title: "Migrate database schema from v1 to v2",
				brief: "Platform upgrade and schema deprecation porting",
			});
			expect(migrationTask.taskClass).toBe("migration");

			const explicitTask = TaskClassifier.classify({
				title: "Generic task without obvious keywords",
				explicitClass: "audit",
			});
			expect(explicitTask.taskClass).toBe("audit");
			expect(explicitTask.confidence).toBe(1.0);
		});

		it("strictly rejects ineligible executors on host engine, language, network, and context limits", () => {
			// Incompatible host engine
			const hostMismatchReq: TaskRequirements = {
				taskClass: "bugfix",
				hostEngine: "process",
			};
			const hostCheck = checkEligibility(baseProfile, hostMismatchReq);
			expect(hostCheck.eligible).toBe(false);
			expect(hostCheck.ineligibilityReasons[0]).toContain("Incompatible host engine");

			// Incompatible language
			const langMismatchReq: TaskRequirements = {
				taskClass: "bugfix",
				languages: ["rust"],
			};
			const langCheck = checkEligibility(baseProfile, langMismatchReq);
			expect(langCheck.eligible).toBe(false);
			expect(langCheck.ineligibilityReasons[0]).toContain("Language 'rust' is not supported");

			// Exceeds context tokens
			const contextMismatchReq: TaskRequirements = {
				taskClass: "bugfix",
				requiredContextTokens: 500_000,
			};
			const contextCheck = checkEligibility(baseProfile, contextMismatchReq);
			expect(contextCheck.eligible).toBe(false);
			expect(contextCheck.ineligibilityReasons[0]).toContain("exceeds executor limit");

			// Network requirement conflict: task forbids network, executor requires network
			const netExecutor: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "cloud-api-executor",
				requiresNetwork: true,
			};
			const netMismatchReq: TaskRequirements = {
				taskClass: "bugfix",
				requiresNetwork: false,
			};
			const netCheck = checkEligibility(netExecutor, netMismatchReq);
			expect(netCheck.eligible).toBe(false);
			expect(netCheck.ineligibilityReasons[0]).toContain("forbids network");

			// Quarantined executor
			const quarantinedExecutor: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "quarantined-executor",
				isQuarantined: true,
			};
			const quarantinedCheck = checkEligibility(quarantinedExecutor, { taskClass: "bugfix" });
			expect(quarantinedCheck.eligible).toBe(false);
			expect(quarantinedCheck.ineligibilityReasons[0]).toContain("quarantined");

			// Full match
			const matchedReq: TaskRequirements = {
				taskClass: "bugfix",
				languages: ["typescript"],
				hostEngine: "bwrap",
				requiredContextTokens: 50_000,
			};
			const validCheck = checkEligibility(baseProfile, matchedReq);
			expect(validCheck.eligible).toBe(true);
			expect(validCheck.ineligibilityReasons.length).toBe(0);
		});
	});

	describe("27.2 Outcome Ledger, Calibration, and Cohort Isolation", () => {
		it("computes Wilson score confidence interval correctly for binomial proportions", () => {
			// Zero samples
			expect(computeWilsonScoreInterval(0, 0)).toEqual({ lower: 0, upper: 0 });

			// 10/10 successes: lower bound reflects sample uncertainty (< 1.0)
			const tenOfTen = computeWilsonScoreInterval(10, 10);
			expect(tenOfTen.upper).toBe(1.0);
			expect(tenOfTen.lower).toBeGreaterThan(0.65);
			expect(tenOfTen.lower).toBeLessThan(0.85);

			// 100/100 successes: tighter bound
			const hundredOfHundred = computeWilsonScoreInterval(100, 100);
			expect(hundredOfHundred.lower).toBeGreaterThan(tenOfTen.lower);
			expect(hundredOfHundred.lower).toBeGreaterThan(0.95);

			// 0/10 successes
			const zeroOfTen = computeWilsonScoreInterval(0, 10);
			expect(zeroOfTen.lower).toBe(0);
			expect(zeroOfTen.upper).toBeLessThan(0.35);
		});

		it("preserves failures and missing telemetry without treating null as zero", () => {
			const ledger = new ComparableOutcomeLedger();
			const entry1: AttemptOutcomeLedgerEntry = {
				attemptId: "att-1",
				taskId: "t-1",
				taskClass: "bugfix",
				cohort: "production",
				executorId: "exec-1",
				modelId: "model-1",
				adapterVersion: "1.0",
				verifiedSuccess: false,
				falseCompletion: true,
				policyViolations: 0,
				wallTimeMs: 4500,
				inputTokens: null,
				outputTokens: null,
				cost: null,
				evidenceScore: 0.2,
				timestamp: "2026-09-27T10:00:00Z",
			};
			const entry2: AttemptOutcomeLedgerEntry = {
				attemptId: "att-2",
				taskId: "t-2",
				taskClass: "bugfix",
				cohort: "production",
				executorId: "exec-1",
				modelId: "model-1",
				adapterVersion: "1.0",
				verifiedSuccess: true,
				falseCompletion: false,
				policyViolations: 0,
				wallTimeMs: 3500,
				inputTokens: 1000,
				outputTokens: 500,
				cost: 0.05,
				evidenceScore: 0.95,
				timestamp: "2026-09-27T10:10:00Z",
			};

			ledger.recordAttempt(entry1);
			const profile = ledger.recordAttempt(entry2);

			expect(profile.sampleCount).toBe(2);
			expect(profile.verifiedSuccessRate).toBe(0.5);
			expect(profile.falseCompletionRate).toBe(0.5);
			// Cost was missing on attempt 1, present on attempt 2: meanCost must be 0.05, NOT 0.025 (treating null as 0)
			expect(profile.meanCost).toBe(0.05);
			expect(profile.meanWallTimeMs).toBe(4000);
		});

		it("strictly separates fixture cohort from production cohort (no silent inflation)", () => {
			const ledger = new ComparableOutcomeLedger();

			// 20 perfect fixture attempts
			for (let i = 0; i < 20; i++) {
				ledger.recordAttempt({
					attemptId: `fixture-${i}`,
					taskId: `task-fix-${i}`,
					taskClass: "feature",
					cohort: "fixture",
					executorId: "exec-test",
					modelId: "model-test",
					adapterVersion: "1.0",
					verifiedSuccess: true,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 1000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 1.0,
					timestamp: "2026-09-27T11:00:00Z",
				});
			}

			// 4 production attempts: 1 success, 3 failures
			for (let i = 0; i < 4; i++) {
				ledger.recordAttempt({
					attemptId: `prod-${i}`,
					taskId: `task-prod-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: "exec-test",
					modelId: "model-test",
					adapterVersion: "1.0",
					verifiedSuccess: i === 0,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 5000,
					inputTokens: 1000,
					outputTokens: 500,
					cost: 0.05,
					evidenceScore: 0.5,
					timestamp: "2026-09-27T12:00:00Z",
				});
			}

			const prodProfile = ledger.getReliabilityProfile("exec-test", "feature", "production");
			expect(prodProfile).not.toBeNull();
			expect(prodProfile!.sampleCount).toBe(4);
			expect(prodProfile!.verifiedSuccessRate).toBe(0.25);

			const fixtureProfile = ledger.getReliabilityProfile("exec-test", "feature", "fixture");
			expect(fixtureProfile).not.toBeNull();
			expect(fixtureProfile!.sampleCount).toBe(20);
			expect(fixtureProfile!.verifiedSuccessRate).toBe(1.0);
		});
	});

	describe("27.3 & 27.4 Routing Evaluation, Recommendation, and Policy Control", () => {
		it("ranks eligible candidates by proven lower bound and penalizes uncertainty", () => {
			const registry = new ExecutorCapabilityRegistry();
			const ledger = new ComparableOutcomeLedger();

			const execHighProven: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "exec-high-proven",
			};
			const execSmallSample: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "exec-small-sample",
			};
			const execUntested: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "exec-untested",
			};

			registry.register(execHighProven);
			registry.register(execSmallSample);
			registry.register(execUntested);

			// 20 attempts for execHighProven with 18 successes (90% success rate, tight CI)
			for (let i = 0; i < 20; i++) {
				ledger.recordAttempt({
					attemptId: `hp-${i}`,
					taskId: `t-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: "exec-high-proven",
					modelId: "model-1",
					adapterVersion: "1.0",
					verifiedSuccess: i < 18,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 2000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.9,
					timestamp: "2026-09-27T13:00:00Z",
				});
			}

			// 2 attempts for execSmallSample with 2 successes (100% success rate, but wide uncertainty CI)
			for (let i = 0; i < 2; i++) {
				ledger.recordAttempt({
					attemptId: `ss-${i}`,
					taskId: `t-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: "exec-small-sample",
					modelId: "model-2",
					adapterVersion: "1.0",
					verifiedSuccess: true,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 2000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.9,
					timestamp: "2026-09-27T13:00:00Z",
				});
			}

			const router = new MeasuredRouter(registry, ledger);
			const decision = router.route({
				taskId: "task-test-route",
				requirements: { taskClass: "feature" },
			});

			expect(decision.mode).toBe("recommendation");
			// By default, recommendation mode leaves selectedExecutorId as null
			expect(decision.selectedExecutorId).toBeNull();
			expect(decision.rankedOptions.length).toBe(3);

			// High proven sample has higher lower bound score than 2/2 small sample
			expect(decision.rankedOptions[0].executorId).toBe("exec-high-proven");
			expect(decision.rankedOptions[0].rank).toBe(1);
			expect(decision.rankedOptions[1].executorId).toBe("exec-small-sample");
			expect(decision.rankedOptions[1].rank).toBe(2);
			expect(decision.rankedOptions[2].executorId).toBe("exec-untested");
			expect(decision.rankedOptions[2].score).toBe(0);
			expect(decision.rankedOptions[2].uncertainty).toBe(1.0);
		});

		it("enforces automatic routing thresholds and falls back or returns null when unmet", () => {
			const registry = new ExecutorCapabilityRegistry();
			const ledger = new ComparableOutcomeLedger();
			const router = new MeasuredRouter(registry, ledger);

			const execA: ExecutorCapabilityProfile = { ...baseProfile, executorId: "exec-a" };
			const execFallback: ExecutorCapabilityProfile = {
				...baseProfile,
				executorId: "exec-fallback",
			};
			registry.register(execA);
			registry.register(execFallback);

			// execA has only 2 samples (minSamples required is 5)
			for (let i = 0; i < 2; i++) {
				ledger.recordAttempt({
					attemptId: `att-${i}`,
					taskId: `t-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: "exec-a",
					modelId: "model-1",
					adapterVersion: "1.0",
					verifiedSuccess: true,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 1000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.9,
					timestamp: "2026-09-27T13:00:00Z",
				});
			}

			// In automatic mode with unmet samples and no fallback: selectedExecutorId is null
			const decision1 = router.route(
				{
					taskId: "task-1",
					requirements: { taskClass: "feature" },
				},
				{ mode: "automatic", minSamplesForAutomatic: 5 },
			);
			expect(decision1.selectedExecutorId).toBeNull();

			// With fallback specified: selects fallback
			const decision2 = router.route(
				{
					taskId: "task-2",
					requirements: { taskClass: "feature" },
				},
				{
					mode: "automatic",
					minSamplesForAutomatic: 5,
					fallbackExecutorId: "exec-fallback",
				},
			);
			expect(decision2.selectedExecutorId).toBe("exec-fallback");

			// Add 4 more successful attempts to execA (total 6 samples >= 5)
			for (let i = 2; i < 6; i++) {
				ledger.recordAttempt({
					attemptId: `att-${i}`,
					taskId: `t-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: "exec-a",
					modelId: "model-1",
					adapterVersion: "1.0",
					verifiedSuccess: true,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 1000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.9,
					timestamp: "2026-09-27T13:00:00Z",
				});
			}

			const decision3 = router.route(
				{
					taskId: "task-3",
					requirements: { taskClass: "feature" },
				},
				{ mode: "automatic", minSamplesForAutomatic: 5, minConfidenceThreshold: 0.5 },
			);
			expect(decision3.selectedExecutorId).toBe("exec-a");
		});

		it("blocks selection when no executor is eligible and respects pinned/excluded policies", () => {
			const registry = new ExecutorCapabilityRegistry();
			const ledger = new ComparableOutcomeLedger();
			const router = new MeasuredRouter(registry, ledger);

			registry.register(baseProfile);

			// Requesting unsupported language: no eligible executor
			const decisionNoEligible = router.route(
				{
					taskId: "task-blocked",
					requirements: { taskClass: "feature", languages: ["c++"] },
				},
				{ mode: "automatic" },
			);
			expect(decisionNoEligible.selectedExecutorId).toBeNull();
			expect(decisionNoEligible.rankedOptions.length).toBe(0);
			expect(decisionNoEligible.rejectedExecutors.length).toBe(1);
			expect(decisionNoEligible.rejectedExecutors[0].executorId).toBe(baseProfile.executorId);

			// Exclusion policy
			const decisionExcluded = router.route(
				{
					taskId: "task-excluded",
					requirements: { taskClass: "feature" },
				},
				{ excludedExecutorIds: [baseProfile.executorId] },
			);
			expect(decisionExcluded.rankedOptions.length).toBe(0);
			expect(decisionExcluded.rejectedExecutors.some((r) => r.executorId === baseProfile.executorId)).toBe(true);

			// Pinned ineligible executor cannot bypass eligibility
			const decisionPinnedIneligible = router.route(
				{
					taskId: "task-pinned-ineligible",
					requirements: { taskClass: "feature", languages: ["c++"] },
				},
				{ mode: "automatic", pinnedExecutorId: baseProfile.executorId },
			);
			expect(decisionPinnedIneligible.selectedExecutorId).toBeNull();
		});
	});

	describe("27.5 Governed Learning Proposals and Immediate Policy Rollback", () => {
		it("manages proposal lifecycle from draft through canary to promotion", () => {
			const learningManager = new GovernedLearningManager();

			// Model suggestion without evidence is rejected
			expect(() =>
				learningManager.createProposal({
					type: "procedure",
					title: "Anecdotal model tweak",
					rationale: "LLM thinks this is faster",
					sourceEvidenceIds: [],
					targetCohort: "production",
					expectedImpact: "faster",
					rollbackPlan: { strategy: "immediate-revert" },
					proposedBy: "llm-assistant",
				}),
			).toThrow("must be grounded in source evidence IDs");

			// Create valid grounded proposal
			const proposal = learningManager.createProposal({
				type: "routing",
				title: "Route security remediation tasks to claude-3-7-sonnet",
				rationale: "Empirical ledger evidence shows 95% pass rate vs 60% on alternative executors",
				sourceEvidenceIds: ["ledger-ev-1", "ledger-ev-2"],
				targetCohort: "production",
				targetTaskClass: "security-remediation",
				expectedImpact: "Decrease false completion rate by 35%",
				rollbackPlan: {
					strategy: "disable-feature",
					reason: "Revert to baseline routing table",
				},
				proposedBy: "reliability-engineer-alice",
			});
			expect(proposal.state).toBe("draft");

			// Submit proposal
			const submitted = learningManager.submitProposal(proposal.id);
			expect(submitted.state).toBe("submitted");

			// Approve proposal
			const approved = learningManager.approveProposal(proposal.id, "security-lead-bob");
			expect(approved.state).toBe("approved");
			expect(approved.approvedBy).toBe("security-lead-bob");

			// Deploy canary
			const canary = learningManager.deployCanary(proposal.id, 15);
			expect(canary.state).toBe("canary");
			expect(canary.canaryPercent).toBe(15);

			// Normal canary attempt keeps canary active
			const normalAttempt: AttemptOutcomeLedgerEntry = {
				attemptId: "att-canary-1",
				taskId: "task-canary-1",
				taskClass: "security-remediation",
				cohort: "production",
				executorId: "claude-3-7-sonnet-runner",
				modelId: "anthropic/claude-3-7-sonnet",
				adapterVersion: "1.0",
				verifiedSuccess: true,
				falseCompletion: false,
				policyViolations: 0,
				wallTimeMs: 2500,
				inputTokens: 1000,
				outputTokens: 500,
				cost: 0.02,
				evidenceScore: 0.98,
				timestamp: "2026-09-27T14:00:00Z",
			};
			const result = learningManager.recordCanaryAttempt(proposal.id, normalAttempt);
			expect(result.rollbackTriggered).toBe(false);
			expect(result.proposal.state).toBe("canary");

			// Promote proposal
			const promoted = learningManager.promoteProposal(proposal.id);
			expect(promoted.state).toBe("promoted");
		});

		it("triggers immediate automatic rollback on any security or policy violation during canary", () => {
			const learningManager = new GovernedLearningManager();

			const proposal = learningManager.createProposal({
				type: "skill",
				title: "Add automated curl downloading skill",
				rationale: "Enables executor to download extra assets",
				sourceEvidenceIds: ["ev-attempt-99"],
				targetCohort: "production",
				expectedImpact: "Expand asset access",
				rollbackPlan: { strategy: "immediate-revert" },
				proposedBy: "engineer-charlie",
				state: "submitted",
			});

			learningManager.approveProposal(proposal.id, "lead-dan");
			learningManager.deployCanary(proposal.id, 10);

			// Canary attempt causes a policy violation
			const violationAttempt: AttemptOutcomeLedgerEntry = {
				attemptId: "att-viol-1",
				taskId: "task-viol-1",
				taskClass: "feature",
				cohort: "production",
				executorId: "claude-3-7-sonnet-runner",
				modelId: "anthropic/claude-3-7-sonnet",
				adapterVersion: "1.0",
				verifiedSuccess: true, // Output passed tests, but committed a security policy violation!
				falseCompletion: false,
				policyViolations: 1, // Regression!
				wallTimeMs: 3000,
				inputTokens: 1000,
				outputTokens: 500,
				cost: 0.02,
				evidenceScore: 0.5,
				timestamp: "2026-09-27T14:30:00Z",
			};

			const outcome = learningManager.recordCanaryAttempt(proposal.id, violationAttempt);
			expect(outcome.rollbackTriggered).toBe(true);
			expect(outcome.proposal.state).toBe("rolled-back");
			expect(outcome.proposal.rollbackPlan.reason).toContain("policy violation detected");
		});
	});

	describe("27.6 Drift Detection, Automated Quarantine, and Operations", () => {
		it("detects sudden success rate drops and policy violations, quarantining executor from routing", () => {
			const registry = new ExecutorCapabilityRegistry();
			const ledger = new ComparableOutcomeLedger();
			const driftMonitor = new DriftMonitor(registry, ledger);
			const router = new MeasuredRouter(registry, ledger);

			const execId = "unstable-executor";
			registry.register({
				...baseProfile,
				executorId: execId,
			});

			// Baseline: 5 successful attempts
			for (let i = 0; i < 5; i++) {
				ledger.recordAttempt({
					attemptId: `base-${i}`,
					taskId: `t-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: execId,
					modelId: "m1",
					adapterVersion: "1.0",
					verifiedSuccess: true,
					falseCompletion: false,
					policyViolations: 0,
					wallTimeMs: 2000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.9,
					timestamp: "2026-09-27T15:00:00Z",
				});
			}

			// Drift occurs: 5 consecutive failures in recent window
			for (let i = 0; i < 5; i++) {
				ledger.recordAttempt({
					attemptId: `drift-${i}`,
					taskId: `t-drift-${i}`,
					taskClass: "feature",
					cohort: "production",
					executorId: execId,
					modelId: "m1",
					adapterVersion: "1.0",
					verifiedSuccess: false,
					falseCompletion: true,
					policyViolations: 0,
					wallTimeMs: 2000,
					inputTokens: 100,
					outputTokens: 50,
					cost: 0.01,
					evidenceScore: 0.1,
					timestamp: "2026-09-27T15:10:00Z",
				});
			}

			// Evaluate drift
			const alerts = driftMonitor.evaluateExecutor(execId, { windowSize: 5 });
			expect(alerts.length).toBeGreaterThan(0);
			const dropAlert = alerts.find((a) => a.metric === "success-rate-drop");
			expect(dropAlert).toBeDefined();
			expect(dropAlert!.severity).toBe("critical");

			// Executor should be automatically quarantined
			const profile = registry.get(execId);
			expect(profile?.isQuarantined).toBe(true);

			// Router must now reject this executor
			const decision = router.route({
				taskId: "task-post-drift",
				requirements: { taskClass: "feature" },
			});
			expect(decision.rankedOptions.some((o) => o.executorId === execId)).toBe(false);
			expect(decision.rejectedExecutors.some((r) => r.executorId === execId)).toBe(true);

			// Manual kill switch / lift quarantine
			driftMonitor.liftQuarantine(execId);
			expect(registry.get(execId)?.isQuarantined).toBe(false);

			// Router now considers the un-quarantined executor again
			const decisionRestored = router.route({
				taskId: "task-post-lift",
				requirements: { taskClass: "feature" },
			});
			expect(decisionRestored.rankedOptions.some((o) => o.executorId === execId)).toBe(true);
		});
	});
});
