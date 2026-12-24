import { createHash } from "node:crypto";
import type {
	SecurityFindingSeverity,
	SecurityPolicyLimits,
	SecurityPolicyRules,
	SecurityPolicyV1,
	SecurityProfile,
} from "./types.ts";

export class SecurityPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityPolicyError";
	}
}

export const DEFAULT_SECURITY_POLICY_LIMITS: Required<SecurityPolicyLimits> = {
	maxChangedPaths: 10_000,
	maxFileSizeBytes: 10 * 1024 * 1024, // 10 MiB
	maxCapturedContentBytes: 100 * 1024 * 1024, // 100 MiB
	maxScannerTimeoutSeconds: 60,
	maxTotalTimeoutSeconds: 120,
	maxOutputBytes: 2 * 1024 * 1024, // 2 MiB
};

export const DEFAULT_BLOCKING_SEVERITIES: SecurityFindingSeverity[] = ["critical", "high", "medium"];

const VALID_PROFILES = new Set<SecurityProfile>(["preview-secrets", "diff-only", "observed-execution"]);

const VALID_SEVERITIES = new Set<SecurityFindingSeverity>(["critical", "high", "medium", "low", "info"]);

/**
 * Validates and normalizes an owner-provided SecurityPolicyV1.
 * Owner policy is read strictly outside candidate control.
 */
