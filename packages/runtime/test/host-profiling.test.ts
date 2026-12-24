import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

interface SpawnLatencyStats {
	samples: number[];
	min: number;
	max: number;
	avg: number;
	p95: number;
}

function calculateStats(samples: number[]): SpawnLatencyStats {
	const sorted = [...samples].sort((a, b) => a - b);
	const min = sorted[0];
	const max = sorted[sorted.length - 1];
	const avg = sorted.reduce((sum, s) => sum + s, 0) / sorted.length;
	const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
	const p95 = sorted[p95Index];
	return { samples: sorted, min, max, avg, p95 };
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Host Boundary Profiling & Feasibility", () => {
	it("measures spawn latency across multiple process invocations", async () => {
		const iterations = 20;
		const samples: number[] = [];

		for (let i = 0; i < iterations; i++) {
			const start = performance.now();
			await new Promise<void>((resolve, reject) => {
				const child = spawn("bash", ["-c", "echo -n ok"], {
					stdio: ["ignore", "pipe", "ignore"],
				});

				let output = "";
				child.stdout.on("data", (chunk) => {
					output += chunk.toString();
				});

				child.on("error", reject);
				child.on("close", (code) => {
					if (code === 0 && output === "ok") {
						resolve();
					} else {
						reject(new Error(`Exit code: ${code}, output: ${output}`));
					}
				});
			});
			const duration = performance.now() - start;
			samples.push(duration);
		}

		const stats = calculateStats(samples);
		// Node process spawn latency on Linux x86_64 should be well within interactive bounds (< 30ms avg)
		expect(stats.avg).toBeLessThan(30);
		expect(stats.p95).toBeLessThan(50);
		expect(samples.length).toBe(iterations);
	});

	it("verifies 100% kill reliability for process trees using process group supervision", async () => {
		const runs = 5;

		for (let run = 0; run < runs; run++) {
			let childPids: number[] = [];
			let parentPid: number | undefined;

			await new Promise<void>((resolve, reject) => {
				// Spawn bash with detached process group, launching background children
				const child = spawn("bash", ["-c", 'sleep 60 & pid1=$!; sleep 60 & pid2=$!; echo "$pid1 $pid2"; wait'], {
					detached: true,
					stdio: ["ignore", "pipe", "ignore"],
				});

				parentPid = child.pid;
				if (!parentPid) {
					reject(new Error("Failed to obtain child process PID"));
					return;
				}

				let stdoutData = "";
				child.stdout.on("data", (chunk) => {
					stdoutData += chunk.toString();
					const trimmed = stdoutData.trim();
					const parts = trimmed.split(/\s+/);
					if (parts.length === 2 && parts.every((p) => /^\d+$/.test(p))) {
						childPids = parts.map(Number);
						resolve();
					}
				});

				child.on("error", reject);
			});

			expect(parentPid).toBeDefined();
			expect(childPids.length).toBe(2);

			// Verify parent and background children are alive
			expect(isPidAlive(parentPid!)).toBe(true);
			for (const pid of childPids) {
				expect(isPidAlive(pid)).toBe(true);
			}

			// Terminate the entire process group with SIGKILL
			process.kill(-parentPid!, "SIGKILL");

			// Allow brief window for OS to reap
			let allDead = false;
			for (let attempt = 0; attempt < 20; attempt++) {
				await delay(10);
				const parentAlive = isPidAlive(parentPid!);
				const childrenAlive = childPids.some((pid) => isPidAlive(pid));
				if (!parentAlive && !childrenAlive) {
					allDead = true;
					break;
				}
			}

			expect(allDead).toBe(true);
			expect(isPidAlive(parentPid!)).toBe(false);
			for (const pid of childPids) {
				expect(isPidAlive(pid)).toBe(false);
			}
		}
	});

	it("verifies strict secret containment under explicit environment isolation", async () => {
		// Set dummy secrets in the host process environment
		const secretKey = "CRITICAL_PARENT_SECRET_KEY";
		const secretVal = "super-secret-parent-token-xyz-123";
		const apiKey = "HOST_INTERNAL_DB_PASSWORD";
		const apiVal = "production-creds-dont-leak";

		process.env[secretKey] = secretVal;
		process.env[apiKey] = apiVal;

		try {
			// Spawn child process with explicit sanitized env
			const sanitizedEnv: NodeJS.ProcessEnv = {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				SAFE_ALLOWED_VAR: "explicitly-permitted-value",
			};

			const output = await new Promise<string>((resolve, reject) => {
				const child = spawn("bash", ["-c", "env"], {
					env: sanitizedEnv,
					stdio: ["ignore", "pipe", "pipe"],
				});

				let accumulated = "";
				child.stdout.on("data", (chunk) => {
					accumulated += chunk.toString();
				});
				child.on("error", reject);
				child.on("close", (code) => {
					if (code === 0) {
						resolve(accumulated);
					} else {
						reject(new Error(`Failed with code ${code}`));
					}
				});
			});

			// Verify sanitized environment contains only allowed variables
			expect(output).toContain("SAFE_ALLOWED_VAR=explicitly-permitted-value");
			// Verify host secrets are strictly absent from child environment
			expect(output).not.toContain(secretKey);
			expect(output).not.toContain(secretVal);
			expect(output).not.toContain(apiKey);
			expect(output).not.toContain(apiVal);
		} finally {
			delete process.env[secretKey];
			delete process.env[apiKey];
		}
	});

	it("handles timeout cancellation reliably without hanging or orphaned processes", async () => {
		const timeoutMs = 150;
		const startTime = performance.now();
		let targetPid: number | undefined;

		const executionPromise = new Promise<{ code: number | null; cancelled: boolean }>((resolve, reject) => {
			const child = spawn("bash", ["-c", "sleep 30"], {
				detached: true,
				stdio: ["ignore", "ignore", "ignore"],
			});

			targetPid = child.pid;
			if (!targetPid) {
				reject(new Error("Missing pid"));
				return;
			}

			const timer = setTimeout(() => {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch {
					// already dead
				}
			}, timeoutMs);

			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code, cancelled: true });
			});
			child.on("error", reject);
		});

		const result = await executionPromise;
		const duration = performance.now() - startTime;

		expect(result.cancelled).toBe(true);
		// Should complete shortly after timeoutMs, well under 2000ms
		expect(duration).toBeGreaterThanOrEqual(timeoutMs - 20);
		expect(duration).toBeLessThan(1000);

		// Verify target process is terminated
		if (targetPid) {
			await delay(20);
			expect(isPidAlive(targetPid)).toBe(false);
		}
	});
});
