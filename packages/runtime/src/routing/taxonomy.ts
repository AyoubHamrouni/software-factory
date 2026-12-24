import type {
	EligibilityCheck,
	ExecutorCapabilityProfile,
	TaskClassificationInput,
	TaskClassificationResult,
	TaskRequirements,
} from "./types.ts";

export function checkEligibility(profile: ExecutorCapabilityProfile, requirements: TaskRequirements): EligibilityCheck {
	const ineligibilityReasons: string[] = [];

	if (profile.isQuarantined) {
		ineligibilityReasons.push(`Executor '${profile.executorId}' is quarantined`);
	}

	if (!profile.supportedTaskClasses.includes(requirements.taskClass)) {
		ineligibilityReasons.push(
			`Task class '${requirements.taskClass}' is not supported by executor '${profile.executorId}'`,
		);
	}

	if (requirements.hostEngine !== undefined && requirements.hostEngine !== profile.requiredHostEngine) {
		ineligibilityReasons.push(
			`Incompatible host engine: task requires '${requirements.hostEngine}', executor requires '${profile.requiredHostEngine}'`,
		);
	}

	if (requirements.requiresNetwork === false && profile.requiresNetwork === true) {
		ineligibilityReasons.push(`Executor '${profile.executorId}' requires network access, but task forbids network`);
	}

	if (requirements.languages && requirements.languages.length > 0) {
		const supportedLower = profile.supportedLanguages.map((l) => l.toLowerCase());
		for (const lang of requirements.languages) {
			if (!supportedLower.includes(lang.toLowerCase())) {
				ineligibilityReasons.push(`Language '${lang}' is not supported by executor '${profile.executorId}'`);
			}
		}
	}

	if (
		requirements.requiredContextTokens !== undefined &&
		requirements.requiredContextTokens > profile.maxContextTokens
	) {
		ineligibilityReasons.push(
			`Required context tokens (${requirements.requiredContextTokens}) exceeds executor limit (${profile.maxContextTokens})`,
		);
	}

	if (requirements.requiredEvidenceCapabilities && requirements.requiredEvidenceCapabilities.length > 0) {
		for (const cap of requirements.requiredEvidenceCapabilities) {
			if (!profile.evidenceCapabilities.includes(cap)) {
				ineligibilityReasons.push(
					`Evidence capability '${cap}' is not supported by executor '${profile.executorId}'`,
				);
			}
		}
	}

	return {
		eligible: ineligibilityReasons.length === 0,
		ineligibilityReasons,
	};
}

export class TaskClassifier {
	public classify(input: TaskClassificationInput): TaskClassificationResult {
		return TaskClassifier.classify(input);
	}

