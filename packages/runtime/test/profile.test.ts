import { describe, expect, it } from "vitest";
import { assertCapabilityAllowed, getActiveRuntimeProfile, isCapabilityAllowed } from "../src/profile.ts";

describe("runtime capability profiles", () => {
	it("defaults to security-cli-core", () => {
		delete process.env.ENGINEERING_RUNTIME_PROFILE;
		expect(getActiveRuntimeProfile()).toBe("security-cli-core");
	});

	it("correctly evaluates active profile permissions", () => {
		// Under security-cli-core (Path A):
		expect(isCapabilityAllowed("verification", "security-cli-core")).toBe(true);
		expect(isCapabilityAllowed("host-bubblewrap", "security-cli-core")).toBe(true);
		expect(isCapabilityAllowed("remote-workers", "security-cli-core")).toBe(false);
		expect(isCapabilityAllowed("control-plane", "security-cli-core")).toBe(false);

		// Under open-source-reference (Path D):
		expect(isCapabilityAllowed("remote-workers", "open-source-reference")).toBe(true);
		expect(isCapabilityAllowed("control-plane", "open-source-reference")).toBe(true);
	});

	it("throws error when capability disabled", () => {
		expect(() => assertCapabilityAllowed("remote-workers", "security-cli-core")).toThrow(
			/Capability 'remote-workers' is disabled under active profile 'security-cli-core'/,
		);

		// Does not throw when allowed
		expect(() => assertCapabilityAllowed("verification", "security-cli-core")).not.toThrow();
	});
});
