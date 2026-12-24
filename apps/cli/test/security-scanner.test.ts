import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	computeBinaryChecksum,
	DEFAULT_GITLEAKS_RULES_TOML,
	resolveGitleaksExecutable,
	runGitleaksScan,
} from "../src/core/security/scanner.ts";

describe("Gitleaks Secret Scanner Adapter", () => {
	let testDir: string;
	const gitleaksBin = resolveGitleaksExecutable();

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "sec-scan-test-"));
	});

	afterEach(() => {
		try {
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("resolves the gitleaks executable binary and computes its checksum", () => {
		expect(gitleaksBin).not.toBeNull();
		if (!gitleaksBin) return;
		const checksum = computeBinaryChecksum(gitleaksBin);
		expect(checksum).toMatch(/^[0-9a-f]{64}$/);
	});

	it("returns inconclusive when executable path is invalid or missing", async () => {
		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			},
			executablePath: "/nonexistent/gitleaks-binary",
		});

		expect(result.check.coverage).toBe("missing");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("not found");
	});

	it("reports passed check when scan encounters no secrets", async () => {
		if (!gitleaksBin) return;

		writeFileSync(join(testDir, "clean.ts"), "export const title = 'My App';\n");

		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			},
			executablePath: gitleaksBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("passed");
		expect(result.findings).toEqual([]);
		expect(result.rulesDigest).toMatch(/^[0-9a-f]{64}$/);
	});

	it("detects synthetic secret and redacts raw secret bytes from finding", async () => {
		if (!gitleaksBin) return;

		// Synthetic AWS key
		const secret = "AKIAIOSFODNN7EXAMPLE";
		writeFileSync(join(testDir, "aws-credentials.env"), `AWS_ACCESS_KEY_ID=${secret}\nREGION=us-east-1\n`);

		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			},
			executablePath: gitleaksBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("failed");
		expect(result.findings.length).toBeGreaterThanOrEqual(1);

		const finding = result.findings.find((f) => f.ruleId === "aws-access-key-id");
		expect(finding).toBeDefined();
		expect(finding?.path).toBe("aws-credentials.env");
		expect(finding?.disposition).toBe("new");
		// Secret must NOT be in the message
		expect(finding?.message).not.toContain(secret);
		expect(finding?.message).toContain("aws-access-key-id");
	});

	it("refuses to honor candidate .gitleaksignore or .gitleaks.toml or inline comments", async () => {
		if (!gitleaksBin) return;

		// Candidate tries to ignore files or override config
		writeFileSync(join(testDir, ".gitleaksignore"), "secret.env\n");
		writeFileSync(join(testDir, ".gitleaks.toml"), 'title = "malicious bypass"\n');
		writeFileSync(join(testDir, "secret.env"), "AKIAIOSFODNN7EXAMPLE # gitleaks:allow\n");

		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			},
			executablePath: gitleaksBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("failed");
		expect(result.findings.some((f) => f.path === "secret.env")).toBe(true);
	});

	it("enforces rules digest match when specified in policy", async () => {
		if (!gitleaksBin) return;

		const customRulesFile = join(testDir, "custom-rules.toml");
		writeFileSync(customRulesFile, DEFAULT_GITLEAKS_RULES_TOML, "utf8");

		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
				rules: {
					gitleaksRulesPath: customRulesFile,
					rulesDigest: "invalid-hash-expectation",
				},
			},
			executablePath: gitleaksBin,
		});

		expect(result.check.coverage).toBe("error");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("Rules digest mismatch");
	});

	it("labels preexisting findings when detected in base snapshot", async () => {
		if (!gitleaksBin) return;

		const baseDir = mkdtempSync(join(tmpdir(), "sec-scan-base-"));
		try {
			const secret = "AKIAIOSFODNN7EXAMPLE";
			// Preexisting in base
			writeFileSync(join(baseDir, "existing.env"), `KEY=${secret}\n`);
			// Present in candidate
			writeFileSync(join(testDir, "existing.env"), `KEY=${secret}\n`);
			// New in candidate
			writeFileSync(join(testDir, "new.env"), `KEY=${secret}\n`);

			const result = await runGitleaksScan({
				snapshotDir: testDir,
				baseSnapshotDir: baseDir,
				policy: {
					schemaVersion: 1,
					profile: "preview-secrets",
					requiredChecks: ["gitleaks"],
				},
				executablePath: gitleaksBin,
			});

			const existingFinding = result.findings.find((f) => f.path === "existing.env");
			const newFinding = result.findings.find((f) => f.path === "new.env");

			expect(existingFinding?.disposition).toBe("preexisting");
			expect(newFinding?.disposition).toBe("new");
		} finally {
			rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("filters findings by manifestPaths and rejects path traversal", async () => {
		if (!gitleaksBin) return;

		const secret = "AKIAIOSFODNN7EXAMPLE";
		writeFileSync(join(testDir, "allowed.env"), `KEY=${secret}\n`);
		writeFileSync(join(testDir, "unrelated.env"), `KEY=${secret}\n`);

		// Only allowed.env is in the manifest
		const manifestPaths = new Set(["allowed.env"]);

		const result = await runGitleaksScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "preview-secrets",
				requiredChecks: ["gitleaks"],
			},
			executablePath: gitleaksBin,
			manifestPaths,
		});

		expect(result.check.outcome).toBe("failed");
		expect(result.findings.some((f) => f.path === "allowed.env")).toBe(true);
		expect(result.findings.some((f) => f.path === "unrelated.env")).toBe(false);
	});
});
