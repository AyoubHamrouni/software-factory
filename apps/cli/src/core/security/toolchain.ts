export interface ToolchainSpec {
	name: string;
	minVersion?: string;
	supportedVersion?: string;
	knownChecksums?: string[];
	description: string;
}

export interface SupportedToolchainLock {
	lockVersion: 1;
	targetPlatform: {
		platform: "linux";
		arch: "x64";
		status: "certified";
	};
	experimentalPlatforms: Array<{
		platform: string;
		arch: string;
		status: "experimental";
	}>;
	scanners: {
		git: ToolchainSpec;
		gitleaks: ToolchainSpec;
		semgrep: ToolchainSpec;
	};
}

/**
 * Built-in toolchain lock recording certified versions and platform parameters
 * established during release qualification (Plan 17).
 */
export const CERTIFIED_TOOLCHAIN_LOCK: SupportedToolchainLock = {
	lockVersion: 1,
	targetPlatform: {
		platform: "linux",
		arch: "x64",
		status: "certified",
	},
	experimentalPlatforms: [
		{ platform: "linux", arch: "arm64", status: "experimental" },
		{ platform: "darwin", arch: "x64", status: "experimental" },
		{ platform: "darwin", arch: "arm64", status: "experimental" },
		{ platform: "win32", arch: "x64", status: "experimental" },
	],
	scanners: {
		git: {
			name: "git",
			minVersion: "2.30.0",
			description: "Git version control CLI for diff and snapshot acquisition",
		},
		gitleaks: {
			name: "gitleaks",
			supportedVersion: "8.24.0",
			knownChecksums: [
				// Linux x86_64 qualification build
				"894909aefbd5f24f54826beb6fcfb2fa03d50b2dab2f24bf338311758b7e9ade",
			],
			description: "Gitleaks secret scanner",
		},
		semgrep: {
			name: "semgrep",
			supportedVersion: "1.164.0",
			knownChecksums: [
				// Linux x86_64 qualification build
				"d32ee445ea34fe8ceead3038ef7e8bea9e9e1180b440987f92b762dd848b6057",
			],
			description: "Semgrep static vulnerability scanner",
		},
	},
};