export function validateSecurityPolicy(policy: unknown): SecurityPolicyV1 {
	if (!policy || typeof policy !== "object") {
		throw new SecurityPolicyError("Security policy must be a non-null object");
	}

	const raw = policy as Record<string, unknown>;

	if (raw.schemaVersion !== 1) {
		throw new SecurityPolicyError(`Unsupported policy schemaVersion: expected 1, received ${raw.schemaVersion}`);
	}

	if (typeof raw.profile !== "string" || !VALID_PROFILES.has(raw.profile as SecurityProfile)) {
		throw new SecurityPolicyError(
			`Invalid policy profile: expected one of ${Array.from(VALID_PROFILES).join(", ")}, received '${raw.profile}'`,
		);
	}
	const profile = raw.profile as SecurityProfile;

	if (!Array.isArray(raw.requiredChecks) || raw.requiredChecks.length === 0) {
		throw new SecurityPolicyError("Security policy must declare a non-empty requiredChecks array");
	}

	const CANONICAL_CHECK_MAP: Record<string, string> = {
		gitleaks: "gitleaks",
		secrets: "gitleaks",
		semgrep: "semgrep",
		vulnerabilities: "semgrep",
		"trace-capability": "trace-capability",
		trace: "trace-capability",
	};

	const seenCanonical = new Set<string>();
	const canonicalRequiredChecks: string[] = [];

	for (const rawCheck of raw.requiredChecks) {
		if (typeof rawCheck !== "string" || !rawCheck.trim()) {
			throw new SecurityPolicyError("requiredChecks entries must be non-empty strings");
		}
		const trimmed = rawCheck.trim();
		const canonical = CANONICAL_CHECK_MAP[trimmed];
		if (!canonical) {
			throw new SecurityPolicyError(
				`Unknown check ID '${trimmed}' in requiredChecks: expected one of ${Object.keys(CANONICAL_CHECK_MAP).join(", ")}`,
			);
		}
		if (seenCanonical.has(canonical)) {
			throw new SecurityPolicyError(
				`Duplicate canonical check ID '${canonical}' in requiredChecks (from '${trimmed}')`,
			);
		}
		seenCanonical.add(canonical);
		canonicalRequiredChecks.push(canonical);
	}

	// Profile minimum check enforcement (exact canonical match, no substring relaxation)
	if (profile === "preview-secrets") {
		if (!seenCanonical.has("gitleaks")) {
			throw new SecurityPolicyError(
				"Policy profile 'preview-secrets' requires secret scanning ('gitleaks' or 'secrets')",
			);
		}
	} else if (profile === "diff-only") {
		if (!seenCanonical.has("gitleaks") || !seenCanonical.has("semgrep")) {
			throw new SecurityPolicyError(
				"Policy profile 'diff-only' requires secret scanning ('gitleaks' or 'secrets') and vulnerability scanning ('semgrep' or 'vulnerabilities')",
			);
		}
	} else if (profile === "observed-execution") {
		if (!seenCanonical.has("gitleaks") || !seenCanonical.has("semgrep") || !seenCanonical.has("trace-capability")) {
			throw new SecurityPolicyError(
				"Policy profile 'observed-execution' requires secret scanning, vulnerability scanning, and trace capability verification ('trace-capability')",
			);
		}
	}
	const requiredChecks = canonicalRequiredChecks;

	let blockingSeverities = DEFAULT_BLOCKING_SEVERITIES;
	if (Array.isArray(raw.blockingSeverities)) {
		if (raw.blockingSeverities.length === 0) {
			throw new SecurityPolicyError("blockingSeverities cannot be empty when specified");
		}
		for (const s of raw.blockingSeverities) {
			if (!VALID_SEVERITIES.has(s as SecurityFindingSeverity)) {
				throw new SecurityPolicyError(`Invalid severity '${s}' in blockingSeverities`);
			}
		}
		blockingSeverities = raw.blockingSeverities as SecurityFindingSeverity[];
	}

	const rawLimits = (raw.limits as Record<string, unknown>) ?? {};
	for (const [key, val] of Object.entries(rawLimits)) {
		if (val !== undefined) {
			if (typeof val !== "number" || !Number.isInteger(val) || !Number.isFinite(val) || val <= 0) {
				throw new SecurityPolicyError(`Policy limit '${key}' must be a finite positive integer, received ${val}`);
			}
		}
	}

	const limits: Required<SecurityPolicyLimits> = {
		maxChangedPaths:
			typeof rawLimits.maxChangedPaths === "number"
				? Math.min(rawLimits.maxChangedPaths, 50_000)
				: DEFAULT_SECURITY_POLICY_LIMITS.maxChangedPaths,
		maxFileSizeBytes:
			typeof rawLimits.maxFileSizeBytes === "number"
				? rawLimits.maxFileSizeBytes
				: DEFAULT_SECURITY_POLICY_LIMITS.maxFileSizeBytes,
		maxCapturedContentBytes:
			typeof rawLimits.maxCapturedContentBytes === "number"
				? rawLimits.maxCapturedContentBytes
				: DEFAULT_SECURITY_POLICY_LIMITS.maxCapturedContentBytes,
		maxScannerTimeoutSeconds:
			typeof rawLimits.maxScannerTimeoutSeconds === "number"
				? rawLimits.maxScannerTimeoutSeconds
				: DEFAULT_SECURITY_POLICY_LIMITS.maxScannerTimeoutSeconds,
		maxTotalTimeoutSeconds:
			typeof rawLimits.maxTotalTimeoutSeconds === "number"
				? rawLimits.maxTotalTimeoutSeconds
				: DEFAULT_SECURITY_POLICY_LIMITS.maxTotalTimeoutSeconds,
		maxOutputBytes:
			typeof rawLimits.maxOutputBytes === "number"
				? rawLimits.maxOutputBytes
				: DEFAULT_SECURITY_POLICY_LIMITS.maxOutputBytes,
	};

	const rawRules = (raw.rules as Record<string, unknown>) ?? {};
	const rules: SecurityPolicyRules = {
		gitleaksRulesPath: typeof rawRules.gitleaksRulesPath === "string" ? rawRules.gitleaksRulesPath : undefined,
		semgrepRulesPath: typeof rawRules.semgrepRulesPath === "string" ? rawRules.semgrepRulesPath : undefined,
		rulesDigest: typeof rawRules.rulesDigest === "string" ? rawRules.rulesDigest : undefined,
		expectedScannerChecksums:
			typeof rawRules.expectedScannerChecksums === "object" && rawRules.expectedScannerChecksums !== null
				? (rawRules.expectedScannerChecksums as Record<string, string>)
				: undefined,
		expectedScannerVersions:
			typeof rawRules.expectedScannerVersions === "object" && rawRules.expectedScannerVersions !== null
				? (rawRules.expectedScannerVersions as Record<string, string>)
				: undefined,
	};

	const rawExclusions = (raw.exclusions as Record<string, unknown>) ?? {};
	const exclusions = {
		paths: Array.isArray(rawExclusions.paths) ? rawExclusions.paths.map(String) : [],
		ruleIds: Array.isArray(rawExclusions.ruleIds) ? rawExclusions.ruleIds.map(String) : [],
	};

	return {
		schemaVersion: 1,
		profile,
		requiredChecks,
		blockingSeverities,
		limits,
		rules,
		exclusions,
	};
}

/**
 * Computes a deterministic sha256 digest of the validated policy.
 */
export function computePolicyDigest(policy: SecurityPolicyV1): string {
	const canonical = {
		schemaVersion: policy.schemaVersion,
		profile: policy.profile,
		requiredChecks: [...policy.requiredChecks].sort(),
		blockingSeverities: [...(policy.blockingSeverities ?? DEFAULT_BLOCKING_SEVERITIES)].sort(),
		limits: policy.limits,
		rules: policy.rules,
		exclusions: {
			paths: [...(policy.exclusions?.paths ?? [])].sort(),
			ruleIds: [...(policy.exclusions?.ruleIds ?? [])].sort(),
		},
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
