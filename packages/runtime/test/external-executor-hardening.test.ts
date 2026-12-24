import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineeringTaskSnapshot, SubtaskDelegationContract } from "../src/task-store.ts";
import {
	buildIsolatedEnv,
	DEFAULT_ALLOWED_AMBIENT_ENV_KEYS,
	ExternalExecutorAdapter,
	type ExternalExecutorOutputMetadata,
	parseNdjsonEvents,
	probeCliCapabilities,
} from "../src/worker/external-executor.ts";
import type { WorkerHandoffPackage } from "../src/worker/protocol.ts";

describe("Plan 22.2: External Executor Hardening", () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "eng-ext-hardening-"));
	});

	afterEach(() => {
		try {
			rmSync(tempRoot, { recursive: true, force: true });
		} catch {}
	});

	function createSampleHandoff(taskId: string): WorkerHandoffPackage {
		const snapshot: EngineeringTaskSnapshot = {
			schemaVersion: 2,
			id: taskId,
			objective: "Test external executor hardening",
			status: "active",
			workspace: { cwd: tempRoot },
			version: 1,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			sessions: [],
			inputs: [],
			runs: {},
			artifacts: {},
			executions: {},
			verifications: {},
			context: [],
			observations: [],
			compactions: {},
			runDecisions: {},
			extensionObservations: {},
			opaqueContinuations: {},
		};

		const contract: SubtaskDelegationContract = {
			objective: "Execute slice 22.2",
			authority: {
				capabilities: ["filesystem.read"],
			},
			expectedEvidence: [],
		};

		return {
			protocolVersion: "1.0",
			taskId,
			snapshot,
			contract,
			artifacts: {},
		};
	}

	describe("1. Environment & Credential Isolation", () => {
		it("buildIsolatedEnv retains only allowlisted keys and sets NODE_ENV=production", () => {
			expect(DEFAULT_ALLOWED_AMBIENT_ENV_KEYS).toEqual(["PATH", "HOME", "USER", "TMPDIR", "LANG", "TERM", "SHELL"]);
			const ambient = {
				PATH: "/bin:/usr/bin",
				HOME: "/home/test",
				USER: "testuser",
				TMPDIR: "/tmp",
				LANG: "en_US.UTF-8",
				TERM: "xterm",
				SHELL: "/bin/bash",
				SECRET_TOKEN_XYZ: "leaked_secret_token",
				AWS_SECRET_ACCESS_KEY: "secret_aws_key",
				ANTHROPIC_API_KEY: "sk-ant-secret",
			};

			const isolated = buildIsolatedEnv(ambient, {
				CUSTOM_EXPLICIT_GRANT: "allowed_grant",
			});

			expect(isolated.SECRET_TOKEN_XYZ).toBeUndefined();
			expect(isolated.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(isolated.ANTHROPIC_API_KEY).toBeUndefined();

			expect(isolated.PATH).toBe("/bin:/usr/bin");
			expect(isolated.HOME).toBe("/home/test");
			expect(isolated.USER).toBe("testuser");
			expect(isolated.TMPDIR).toBe("/tmp");
			expect(isolated.LANG).toBe("en_US.UTF-8");
			expect(isolated.TERM).toBe("xterm");
			expect(isolated.SHELL).toBe("/bin/bash");
			expect(isolated.NODE_ENV).toBe("production");
			expect(isolated.CUSTOM_EXPLICIT_GRANT).toBe("allowed_grant");
		});

		it("prevents arbitrary ambient process.env from leaking into spawned external process", async () => {
			const leakKey = "SECRET_TOKEN_LEAK_TEST_22_2";
			process.env[leakKey] = "danger_super_secret";

			const scriptPath = join(tempRoot, "env-test.sh");
			const script = `#!/bin/sh
echo "{\\"type\\":\\"env\\",\\"leak\\":\\"$SECRET_TOKEN_LEAK_TEST_22_2\\",\\"explicit\\":\\"$EXPLICIT_CREDENTIAL\\",\\"node_env\\":\\"$NODE_ENV\\"}"
exit 0
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			try {
				const adapter = new ExternalExecutorAdapter({
					cliBinary: scriptPath,
					workingDirectory: tempRoot,
					env: {
						EXPLICIT_CREDENTIAL: "safe_granted_token",
					},
				});

				const handoff = createSampleHandoff("task-env-leak");
				const result = await adapter.execute(handoff);

				expect(result.status).toBe("completed");
				const output = result.output as ExternalExecutorOutputMetadata;
				expect(output.events.length).toBe(1);
				const envEvent = output.events[0] as Record<string, unknown>;

				// Secret must be empty / not present in spawned child process
				expect(envEvent.leak).toBe("");
				// Explicit credential must be present
				expect(envEvent.explicit).toBe("safe_granted_token");
				// NODE_ENV must be production
				expect(envEvent.node_env).toBe("production");
			} finally {
				delete process.env[leakKey];
			}
		});
	});

	describe("2. Output Bounds & Truncation", () => {
		it("enforces maxOutputBytes and records truncation metadata cleanly", async () => {
			const scriptPath = join(tempRoot, "large-output.sh");
			// Script outputs 100 lines of 50 chars each (~5000 bytes)
			const script = `#!/bin/sh
for i in $(seq 1 100); do
  echo "line-$i-012345678901234567890123456789012345678901234"
done
exit 0
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			const limit = 500;
			const adapter = new ExternalExecutorAdapter({
				cliBinary: scriptPath,
				workingDirectory: tempRoot,
				limits: {
					maxOutputBytes: limit,
				},
			});

			const handoff = createSampleHandoff("task-truncation");
			const result = await adapter.execute(handoff);

			expect(result.status).toBe("completed");
			const output = result.output as ExternalExecutorOutputMetadata;
			expect(output.truncated).toBe(true);
			expect(output.truncatedBytes).toBeGreaterThan(0);
			expect(output.rawStdoutLength).toBeLessThanOrEqual(limit);

			const artifact = result.artifacts.find((a) => a.id.includes("stdout"));
			expect(artifact).toBeDefined();
			expect(Buffer.byteLength(artifact!.content, "utf8")).toBeLessThanOrEqual(limit);
		});

		it("does not truncate when output is within maxOutputBytes limit", async () => {
			const scriptPath = join(tempRoot, "small-output.sh");
			const script = `#!/bin/sh
echo '{"type":"message","text":"short output"}'
exit 0
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			const adapter = new ExternalExecutorAdapter({
				cliBinary: scriptPath,
				workingDirectory: tempRoot,
			});

			const handoff = createSampleHandoff("task-no-truncation");
			const result = await adapter.execute(handoff);

			expect(result.status).toBe("completed");
			const output = result.output as ExternalExecutorOutputMetadata;
			expect(output.truncated).toBe(false);
			expect(output.truncatedBytes).toBe(0);
		});
	});

	describe("3. Structured Output Parsing & Event Resilience", () => {
		it("safely parses NDJSON events and handles malformed lines without dropping output", () => {
			const ndjson = [
				'{"type":"step","step":1}',
				"MALFORMED_NON_JSON_LINE_WARNING",
				'{"type":"message","text":"Working on issue"}',
				"{broken-json-start: true",
				'{"type":"usage","inputTokens":150,"outputTokens":75,"costUsd":0.003}',
			].join("\n");

			const { events, usage } = parseNdjsonEvents(ndjson);

			expect(events.length).toBe(5);
			expect(events[0]).toEqual({ type: "step", step: 1 });
			expect(events[1]).toEqual({ type: "unparsed", raw: "MALFORMED_NON_JSON_LINE_WARNING" });
			expect(events[2]).toEqual({ type: "message", text: "Working on issue" });
			expect(events[3]).toEqual({ type: "unparsed", raw: "{broken-json-start: true" });
			expect(events[4]).toEqual({ type: "usage", inputTokens: 150, outputTokens: 75, costUsd: 0.003 });

			expect(usage.inputTokens).toBe(150);
			expect(usage.outputTokens).toBe(75);
			expect(usage.costUsd).toBe(0.003);
			// Fields not reported must remain null and NEVER be coerced to 0
			expect(usage.totalTokens).toBeNull();
			expect(usage.durationMs).toBeNull();
		});

		it("returns null for all telemetry fields when external CLI does not report usage", () => {
			const ndjson = '{"type":"message","content":"No usage data here"}\n';
			const { usage } = parseNdjsonEvents(ndjson);

			expect(usage.inputTokens).toBeNull();
			expect(usage.outputTokens).toBeNull();
			expect(usage.totalTokens).toBeNull();
			expect(usage.costUsd).toBeNull();
			expect(usage.durationMs).toBeNull();
		});

		it("resiliently parses CLI output containing mixed valid and invalid events in live execution", async () => {
			const scriptPath = join(tempRoot, "mixed-output.sh");
			const script = `#!/bin/sh
echo '{"type":"step","index":1}'
echo 'Warning: unstructured debug log from plugin'
echo '{"type":"step","index":2}'
echo '{"type":"usage","inputTokens":200,"outputTokens":100}'
exit 0
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			const adapter = new ExternalExecutorAdapter({
				cliBinary: scriptPath,
				workingDirectory: tempRoot,
			});

			const handoff = createSampleHandoff("task-mixed-output");
			const result = await adapter.execute(handoff);

			expect(result.status).toBe("completed");
			const output = result.output as ExternalExecutorOutputMetadata;
			expect(output.events.length).toBe(4);
			expect(output.events[0]).toEqual({ type: "step", index: 1 });
			expect(output.events[1]).toEqual({ type: "unparsed", raw: "Warning: unstructured debug log from plugin" });
			expect(output.events[2]).toEqual({ type: "step", index: 2 });
			expect(output.usage.inputTokens).toBe(200);
			expect(output.usage.outputTokens).toBe(100);
			expect(output.usage.costUsd).toBeNull();
		});
	});

	describe("4. Runtime CLI Validation & Probing", () => {
		it("probeCliCapabilities checks valid binary and extracts version", async () => {
			const scriptPath = join(tempRoot, "mock-cli-version.sh");
			const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "mock-agent 2.4.0 (x86_64-linux)"
  exit 0
fi
exit 1
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			const probe = await probeCliCapabilities(scriptPath);
			expect(probe.available).toBe(true);
			expect(probe.binaryPath).toBe(scriptPath);
			expect(probe.version).toBe("mock-agent 2.4.0 (x86_64-linux)");
			expect(probe.error).toBeUndefined();

			const adapter = new ExternalExecutorAdapter({
				cliBinary: scriptPath,
			});
			const methodProbe = await adapter.probeCapabilities();
			expect(methodProbe.available).toBe(true);
			expect(methodProbe.version).toBe("mock-agent 2.4.0 (x86_64-linux)");
		});

		it("probeCliCapabilities returns available=false for non-existent binary", async () => {
			const nonExistent = join(tempRoot, "non-existent-binary");
			const probe = await probeCliCapabilities(nonExistent);

			expect(probe.available).toBe(false);
			expect(probe.binaryPath).toBe(nonExistent);
			expect(probe.version).toBeNull();
			expect(probe.error).toContain("External executor CLI binary not found");
		});

		it("probeCliCapabilities returns available=false when --version exits with non-zero code", async () => {
			const scriptPath = join(tempRoot, "failing-version.sh");
			const script = `#!/bin/sh
echo "Version probe unsupported" >&2
exit 127
`;
			writeFileSync(scriptPath, script, { mode: 0o755 });

			const probe = await probeCliCapabilities(scriptPath);
			expect(probe.available).toBe(false);
			expect(probe.version).toBeNull();
			expect(probe.error).toContain("CLI exited with code 127");
		});
	});

	describe("5. Host Integration", () => {
		it("delegates execution to executionHost when provided in options", async () => {
			const mockHostExecute = vi.fn().mockImplementation(async (_request, onOutput) => {
				onOutput?.("stdout", '{"type":"message","text":"Executed inside execution host"}\n');
				return {
					request_id: "req-mock-host",
					exit_code: 0,
					signal: null,
					duration_ms: 50,
					confinement: {
						engine: "bwrap",
						engine_version: "0.8.0",
						network_isolated: true,
						filesystem_isolated: true,
						process_isolated: true,
						ro_mounts: [],
						rw_mounts: [],
					},
					output_truncated: false,
					error: null,
				};
			});

			const mockHostClient = {
				execute: mockHostExecute,
			} as any;

			// cliBinary exists in tempRoot
			const dummyBinary = join(tempRoot, "dummy-cli.sh");
			writeFileSync(dummyBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			const adapter = new ExternalExecutorAdapter({
				cliBinary: dummyBinary,
				workingDirectory: tempRoot,
				executionHost: mockHostClient,
			});

			const handoff = createSampleHandoff("task-host-exec");
			const result = await adapter.execute(handoff);

			expect(mockHostExecute).toHaveBeenCalledTimes(1);
			expect(result.status).toBe("completed");
			expect(result.artifacts.length).toBe(1);
			expect(result.artifacts[0].content).toContain("Executed inside execution host");
			const output = result.output as ExternalExecutorOutputMetadata;
			expect(output.events.length).toBe(1);
			expect(output.events[0]).toEqual({ type: "message", text: "Executed inside execution host" });
		});

		it("handles host execution failure or truncation cleanly", async () => {
			const mockHostExecute = vi.fn().mockImplementation(async (_request, onOutput) => {
				onOutput?.("stderr", "Host error details\n");
				return {
					request_id: "req-mock-fail",
					exit_code: 1,
					signal: null,
					duration_ms: 10,
					confinement: {
						engine: "bwrap",
						engine_version: "0.8.0",
						network_isolated: true,
						filesystem_isolated: true,
						process_isolated: true,
						ro_mounts: [],
						rw_mounts: [],
					},
					output_truncated: true,
					error: "Simulated sandbox violation",
				};
			});

			const mockHostClient = {
				execute: mockHostExecute,
			} as any;

			const dummyBinary = join(tempRoot, "dummy-cli.sh");
			writeFileSync(dummyBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			const adapter = new ExternalExecutorAdapter({
				cliBinary: dummyBinary,
				workingDirectory: tempRoot,
			});

			const handoff = createSampleHandoff("task-host-fail");
			const result = await adapter.execute(handoff, { executionHost: mockHostClient });

			expect(mockHostExecute).toHaveBeenCalledTimes(1);
			expect(result.status).toBe("failed");
			expect(result.reason).toContain("Execution host error: Simulated sandbox violation");
			const output = result.output as ExternalExecutorOutputMetadata;
			expect(output.truncated).toBe(true);
		});
	});
});
