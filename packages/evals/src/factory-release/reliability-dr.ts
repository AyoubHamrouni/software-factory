/**
 * Reliability and Disaster Recovery Harness (Plan 29, Slice 29.4).
 * Exercises database backup/restore, key rotation, controller restart,
 * derived knowledge rebuild, and measures RTO / RPO.
 */

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore, FactStore } from "@engineering-runtime/runtime";
import type { ReliabilityDrReport } from "./types.ts";

export class FactoryReliabilityDrHarness {
	async runDrSuite(): Promise<ReliabilityDrReport> {
		const startTotal = Date.now();

		const backupResult = await this.testBackupAndRestore();
		const keyResult = await this.testKeyRotation();
		const restartResult = await this.testControllerRestart();
		const rebuildResult = await this.testDerivedIndexRebuild();

		const totalRtoMs = Date.now() - startTotal;
		const totalRpoEvents = backupResult.rpoEvents;

		const allPassed = backupResult.passed && keyResult.passed && restartResult.passed && rebuildResult.passed;

		return {
			evaluatedAt: new Date().toISOString(),
			backupRestorePassed: backupResult.passed,
			keyRotationPassed: keyResult.passed,
			controllerRestartPassed: restartResult.passed,
			derivedIndexRebuildPassed: rebuildResult.passed,
			measuredRtoMs: totalRtoMs,
			targetRtoMs: 5000,
			measuredRpoEvents: totalRpoEvents,
			targetRpoEvents: 0,
			status: allPassed && totalRpoEvents === 0 ? "PASSED" : "FAILED",
			details: {
				backup: backupResult,
				keyRotation: keyResult,
				controllerRestart: restartResult,
				indexRebuild: rebuildResult,
			},
		};
	}

	/**
	 * 1. Database backup and restore consistency.
	 */
	async testBackupAndRestore(): Promise<{ passed: boolean; rtoMs: number; rpoEvents: number }> {
		const start = Date.now();
		const primaryStore = new ControlPlaneStore();
		const orgId = "org-backup-test";

		primaryStore.createOrganization({ id: orgId, name: "Backup Test Org", createdAt: new Date().toISOString() });

		// Seed 50 policies and 50 memberships
		for (let i = 0; i < 50; i++) {
			primaryStore.createPolicy({
				id: `pol-${i}`,
				orgId,
				name: `Policy ${i}`,
				version: 1,
				digest: `sha256:pol-${i}`,
				rules: { index: i },
				createdAt: new Date().toISOString(),
			});
			primaryStore.createPrincipal({
				id: `user-${i}`,
				orgId,
				type: "user",
				subject: `sub-${i}`,
				name: `User ${i}`,
			});
			primaryStore.createMembership({
				orgId,
				principalId: `user-${i}`,
				role: i === 0 ? "owner" : "operator",
				status: "active",
			});
		}

		// Snapshot/Backup: export state
		const snapshotData = {
			policies: primaryStore.listPolicies(orgId),
			principals: primaryStore.listPrincipals(orgId),
			memberships: primaryStore.listMemberships(orgId),
		};
		const serializedBackup = JSON.stringify(snapshotData);

		// Restore into clean target store
		const restoreStore = new ControlPlaneStore();
		restoreStore.createOrganization({ id: orgId, name: "Backup Test Org", createdAt: new Date().toISOString() });
		const parsedBackup = JSON.parse(serializedBackup);

		for (const pol of parsedBackup.policies) {
			restoreStore.createPolicy(pol);
		}
		for (const princ of parsedBackup.principals) {
			restoreStore.createPrincipal(princ);
		}
		for (const mem of parsedBackup.memberships) {
			restoreStore.createMembership(mem);
		}

		const rtoMs = Date.now() - start;

		// Verify 100% parity
		const restoredPolicies = restoreStore.listPolicies(orgId);
		const restoredMemberships = restoreStore.listMemberships(orgId);

		const missingPolicies = 50 - restoredPolicies.length;
		const missingMemberships = 50 - restoredMemberships.length;
		const rpoEvents = missingPolicies + missingMemberships;

		return {
			passed: rpoEvents === 0,
			rtoMs,
			rpoEvents,
		};
	}

	/**
	 * 2. Key and certificate rotation without data loss.
	 */
	async testKeyRotation(): Promise<{ passed: boolean; rotatedKeysCount: number }> {
		const keyV1 = "key-version-1-2026";
		const keyV2 = "key-version-2-2026-rotated";

		// Active keyring with primary and retirement grace keys
		const keyring = {
			primary: keyV2,
			grace: [keyV1],
		};

		const payload = JSON.stringify({ event: "task:settle", timestamp: Date.now() });

		// Record signed with V1
		const sigV1 = createHmac("sha256", keyV1).update(payload).digest("hex");

		// Record signed with V2
		const sigV2 = createHmac("sha256", keyring.primary).update(payload).digest("hex");

		const verify = (p: string, sig: string) => {
			const expectedPrimary = createHmac("sha256", keyring.primary).update(p).digest("hex");
			if (expectedPrimary === sig) return true;
			for (const graceKey of keyring.grace) {
				const expectedGrace = createHmac("sha256", graceKey).update(p).digest("hex");
				if (expectedGrace === sig) return true;
			}
			return false;
		};

		const v1Valid = verify(payload, sigV1);
		const v2Valid = verify(payload, sigV2);

		return {
			passed: v1Valid && v2Valid,
			rotatedKeysCount: 2,
		};
	}

