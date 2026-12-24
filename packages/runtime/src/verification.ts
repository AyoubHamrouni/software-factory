export * from "./verification/index.ts";

import type { VerificationEvidence, VerificationPlan, VerificationResult } from "./verification/index.ts";

export class VerificationGate {
	evaluate(plan: VerificationPlan, evidence: readonly VerificationEvidence[]): VerificationResult {
		const passingKinds = new Set(evidence.filter((item) => item.passed).map((item) => item.kind));
		const missingKinds = plan.requiredKinds.filter((kind) => !passingKinds.has(kind));
		return { passed: missingKinds.length === 0, missingKinds, evidence: [...evidence] };
	}
}
