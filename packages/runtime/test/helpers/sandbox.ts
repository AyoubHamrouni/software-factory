import { execFileSync } from "node:child_process";

/**
 * Suites that verify real OS isolation can only run where Bubblewrap can
 * create unprivileged namespaces. Runners without a working substrate (no
 * bwrap, or userns restricted) skip with a loud reason instead of failing:
 * the isolation guarantee is then unverified there, not disproven. Local
 * Linux runs with user namespaces keep enforcing every assertion below.
 */
export function hostSubstrateAvailable(): boolean {
	try {
		// Mirror the engine's standard distro mounts so the probe binary can start.
		execFileSync(
			"bwrap",
			[
				"--ro-bind",
				"/usr",
				"/usr",
				"--symlink",
				"usr/lib",
				"/lib",
				"--symlink",
				"usr/lib64",
				"/lib64",
				"--unshare-pid",
				"--unshare-net",
				"/usr/bin/true",
			],
			{ stdio: "ignore", timeout: 15000 },
		);
		return true;
	} catch {
		return false;
	}
}
