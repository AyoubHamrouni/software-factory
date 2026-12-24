import { describe, expect, it } from "vitest";
import {
	buildSecurityReport,
	computePolicyDigest,
	DEFAULT_BLOCKING_SEVERITIES,
	DEFAULT_SECURITY_POLICY_LIMITS,
	deriveFindingId,
	formatSecurityReportMarkdown,
	SecurityPolicyError,
	validateSecurityPolicy,
} from "../src/verification/security/index.ts";
import type {
	SecurityPolicyV1,
	SecurityReportCheck,
	SecurityReportEnvironment,
	SecurityReportFinding,
	SecurityReportSubject,
} from "../src/verification/security/types.ts";

describe("Security Policy Validation", () => {
	it("validates a compliant preview-secrets policy and canonicalizes aliases", () => {
		const raw = {
			schemaVersion: 1,
			profile: "preview-secrets",
			requiredChecks: ["secrets"],
		};
		const policy = validateSecurityPolicy(raw);
		expect(policy.schemaVersion).toBe(1);
		expect(policy.profile).toBe("preview-secrets");
		expect(policy.requiredChecks).toEqual(["gitleaks"]);
		expect(policy.blockingSeverities).toEqual(DEFAULT_BLOCKING_SEVERITIES);
		expect(policy.limits?.maxChangedPaths).toBe(DEFAULT_SECURITY_POLICY_LIMITS.maxChangedPaths);
	});

	it("canonicalizes all documented aliases once", () => {
		const policy = validateSecurityPolicy({
			schemaVersion: 1,
			profile: "observed-execution",
			requiredChecks: ["secrets", "vulnerabilities", "trace"],
		});
		expect(policy.requiredChecks).toEqual(["gitleaks", "semgrep", "trace-capability"]);
	});

	it("rejects unknown check IDs", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["lint"],
			}),
		).toThrow(/Unknown check ID 'lint'/);
	});

	it("rejects duplicate canonical check IDs", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["secrets", "gitleaks"],
			}),
		).toThrow(/Duplicate canonical check ID 'gitleaks'/);
	});

	it("rejects substring matches outside canonical map", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["my-secret-scanner"],
			}),
		).toThrow(/Unknown check ID/);
	});

	it("rejects non-object or null policy", () => {
		expect(() => validateSecurityPolicy(null)).toThrow(SecurityPolicyError);
		expect(() => validateSecurityPolicy("string")).toThrow(SecurityPolicyError);
	});

	it("rejects unsupported schemaVersion", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 2,
				profile: "preview-secrets",
				requiredChecks: ["secrets"],
			}),
		).toThrow(/Unsupported policy schemaVersion/);
	});

	it("rejects invalid profile", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "arbitrary-profile",
				requiredChecks: ["secrets"],
			}),
		).toThrow(/Invalid policy profile/);
	});

	it("rejects empty requiredChecks array", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: [],
			}),
		).toThrow(/non-empty requiredChecks array/);
	});

	it("enforces preview-secrets requires at least one secret scanning check", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["semgrep"],
			}),
		).toThrow(/requires secret scanning/);
	});

	it("rejects invalid severity in blockingSeverities", () => {
		expect(() =>
			validateSecurityPolicy({
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["secrets"],
				blockingSeverities: ["ultra-high"],
			}),
		).toThrow(/Invalid severity/);
	});

	it("computes deterministic policy digest across aliases and ordering", () => {
		const policy1: SecurityPolicyV1 = validateSecurityPolicy({
			schemaVersion: 1,
			profile: "preview-secrets",
			requiredChecks: ["secrets"],
			exclusions: { paths: ["tests/fixtures", "docs"] },
		});
		const policy2: SecurityPolicyV1 = validateSecurityPolicy({
			schemaVersion: 1,
			profile: "preview-secrets",
			requiredChecks: ["gitleaks"],
			exclusions: { paths: ["docs", "tests/fixtures"] },
		});
		expect(computePolicyDigest(policy1)).toBe(computePolicyDigest(policy2));
	});
});