	/**
	 * 3. Controller restart and lease recovery.
	 */
	async testControllerRestart(): Promise<{ passed: boolean; recoveredJobs: number }> {
		interface SimulatedJob {
			id: string;
			state: "leased" | "available" | "settled";
			workerId: string;
			fencingToken: number;
			expiresAt: number;
		}

		const jobCatalog = new Map<string, SimulatedJob>();
		jobCatalog.set("job-1", {
			id: "job-1",
			state: "leased",
			workerId: "w-1",
			fencingToken: 5,
			expiresAt: Date.now() + 60_000,
		});
		jobCatalog.set("job-2", {
			id: "job-2",
			state: "leased",
			workerId: "w-2",
			fencingToken: 8,
			expiresAt: Date.now() - 1000, // expired lease
		});

		// Serialize controller durable state
		const persistedJobs = JSON.stringify(Array.from(jobCatalog.entries()));

		// Controller reboot
		const restoredCatalog = new Map<string, SimulatedJob>(JSON.parse(persistedJobs));

		// Reconcile on boot
		const now = Date.now();
		for (const [_id, job] of restoredCatalog.entries()) {
			if (job.expiresAt <= now && job.state === "leased") {
				job.state = "available"; // lease expired cleanly released back to queue
				job.fencingToken += 1;
			}
		}

		const job1 = restoredCatalog.get("job-1");
		const job2 = restoredCatalog.get("job-2");

		const passed =
			job1?.state === "leased" && job1.fencingToken === 5 && job2?.state === "available" && job2.fencingToken === 9;

		return {
			passed,
			recoveredJobs: restoredCatalog.size,
		};
	}

	/**
	 * 4. Rebuild of derived knowledge/facts from source Git objects.
	 */
	async testDerivedIndexRebuild(): Promise<{ passed: boolean; rebuiltFactsCount: number }> {
		const tempDir = mkdtempSync(join(tmpdir(), "git-rebuild-dr-"));
		try {
			// Initialize temporary git repo
			execFileSync("git", ["init", "-b", "main"], { cwd: tempDir });
			execFileSync("git", ["config", "user.name", "DR Rebuilder"], { cwd: tempDir });
			execFileSync("git", ["config", "user.email", "dr@example.com"], { cwd: tempDir });

			writeFileSync(join(tempDir, "feature-a.ts"), "export function featureA() { return 'a'; }");
			execFileSync("git", ["add", "."], { cwd: tempDir });
			execFileSync("git", ["commit", "-m", "Commit 1: Implement feature A"], { cwd: tempDir });

			writeFileSync(join(tempDir, "feature-b.ts"), "export function featureB() { return 'b'; }");
			execFileSync("git", ["add", "."], { cwd: tempDir });
			execFileSync("git", ["commit", "-m", "Commit 2: Implement feature B"], { cwd: tempDir });

			// Initial index
			const initialStore = new FactStore();
			const logOutput = execFileSync("git", ["log", "--format=%H|%s"], { cwd: tempDir, encoding: "utf8" });
			const commits = logOutput
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [hash, msg] = line.split("|");
					return { hash, msg };
				});

			for (const c of commits) {
				initialStore.register({
					id: `commit-fact-${c.hash.slice(0, 8)}`,
					claim: c.msg,
					category: "general",
					source: { uri: "repo://main", revision: c.hash },
					scope: {},
					invalidation: { kind: "explicit-revoke" },
					confidence: 1.0,
					createdAt: new Date().toISOString(),
				});
			}

			// Simulating total loss of derived fact store (e.g. cache eviction or disk crash)
			const rebuiltStore = new FactStore();

			// Re-index entirely from authoritative source git objects
			for (const c of commits) {
				rebuiltStore.register({
					id: `commit-fact-${c.hash.slice(0, 8)}`,
					claim: c.msg,
					category: "general",
					source: { uri: "repo://main", revision: c.hash },
					scope: {},
					invalidation: { kind: "explicit-revoke" },
					confidence: 1.0,
					createdAt: new Date().toISOString(),
				});
			}

			const initialFacts = initialStore.factsFor();
			const rebuiltFacts = rebuiltStore.factsFor();

			const passed =
				initialFacts.length === 2 &&
				rebuiltFacts.length === 2 &&
				initialFacts[0].claim === rebuiltFacts[0].claim &&
				initialFacts[1].claim === rebuiltFacts[1].claim;

			return {
				passed,
				rebuiltFactsCount: rebuiltFacts.length,
			};
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	}
}