	public static classify(input: TaskClassificationInput): TaskClassificationResult {
		const detectedLanguages = TaskClassifier.detectLanguages(input);
		const requiredTools = TaskClassifier.detectTools(input);

		if (input.explicitClass) {
			return {
				taskClass: input.explicitClass,
				confidence: 1.0,
				reasons: ["Explicit task class provided by caller"],
				detectedLanguages,
				requiredTools,
			};
		}

		const text = `${input.title ?? ""} ${input.brief ?? ""} ${input.description ?? ""}`.toLowerCase();
		const reasons: string[] = [];

		if (
			text.includes("cve-") ||
			text.includes("cve:") ||
			text.includes("vulnerability") ||
			text.includes("security") ||
			text.includes("exploit") ||
			text.includes("sanitize") ||
			text.includes("secret") ||
			text.includes("injection")
		) {
			reasons.push("Matched security and vulnerability remediation keywords");
			return {
				taskClass: "security-remediation",
				confidence: 0.95,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("audit") ||
			text.includes("compliance") ||
			text.includes("license check") ||
			text.includes("inventory scan")
		) {
			reasons.push("Matched compliance and audit keywords");
			return {
				taskClass: "audit",
				confidence: 0.9,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("eval") ||
			text.includes("benchmark") ||
			text.includes("evaluation") ||
			text.includes("metric scoring")
		) {
			reasons.push("Matched evaluation and benchmark keywords");
			return {
				taskClass: "eval",
				confidence: 0.9,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("migrate") ||
			text.includes("migration") ||
			text.includes("upgrade") ||
			text.includes("deprecation") ||
			text.includes("porting")
		) {
			reasons.push("Matched migration and dependency/platform upgrade keywords");
			return {
				taskClass: "migration",
				confidence: 0.9,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("fix") ||
			text.includes("bug") ||
			text.includes("defect") ||
			text.includes("patch") ||
			text.includes("error") ||
			text.includes("crash") ||
			text.includes("issue") ||
			text.includes("regression") ||
			text.includes("broken") ||
			text.includes("fails")
		) {
			reasons.push("Matched defect, bugfix, or error resolution keywords");
			return {
				taskClass: "bugfix",
				confidence: 0.85,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("refactor") ||
			text.includes("cleanup") ||
			text.includes("reorganize") ||
			text.includes("restructure") ||
			text.includes("simplify") ||
			text.includes("extract")
		) {
			reasons.push("Matched code refactoring and simplification keywords");
			return {
				taskClass: "refactor",
				confidence: 0.85,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		if (
			text.includes("feature") ||
			text.includes("implement") ||
			text.includes("support") ||
			text.includes("add ") ||
			text.includes("create") ||
			text.includes("new ")
		) {
			reasons.push("Matched feature addition and implementation keywords");
			return {
				taskClass: "feature",
				confidence: 0.85,
				reasons,
				detectedLanguages,
				requiredTools,
			};
		}

		reasons.push("No explicit markers matched; defaulted to feature with low confidence");
		return {
			taskClass: "feature",
			confidence: 0.5,
			reasons,
			detectedLanguages,
			requiredTools,
		};
	}

	private static detectLanguages(input: TaskClassificationInput): string[] {
		const langs = new Set<string>();
		if (input.requirements?.languages) {
			for (const l of input.requirements.languages) {
				langs.add(l.toLowerCase());
			}
		}

		if (input.files) {
			for (const file of input.files) {
				const lower = file.toLowerCase();
				if (lower.endsWith(".ts") || lower.endsWith(".tsx")) {
					langs.add("typescript");
				} else if (lower.endsWith(".js") || lower.endsWith(".jsx")) {
					langs.add("javascript");
				} else if (lower.endsWith(".py")) {
					langs.add("python");
				} else if (lower.endsWith(".rs")) {
					langs.add("rust");
				} else if (lower.endsWith(".go")) {
					langs.add("go");
				} else if (lower.endsWith(".java")) {
					langs.add("java");
				} else if (lower.endsWith(".c") || lower.endsWith(".cpp") || lower.endsWith(".h")) {
					langs.add("c/c++");
				}
			}
		}

		const text = `${input.title ?? ""} ${input.brief ?? ""}`.toLowerCase();
		if (text.includes("typescript")) langs.add("typescript");
		if (text.includes("javascript")) langs.add("javascript");
		if (text.includes("python")) langs.add("python");
		if (text.includes("rust")) langs.add("rust");
		if (text.includes("golang") || text.includes(" go ")) langs.add("go");

		return Array.from(langs);
	}

	private static detectTools(input: TaskClassificationInput): string[] {
		const tools = new Set<string>();
		if (input.requirements?.requiredTools) {
			for (const t of input.requirements.requiredTools) {
				tools.add(t);
			}
		}

		const text = `${input.title ?? ""} ${input.brief ?? ""} ${input.description ?? ""}`.toLowerCase();
		if (text.includes("git") || input.files?.some((f) => f.includes(".git"))) {
			tools.add("git");
		}
		if (text.includes("test") || text.includes("vitest") || text.includes("jest")) {
			tools.add("test-runner");
		}
		if (text.includes("bwrap") || text.includes("sandbox") || text.includes("docker")) {
			tools.add("sandbox");
		}

		return Array.from(tools);
	}
}

export class ExecutorCapabilityRegistry {
	private profiles = new Map<string, ExecutorCapabilityProfile>();

	public register(profile: ExecutorCapabilityProfile): void {
		this.profiles.set(profile.executorId, { ...profile });
	}

	public get(executorId: string): ExecutorCapabilityProfile | undefined {
		const profile = this.profiles.get(executorId);
		return profile ? { ...profile } : undefined;
	}

	public list(): ExecutorCapabilityProfile[] {
		return Array.from(this.profiles.values()).map((p) => ({ ...p }));
	}

	public quarantine(executorId: string, _reason?: string): void {
		const profile = this.profiles.get(executorId);
		if (profile) {
			profile.isQuarantined = true;
		}
	}

	public liftQuarantine(executorId: string): void {
		const profile = this.profiles.get(executorId);
		if (profile) {
			profile.isQuarantined = false;
		}
	}

	public findEligible(requirements: TaskRequirements): {
		eligible: ExecutorCapabilityProfile[];
		rejected: { executorId: string; reasons: string[] }[];
	} {
		const eligible: ExecutorCapabilityProfile[] = [];
		const rejected: { executorId: string; reasons: string[] }[] = [];

		for (const profile of this.profiles.values()) {
			const check = checkEligibility(profile, requirements);
			if (check.eligible) {
				eligible.push({ ...profile });
			} else {
				rejected.push({
					executorId: profile.executorId,
					reasons: check.ineligibilityReasons,
				});
			}
		}

		return { eligible, rejected };
	}
}