describe("Security Report Construction and Markdown", () => {
	const mockSubject: SecurityReportSubject = {
		repositoryPath: "/mock/repo",
		baseCommit: "0123456789abcdef0123456789abcdef01234567",
		headCommit: "abcdef0123456789abcdef0123456789abcdef01",
		snapshotDigest: "a".repeat(64),
		manifestDigest: "b".repeat(64),
		changedFilesCount: 2,
	};

	const mockEnv: SecurityReportEnvironment = {
		platform: "linux",
		nodeVersion: "v20.0.0",
		isolation: "process-group",
		networkEnforcement: "offline",
		limits: {
			maxChangedPaths: 1000,
			maxFileSizeBytes: 1000000,
			maxCapturedContentBytes: 10000000,
			maxTimeoutSeconds: 60,
		},
	};

	const mockPolicy: SecurityPolicyV1 = {
		schemaVersion: 1,
		profile: "preview-secrets",
		requiredChecks: ["gitleaks"],
		blockingSeverities: ["critical", "high"],
	};

	it("derives deterministic finding ID from non-secret metadata", () => {
		const finding = {
			checkId: "gitleaks",
			ruleId: "aws-secret-key",
			path: "src/config.ts",
			lineStart: 12,
			lineEnd: 12,
		};
		const id1 = deriveFindingId(finding);
		const id2 = deriveFindingId(finding);
		expect(id1).toBe(id2);
		expect(id1).toMatch(/^fnd-[0-9a-f]{16}$/);
	});

	it("produces 'pass' verdict when all required checks complete with zero blocking findings", () => {
		const check: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "complete",
			outcome: "passed",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 150,
			reasons: ["No secrets found"],
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [check],
			findings: [],
		});

		expect(report.verdict).toBe("pass");
		expect(report.reasons[0]).toContain("All required security checks passed");
	});

	it("produces 'fail' verdict when a new blocking finding is detected", () => {
		const check: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "complete",
			outcome: "failed",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 150,
			reasons: ["Leaks detected"],
		};

		const finding: SecurityReportFinding = {
			id: "",
			checkId: "gitleaks",
			ruleId: "aws-access-key",
			class: "secret",
			severity: "high",
			path: "deploy.env",
			message: "Found secret AKIAIOSFODNN7EXAMPLE in deploy.env",
			disposition: "new",
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [check],
			findings: [finding],
		});

		expect(report.verdict).toBe("fail");
		expect(report.findings[0].id).toMatch(/^fnd-/);
		// Raw secret must be redacted from message
		expect(report.findings[0].message).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(report.findings[0].message).toContain("[REDACTED");
	});

	it("produces 'inconclusive' verdict when required check is incomplete or missing", () => {
		const incompleteCheck: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "error",
			outcome: "inconclusive",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 50,
			reasons: ["Scanner executable missing"],
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [incompleteCheck],
			findings: [],
		});

		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.some((r) => r.includes("coverage incomplete"))).toBe(true);
	});

	it("produces 'fail' even if coverage is incomplete when a blocking finding is found", () => {
		const incompleteCheck: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "error",
			outcome: "inconclusive",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 50,
			reasons: ["Stream truncated"],
		};

		const finding: SecurityReportFinding = {
			id: "fnd-123",
			checkId: "gitleaks",
			ruleId: "slack-webhook",
			class: "secret",
			severity: "high",
			path: "alert.sh",
			message: "Slack webhook exposed",
			disposition: "new",
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [incompleteCheck],
			findings: [finding],
		});

		// Contract: At least one trusted blocking finding -> fail (also list gaps)
		expect(report.verdict).toBe("fail");
		expect(report.reasons.some((r) => r.includes("coverage incomplete"))).toBe(true);
	});

	it("formats markdown report with expected structure", () => {
		const check: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "complete",
			outcome: "passed",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 120,
			reasons: ["Clean scan"],
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [check],
			findings: [],
		});

		const md = formatSecurityReportMarkdown(report);
		expect(md).toContain("# Security Verification Report — PASSED");
		expect(md).toContain("| `gitleaks` | secret | host-observed | complete | passed | 120ms |");
		expect(md).toContain("_No security findings detected._");
		expect(md).toContain("## Limitations and Scope");
	});

	it("produces 'fail' verdict when check explicitly reported failed outcome even with empty findings (Probe 2 regression)", () => {
		const failedCheck: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "imported-claim",
			coverage: "complete",
			outcome: "failed",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 10,
			reasons: ["Scanner exit code 1"],
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [failedCheck],
			findings: [],
		});

		expect(report.verdict).toBe("fail");
		expect(report.reasons.some((r) => r.includes("explicitly reported failed outcome"))).toBe(true);
	});

	it("detects contradictory output when check reports passed but emits blocking findings", () => {
		const passedCheck: SecurityReportCheck = {
			id: "gitleaks",
			class: "secret",
			producerProvenance: "host-observed",
			coverage: "complete",
			outcome: "passed",
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: 10,
			reasons: ["Claimed clean"],
		};

		const blockingFinding: SecurityReportFinding = {
			id: "fnd-contradictory",
			checkId: "gitleaks",
			ruleId: "aws-key",
			class: "secret",
			severity: "critical",
			path: "secret.txt",
			message: "Exposed secret",
			disposition: "new",
		};

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: mockPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks: [passedCheck],
			findings: [blockingFinding],
		});

		expect(report.verdict).toBe("fail");
		expect(report.reasons.some((r) => r.includes("Contradictory output"))).toBe(true);
	});

	it("produces 'inconclusive' verdict when required check has untrusted provenance on observed-execution", () => {
		const observedPolicy: SecurityPolicyV1 = {
			schemaVersion: 1,
			profile: "observed-execution",
			requiredChecks: ["gitleaks", "semgrep", "trace-capability"],
			blockingSeverities: ["critical", "high"],
		};

		const checks: SecurityReportCheck[] = [
			{
				id: "gitleaks",
				class: "secret",
				producerProvenance: "host-observed",
				coverage: "complete",
				outcome: "passed",
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				durationMs: 10,
				reasons: ["Clean"],
			},
			{
				id: "semgrep",
				class: "vulnerability",
				producerProvenance: "host-observed",
				coverage: "complete",
				outcome: "passed",
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				durationMs: 10,
				reasons: ["Clean"],
			},
			{
				id: "trace-capability",
				class: "capability",
				producerProvenance: "imported-claim", // Untrusted provenance!
				coverage: "untrusted",
				outcome: "inconclusive",
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString(),
				durationMs: 10,
				reasons: ["Imported trace"],
			},
		];

		const report = buildSecurityReport({
			subject: mockSubject,
			policy: observedPolicy,
			policyDigest: "dig123",
			environment: mockEnv,
			checks,
			findings: [],
		});

		expect(report.verdict).toBe("inconclusive");
		expect(report.reasons.some((r) => r.includes("untrusted provenance"))).toBe(true);
	});
});
