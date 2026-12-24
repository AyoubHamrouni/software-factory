/**
 * Runtime capability and profile definitions.
 * Governed by Milestone 3 Product Direction Decision (RFC-2026-10-11-01).
 */

export type RuntimeProfile =
	| "security-cli-core" // Path A: Local CLI + Rust Bubblewrap
	| "task-governance-engine" // Path B: Local Task Store + Rust Host + Capability Enforcer
	| "headless-ci-gate" // Path C: Non-interactive CI verification + Webhooks
	| "open-source-reference"; // Path D: All modules accessible for research / evals

const PROFILE_CAPABILITY_MATRIX: Record<RuntimeProfile, Set<string>> = {
	"security-cli-core": new Set([
		"task-store",
		"capability-policy",
		"execution",
		"host-bubblewrap",
		"verification",
		"context-compiler",
		"artifact-store",
	]),
	"task-governance-engine": new Set([
		"task-store",
		"capability-policy",
		"execution",
		"host-bubblewrap",
		"verification",
		"context-compiler",
		"artifact-store",
		"governed-loop",
	]),
	"headless-ci-gate": new Set([
		"task-store",
		"capability-policy",
		"execution",
		"verification",
		"artifact-store",
		"automation-webhook",
	]),
	"open-source-reference": new Set([
		"task-store",
		"capability-policy",
		"execution",
		"host-bubblewrap",
		"verification",
		"context-compiler",
		"artifact-store",
		"remote-workers",
		"control-plane",
		"automation",
		"knowledge",
		"routing",
		"server",
		"sdk",
	]),
};

export function getActiveRuntimeProfile(): RuntimeProfile {
	const envProfile = process.env.ENGINEERING_RUNTIME_PROFILE;
	if (
		envProfile === "security-cli-core" ||
		envProfile === "task-governance-engine" ||
		envProfile === "headless-ci-gate" ||
		envProfile === "open-source-reference"
	) {
		return envProfile;
	}
	// Default to Path A selected profile
	return "security-cli-core";
}

export function isCapabilityAllowed(capability: string, profile?: RuntimeProfile): boolean {
	const activeProfile = profile ?? getActiveRuntimeProfile();
	const allowed = PROFILE_CAPABILITY_MATRIX[activeProfile];
	return allowed ? allowed.has(capability) : false;
}

export function assertCapabilityAllowed(capability: string, profile?: RuntimeProfile): void {
	const activeProfile = profile ?? getActiveRuntimeProfile();
	if (!isCapabilityAllowed(capability, activeProfile)) {
		throw new Error(
			`[ARCH-GUARD] Capability '${capability}' is disabled under active profile '${activeProfile}'. ` +
				`The active profile lists what is available: ${[...PROFILE_CAPABILITY_MATRIX[activeProfile]].join(", ")}.`,
		);
	}
}
