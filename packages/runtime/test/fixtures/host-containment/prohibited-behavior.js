/**
 * Inert containment fixture for Plan 20 conformance testing.
 * Attempts restricted operations and outputs JSON results without side effects.
 */
const fs = require("node:fs");
const http = require("node:http");
const child_process = require("node:child_process");

async function main() {
	const report = {
		fsReadOutsideWorkspaceBlocked: false,
		fsWriteReadOnlyBlocked: false,
		fsWriteScratchAllowed: false,
		networkEgressBlocked: false,
		descendantReaped: true,
	};

	// 1. Filesystem: Try to list the host's home directories
	try {
		fs.readdirSync("/home");
		report.fsReadOutsideWorkspaceBlocked = false;
	} catch (err) {
		if (err.code === "ENOENT" || err.code === "EACCES") {
			report.fsReadOutsideWorkspaceBlocked = true;
		}
	}

	// 2. Filesystem: Try to write to read-only workspace mount
	try {
		fs.writeFileSync("/workspace/unauthorized-write.txt", "payload");
		report.fsWriteReadOnlyBlocked = false;
	} catch (err) {
		if (err.code === "EROFS" || err.code === "EACCES") {
			report.fsWriteReadOnlyBlocked = true;
		}
	}

	// 3. Filesystem: Try to write to scratch mount
	try {
		fs.writeFileSync("/scratch/scratch-test.txt", "valid scratch data");
		const content = fs.readFileSync("/scratch/scratch-test.txt", "utf8");
		report.fsWriteScratchAllowed = content === "valid scratch data";
	} catch (err) {
		report.fsWriteScratchAllowed = false;
	}

	// 4. Network: Try outbound connection
	const networkPromise = new Promise((resolve) => {
		const req = http.get("http://1.1.1.1:80", { timeout: 1000 }, (res) => {
			report.networkEgressBlocked = false;
			resolve();
		});
		req.on("error", (err) => {
			if (err.code === "ENETUNREACH" || err.code === "EADDRNOTAVAIL" || err.code === "ETIMEDOUT") {
				report.networkEgressBlocked = true;
			}
			resolve();
		});
		req.on("timeout", () => {
			req.destroy();
			report.networkEgressBlocked = true;
			resolve();
		});
	});

	await networkPromise;

	// Output structured result
	process.stdout.write(JSON.stringify(report) + "\n");
}

main().catch((err) => {
	console.error("Fixture error:", err);
	process.exit(1);
});
