import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { validateSecurityPolicy } from "@engineering-runtime/runtime";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

describe("CI Security Templates and Runner Scripts", () => {
	const repoRoot = resolve(import.meta.dirname, "../../..");
	const workflowPath = resolve(repoRoot, ".github/workflows/security-verify.yml");
	const policyPath = resolve(repoRoot, ".github/security-policy.json");
	const shellScriptPath = resolve(import.meta.dirname, "../docs/ci/security-verify.sh");

	it("validates GitHub Actions workflow structure, permissions, and invariants", () => {
		expect(existsSync(workflowPath)).toBe(true);
		const content = readFileSync(workflowPath, "utf8");
		const parsed = YAML.parse(content);

		// Minimal permissions: contents: read only
		expect(parsed.permissions).toBeDefined();
		expect(parsed.permissions.contents).toBe("read");
		expect(parsed.permissions.write).toBeUndefined();

		// Concurrency cancel-in-progress for superseded head handling
		expect(parsed.concurrency).toBeDefined();
		expect(parsed.concurrency["cancel-in-progress"]).toBe(true);

		// Steps do not run candidate-defined package scripts
		const steps = parsed.jobs.verify.steps as Array<{ name: string; run?: string; id?: string }>;
		const runCommands = steps.filter((s) => s.run).map((s) => s.run as string);

		for (const cmd of runCommands) {
			expect(cmd).not.toMatch(/npm\s+(?:run|test|start)/);
			expect(cmd).not.toMatch(/yarn\s+(?:run|test)/);
		}

		// Immutable references passed
		const verifyStep = steps.find((s) => s.id === "security_verify");
		expect(verifyStep).toBeDefined();
		expect(verifyStep?.run).toContain("BASE_SHA");
		expect(verifyStep?.run).toContain("HEAD_SHA");
	});

	it("validates trusted default CI policy schema", () => {
		expect(existsSync(policyPath)).toBe(true);
		const raw = JSON.parse(readFileSync(policyPath, "utf8"));
		const policy = validateSecurityPolicy(raw);

		expect(policy.schemaVersion).toBe(1);
		expect(policy.profile).toBe("diff-only");
		expect(policy.requiredChecks).toEqual(["gitleaks", "semgrep"]);
	});

	it("validates provider-neutral shell script execution and input handling", () => {
		expect(existsSync(shellScriptPath)).toBe(true);
		const stat = statSync(shellScriptPath);
		// Check executable bit
		expect(stat.mode & 0o111).toBeGreaterThan(0);

		// When called without base commit, exits with code 3
		try {
			execFileSync(shellScriptPath, ["/tmp", "", "HEAD"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			expect.fail("Should have failed on missing base commit");
		} catch (err: unknown) {
			const error = err as { status?: number };
			expect(error.status).toBe(3);
		}

		// When called with missing policy file, exits with code 3
		try {
			execFileSync(shellScriptPath, ["/tmp", "base-sha", "head-sha", "/does/not/exist/policy.json"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			expect.fail("Should have failed on missing policy file");
		} catch (err: unknown) {
			const error = err as { status?: number };
			expect(error.status).toBe(3);
		}
	});
});
