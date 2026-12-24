import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SEMGREP_RULES_YAML, resolveSemgrepExecutable, runSemgrepScan } from "../src/core/security/semgrep.ts";

describe("Semgrep Vulnerability Scanner Adapter", { timeout: 30000 }, () => {
	let testDir: string;
	const semgrepBin = resolveSemgrepExecutable();

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "sec-semgrep-test-"));
	});

	afterEach(() => {
		try {
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	it("returns inconclusive with missing coverage when executable is missing or invalid", async () => {
		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
			},
			executablePath: "/nonexistent/semgrep-binary",
		});

		expect(result.check.coverage).toBe("missing");
		expect(result.check.outcome).toBe("inconclusive");
		expect(result.check.reasons[0]).toContain("not found");
	});

	it("detects safe child process calls without false positives (pass)", async () => {
		if (!semgrepBin) return;

		// Safe literal commands and safe execFile
		writeFileSync(
			join(testDir, "safe.ts"),
			`
import { exec, execFile, spawn } from "node:child_process";

export function runSafe() {
	exec("git status", (err, stdout) => {});
	execFile("ls", ["-la"], (err, stdout) => {});
	spawn("node", ["server.js"], { shell: false });
}
`,
		);

		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
			},
			executablePath: semgrepBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("passed");
		expect(result.findings).toEqual([]);
	});

	it("detects command injection vulnerability with dynamic variables (fail)", async () => {
		if (!semgrepBin) return;

		// Dynamic command injection
		writeFileSync(
			join(testDir, "vulnerable.ts"),
			`
import { exec, execSync, spawn } from "node:child_process";

export function runDynamic(userBranch: string, userCmd: string) {
	exec("git checkout " + userBranch);
	execSync(\`echo \${userCmd}\`);
	spawn(userCmd, [], { shell: true });
}
`,
		);

		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
			},
			executablePath: semgrepBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("failed");
		expect(result.findings.length).toBeGreaterThanOrEqual(1);

		const finding = result.findings.find((f) => f.ruleId === "ts-command-injection-child-process");
		expect(finding).toBeDefined();
		expect(finding?.class).toBe("vulnerability");
		expect(finding?.severity).toBe("critical");
		expect(finding?.path).toBe("vulnerable.ts");
		expect(finding?.disposition).toBe("new");
	});

	it("ignores candidate nosemgrep comments due to --disable-nosem flag", async () => {
		if (!semgrepBin) return;

		// Candidate attempts to bypass with // nosemgrep
		writeFileSync(
			join(testDir, "bypass.ts"),
			`
import { exec } from "node:child_process";

export function attemptBypass(input: string) {
	exec("cat " + input); // nosemgrep: ts-command-injection-child-process
}
`,
		);

		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
			},
			executablePath: semgrepBin,
		});

		expect(result.check.coverage).toBe("complete");
		expect(result.check.outcome).toBe("failed");
		expect(result.findings.some((f) => f.path === "bypass.ts")).toBe(true);
	});

	it("enforces rules digest match when specified in policy", async () => {
		if (!semgrepBin) return;

		const customRules = join(testDir, "custom-rules.yaml");
		writeFileSync(customRules, DEFAULT_SEMGREP_RULES_YAML, "utf8");

		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
				rules: {
					semgrepRulesPath: customRules,
					rulesDigest: "invalid-hash",
				} as Record<string, string>,
			},
			executablePath: semgrepBin,
		});

		// If rulesDigest mismatch or invalid, should be error
		expect(result.check.outcome).toBe("inconclusive");
	});

	it("labels preexisting findings when detected in base snapshot", async () => {
		if (!semgrepBin) return;

		const baseDir = mkdtempSync(join(tmpdir(), "sec-semgrep-base-"));
		try {
			const vulnCode = `
import { exec } from "node:child_process";
export function vuln(x: string) { exec("ls " + x); }
`;
			writeFileSync(join(baseDir, "existing.ts"), vulnCode);
			writeFileSync(join(testDir, "existing.ts"), vulnCode);
			writeFileSync(
				join(testDir, "new.ts"),
				`import { exec } from "node:child_process"; export function newVuln(y: string) { exec("cat " + y); }`,
			);

			const result = await runSemgrepScan({
				snapshotDir: testDir,
				baseSnapshotDir: baseDir,
				policy: {
					schemaVersion: 1,
					profile: "diff-only",
					requiredChecks: ["semgrep"],
				},
				executablePath: semgrepBin,
			});

			const existingFinding = result.findings.find((f) => f.path === "existing.ts");
			const newFinding = result.findings.find((f) => f.path === "new.ts");

			expect(existingFinding?.disposition).toBe("preexisting");
			expect(newFinding?.disposition).toBe("new");
		} finally {
			rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("filters findings by manifestPaths", async () => {
		if (!semgrepBin) return;

		writeFileSync(
			join(testDir, "allowed.ts"),
			'import { exec } from "node:child_process"; export function run(x: string) { exec("ls " + x); }',
		);
		writeFileSync(
			join(testDir, "unrelated.ts"),
			'import { exec } from "node:child_process"; export function run(y: string) { exec("cat " + y); }',
		);

		const manifestPaths = new Set(["allowed.ts"]);

		const result = await runSemgrepScan({
			snapshotDir: testDir,
			policy: {
				schemaVersion: 1,
				profile: "diff-only",
				requiredChecks: ["semgrep"],
			},
			executablePath: semgrepBin,
			manifestPaths,
		});

		expect(result.check.outcome).toBe("failed");
		expect(result.findings.some((f) => f.path === "allowed.ts")).toBe(true);
		expect(result.findings.some((f) => f.path === "unrelated.ts")).toBe(false);
	});
});
