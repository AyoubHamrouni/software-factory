import { createHash } from "node:crypto";
import path from "node:path";

export type Capability = "filesystem.read" | "filesystem.write" | "process.execute" | "network.request";

export type CapabilityDecision =
	| { allowed: true; capability: Capability; reason: string }
	| { allowed: false; capability: Capability; reason: string };

export interface FilesystemScope {
	workspaceRoot: string;
	allowedReadRoots?: readonly string[];
	allowedWriteRoots?: readonly string[];
}

export interface ProcessScope {
	maxExecutionTimeMs?: number;
	allowedCommands?: readonly string[];
	deniedCommands?: readonly string[];
}

export interface NetworkScope {
	allowedHosts?: readonly string[];
}

export interface ScopedCapabilityRequest {
	capability: Capability;
	path?: string;
	command?: string;
	host?: string;
}

/** Immutable authority granted to a task or worker by its parent or an external control plane. */
export interface CapabilityGrant {
	taskId: string;
	capabilities: ReadonlySet<Capability>;
	issuedBy: "parent-task" | "external-authority";
	filesystemScope?: FilesystemScope;
	processScope?: ProcessScope;
	networkScope?: NetworkScope;
}

export interface CapabilityAuditEvent {
	taskId: string;
	capability: Capability;
	allowed: boolean;
	reason: string;
	timestamp: string;
	details?: Record<string, unknown>;
}

export interface CapabilityPolicyOptions {
	onAudit?: (event: CapabilityAuditEvent) => void;
}

/**
 * Freeze helper for capability sets to prevent mutation after issuance.
 */
function freezeSet<T>(set: ReadonlySet<T>): ReadonlySet<T> {
	const copy = new Set(set);
	copy.add = () => {
		throw new TypeError("Cannot modify a frozen Set");
	};
	copy.delete = () => {
		throw new TypeError("Cannot modify a frozen Set");
	};
	copy.clear = () => {
		throw new TypeError("Cannot modify a frozen Set");
	};
	return Object.freeze(copy);
}

/**
 * Deeply freeze a CapabilityGrant and all its nested scopes and arrays.
 * Prevents mutation after issuance.
 */
export function freezeCapabilityGrant(grant: CapabilityGrant): CapabilityGrant {
	const clonedFs: FilesystemScope | undefined = grant.filesystemScope
		? Object.freeze({
				workspaceRoot: grant.filesystemScope.workspaceRoot,
				...(grant.filesystemScope.allowedReadRoots !== undefined
					? { allowedReadRoots: Object.freeze([...grant.filesystemScope.allowedReadRoots]) }
					: {}),
				...(grant.filesystemScope.allowedWriteRoots !== undefined
					? { allowedWriteRoots: Object.freeze([...grant.filesystemScope.allowedWriteRoots]) }
					: {}),
			})
		: undefined;

	const clonedProc: ProcessScope | undefined = grant.processScope
		? Object.freeze({
				...(grant.processScope.maxExecutionTimeMs !== undefined
					? { maxExecutionTimeMs: grant.processScope.maxExecutionTimeMs }
					: {}),
				...(grant.processScope.allowedCommands !== undefined
					? { allowedCommands: Object.freeze([...grant.processScope.allowedCommands]) }
					: {}),
				...(grant.processScope.deniedCommands !== undefined
					? { deniedCommands: Object.freeze([...grant.processScope.deniedCommands]) }
					: {}),
			})
		: undefined;

	const clonedNet: NetworkScope | undefined = grant.networkScope
		? Object.freeze({
				...(grant.networkScope.allowedHosts !== undefined
					? { allowedHosts: Object.freeze([...grant.networkScope.allowedHosts]) }
					: {}),
			})
		: undefined;

	return Object.freeze({
		taskId: grant.taskId,
		capabilities: freezeSet(grant.capabilities),
		issuedBy: grant.issuedBy,
		...(clonedFs !== undefined ? { filesystemScope: clonedFs } : {}),
		...(clonedProc !== undefined ? { processScope: clonedProc } : {}),
		...(clonedNet !== undefined ? { networkScope: clonedNet } : {}),
	});
}

/**
 * Deterministically computes sha256 digest of a CapabilityGrant.
 */
export function computeGrantDigest(grant: CapabilityGrant): string {
	const canonical = {
		taskId: grant.taskId,
		capabilities: Array.from(grant.capabilities).sort(),
		issuedBy: grant.issuedBy,
		filesystemScope: grant.filesystemScope
			? {
					workspaceRoot: grant.filesystemScope.workspaceRoot,
					allowedReadRoots: grant.filesystemScope.allowedReadRoots
						? [...grant.filesystemScope.allowedReadRoots].sort()
						: undefined,
					allowedWriteRoots: grant.filesystemScope.allowedWriteRoots
						? [...grant.filesystemScope.allowedWriteRoots].sort()
						: undefined,
				}
			: undefined,
		processScope: grant.processScope
			? {
					maxExecutionTimeMs: grant.processScope.maxExecutionTimeMs,
					allowedCommands: grant.processScope.allowedCommands
						? [...grant.processScope.allowedCommands].sort()
						: undefined,
					deniedCommands: grant.processScope.deniedCommands
						? [...grant.processScope.deniedCommands].sort()
						: undefined,
				}
			: undefined,
		networkScope: grant.networkScope
			? {
					allowedHosts: grant.networkScope.allowedHosts ? [...grant.networkScope.allowedHosts].sort() : undefined,
				}
			: undefined,
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function isPathWithin(targetPath: string, rootDir: string): boolean {
	const resolvedTarget = path.resolve(rootDir, targetPath);
	const resolvedRoot = path.resolve(rootDir);

	if (resolvedTarget === resolvedRoot) {
		return true;
	}

	const relative = path.relative(resolvedRoot, resolvedTarget);
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function getCommandBinary(command: string): string {
	const trimmed = command.trim();
	if (!trimmed) return "";
	const firstToken = trimmed.split(/\s+/)[0];
	return path.basename(firstToken);
}

/**
 * Pure capability policy with scoped evaluation, audit emission, and grant attenuation.
 *
 * NOTE ON SECURITY LIMITATIONS:
 * CapabilityPolicy performs deterministic policy-level admission filtering:
 * - Process execution checks compare the command token (first word) or full string against allow/denylists.
 *   This is NOT shell containment and does not parse shell grammar (pipes, subshells, substitutions, aliases).
 * - Filesystem path checks resolve and normalize paths lexically against authorized roots.
 *   This is NOT filesystem sandboxing and does not resolve or restrict symlink targets on disk.
 * True process, filesystem, and network containment requires an isolated host execution boundary / sandbox.
 */
export class CapabilityPolicy {
	private readonly onAudit?: (event: CapabilityAuditEvent) => void;

	constructor(options?: CapabilityPolicyOptions) {
		this.onAudit = options?.onAudit;
	}

	evaluate(
		grant: CapabilityGrant,
		request: Capability | ScopedCapabilityRequest,
		onAuditOverride?: (event: CapabilityAuditEvent) => void,
	): CapabilityDecision {
		const req: ScopedCapabilityRequest = typeof request === "string" ? { capability: request } : request;
		const capability = req.capability;

		let decision: CapabilityDecision;

		if (!grant.capabilities.has(capability)) {
			decision = {
				allowed: false,
				capability,
				reason: "Capability was not granted to this task",
			};
		} else {
			decision = this.evaluateScope(grant, req);
		}

		const auditEvent: CapabilityAuditEvent = {
			taskId: grant.taskId,
			capability,
			allowed: decision.allowed,
			reason: decision.reason,
			timestamp: new Date().toISOString(),
			...(req.path || req.command || req.host
				? {
						details: {
							...(req.path ? { path: req.path } : {}),
							...(req.command ? { command: req.command } : {}),
							...(req.host ? { host: req.host } : {}),
						},
					}
				: {}),
		};

		if (onAuditOverride) {
			onAuditOverride(auditEvent);
		} else if (this.onAudit) {
			this.onAudit(auditEvent);
		}

		return decision;
	}

	private evaluateScope(grant: CapabilityGrant, request: ScopedCapabilityRequest): CapabilityDecision {
		const { capability, path: targetPath, command, host } = request;

		if (capability === "filesystem.write") {
			if (!grant.filesystemScope) {
				return { allowed: true, capability, reason: `Granted by ${grant.issuedBy}` };
			}
			if (targetPath === undefined || targetPath.trim() === "") {
				return {
					allowed: false,
					capability,
					reason: "Filesystem write scope requires a target path descriptor",
				};
			}
			const { workspaceRoot, allowedWriteRoots = [] } = grant.filesystemScope;
			const validRoots = [workspaceRoot, ...allowedWriteRoots];
			const isAllowed = validRoots.some((root) => isPathWithin(targetPath, root));
			if (!isAllowed) {
				return {
					allowed: false,
					capability,
					reason: `Path '${targetPath}' is outside authorized workspace and write roots`,
				};
			}
		}

		if (capability === "filesystem.read") {
			if (!grant.filesystemScope) {
				return { allowed: true, capability, reason: `Granted by ${grant.issuedBy}` };
			}
			if (targetPath === undefined || targetPath.trim() === "") {
				return {
					allowed: false,
					capability,
					reason: "Filesystem read scope requires a target path descriptor",
				};
			}
			const { workspaceRoot, allowedReadRoots = [] } = grant.filesystemScope;
			const validRoots = [workspaceRoot, ...allowedReadRoots];
			const isAllowed = validRoots.some((root) => isPathWithin(targetPath, root));
			if (!isAllowed) {
				return {
					allowed: false,
					capability,
					reason: `Path '${targetPath}' is outside authorized workspace and read roots`,
				};
			}
		}

		if (capability === "process.execute") {
			if (!grant.processScope) {
				return { allowed: true, capability, reason: `Granted by ${grant.issuedBy}` };
			}
			if (command === undefined || command.trim() === "") {
				return {
					allowed: false,
					capability,
					reason: "Process scope requires a command descriptor",
				};
			}
			const { allowedCommands, deniedCommands } = grant.processScope;
			const binary = getCommandBinary(command);

			if (deniedCommands && deniedCommands.length > 0) {
				const isDenied = deniedCommands.some((denied) => denied === binary || denied === command.trim());
				if (isDenied) {
					return {
						allowed: false,
						capability,
						reason: `Command '${binary}' is explicitly denied by process scope policy`,
					};
				}
			}

			// Absent allowlist (undefined) -> unrestricted (legacy)
			// Present allowlist (array, even if empty) -> must be admitted, [] is deny-all
			if (allowedCommands !== undefined) {
				if (allowedCommands.length === 0) {
					return {
						allowed: false,
						capability,
						reason: "Process scope allowlist is empty (deny-all)",
					};
				}
				const isAllowed = allowedCommands.some((allowed) => allowed === binary || allowed === command.trim());
				if (!isAllowed) {
					return {
						allowed: false,
						capability,
						reason: `Command '${binary}' is not permitted by process scope allowlist`,
					};
				}
			}
		}

		if (capability === "network.request") {
			if (!grant.networkScope) {
				return { allowed: true, capability, reason: `Granted by ${grant.issuedBy}` };
			}
			if (host === undefined || host.trim() === "") {
				return {
					allowed: false,
					capability,
					reason: "Network scope requires a host descriptor",
				};
			}
			const { allowedHosts } = grant.networkScope;
			// Absent allowlist (undefined) -> unrestricted (legacy)
			// Present allowlist (array, even if empty) -> must be admitted, [] is deny-all
			if (allowedHosts !== undefined) {
				if (allowedHosts.length === 0) {
					return {
						allowed: false,
						capability,
						reason: "Network scope allowlist is empty (deny-all)",
					};
				}
				let hostname = host;
				try {
					if (host.includes("://")) {
						hostname = new URL(host).hostname;
					}
				} catch {
					// keep original host
				}
				const isAllowed = allowedHosts.some((allowed) => allowed === host || allowed === hostname);
				if (!isAllowed) {
					return {
						allowed: false,
						capability,
						reason: `Host '${host}' is not permitted by network scope allowlist`,
					};
				}
			}
		}

		return { allowed: true, capability, reason: `Granted by ${grant.issuedBy}` };
	}

	deriveChildGrant(
		parent: CapabilityGrant,
		childTaskId: string,
		requested: ReadonlySet<Capability>,
		requestedScopes?: {
			filesystemScope?: FilesystemScope;
			processScope?: ProcessScope;
			networkScope?: NetworkScope;
		},
	): CapabilityGrant {
		const capabilities = new Set([...requested].filter((capability) => parent.capabilities.has(capability)));

		let filesystemScope: FilesystemScope | undefined;
		if (parent.filesystemScope) {
			if (requestedScopes?.filesystemScope) {
				const reqFs = requestedScopes.filesystemScope;
				const workspaceRoot = isPathWithin(reqFs.workspaceRoot, parent.filesystemScope.workspaceRoot)
					? reqFs.workspaceRoot
					: parent.filesystemScope.workspaceRoot;

				const parentAllowedRead = [
					parent.filesystemScope.workspaceRoot,
					...(parent.filesystemScope.allowedReadRoots ?? []),
				];
				let childReadRoots: string[] | undefined;
				if (parent.filesystemScope.allowedReadRoots !== undefined) {
					if (reqFs.allowedReadRoots !== undefined) {
						childReadRoots = reqFs.allowedReadRoots.filter((r) =>
							parentAllowedRead.some((parentRoot) => isPathWithin(r, parentRoot)),
						);
					} else {
						childReadRoots = [...parent.filesystemScope.allowedReadRoots];
					}
				} else if (reqFs.allowedReadRoots !== undefined) {
					childReadRoots = reqFs.allowedReadRoots.filter((r) =>
						parentAllowedRead.some((parentRoot) => isPathWithin(r, parentRoot)),
					);
				}

				const parentAllowedWrite = [
					parent.filesystemScope.workspaceRoot,
					...(parent.filesystemScope.allowedWriteRoots ?? []),
				];
				let childWriteRoots: string[] | undefined;
				if (parent.filesystemScope.allowedWriteRoots !== undefined) {
					if (reqFs.allowedWriteRoots !== undefined) {
						childWriteRoots = reqFs.allowedWriteRoots.filter((w) =>
							parentAllowedWrite.some((parentRoot) => isPathWithin(w, parentRoot)),
						);
					} else {
						childWriteRoots = [...parent.filesystemScope.allowedWriteRoots];
					}
				} else if (reqFs.allowedWriteRoots !== undefined) {
					childWriteRoots = reqFs.allowedWriteRoots.filter((w) =>
						parentAllowedWrite.some((parentRoot) => isPathWithin(w, parentRoot)),
					);
				}

				filesystemScope = {
					workspaceRoot,
					...(childReadRoots !== undefined ? { allowedReadRoots: childReadRoots } : {}),
					...(childWriteRoots !== undefined ? { allowedWriteRoots: childWriteRoots } : {}),
				};
			} else {
				filesystemScope = {
					workspaceRoot: parent.filesystemScope.workspaceRoot,
					...(parent.filesystemScope.allowedReadRoots !== undefined
						? { allowedReadRoots: [...parent.filesystemScope.allowedReadRoots] }
						: {}),
					...(parent.filesystemScope.allowedWriteRoots !== undefined
						? { allowedWriteRoots: [...parent.filesystemScope.allowedWriteRoots] }
						: {}),
				};
			}
		} else if (requestedScopes?.filesystemScope) {
			filesystemScope = {
				workspaceRoot: requestedScopes.filesystemScope.workspaceRoot,
				...(requestedScopes.filesystemScope.allowedReadRoots !== undefined
					? { allowedReadRoots: [...requestedScopes.filesystemScope.allowedReadRoots] }
					: {}),
				...(requestedScopes.filesystemScope.allowedWriteRoots !== undefined
					? { allowedWriteRoots: [...requestedScopes.filesystemScope.allowedWriteRoots] }
					: {}),
			};
		}

		let processScope: ProcessScope | undefined;
		if (parent.processScope) {
			const reqProc = requestedScopes?.processScope;
			const maxExecutionTimeMs =
				parent.processScope.maxExecutionTimeMs !== undefined && reqProc?.maxExecutionTimeMs !== undefined
					? Math.min(parent.processScope.maxExecutionTimeMs, reqProc.maxExecutionTimeMs)
					: (reqProc?.maxExecutionTimeMs ?? parent.processScope.maxExecutionTimeMs);

			let allowedCommands: string[] | undefined;
			if (parent.processScope.allowedCommands !== undefined) {
				if (reqProc?.allowedCommands !== undefined) {
					// Child cannot allow commands not allowed by parent: strict intersection (even if empty)
					const parentSet = new Set(parent.processScope.allowedCommands);
					allowedCommands = reqProc.allowedCommands.filter((cmd) => parentSet.has(cmd));
				} else {
					allowedCommands = [...parent.processScope.allowedCommands];
				}
			} else if (reqProc?.allowedCommands !== undefined) {
				allowedCommands = [...reqProc.allowedCommands];
			}

			// Denied commands: child must include all parent denied commands plus child denied commands
			const deniedSet = new Set([...(parent.processScope.deniedCommands ?? []), ...(reqProc?.deniedCommands ?? [])]);
			const deniedCommands = deniedSet.size > 0 ? Array.from(deniedSet) : undefined;

			processScope = {
				...(maxExecutionTimeMs !== undefined ? { maxExecutionTimeMs } : {}),
				...(allowedCommands !== undefined ? { allowedCommands } : {}),
				...(deniedCommands !== undefined ? { deniedCommands } : {}),
			};
		} else if (requestedScopes?.processScope) {
			processScope = {
				...(requestedScopes.processScope.maxExecutionTimeMs !== undefined
					? { maxExecutionTimeMs: requestedScopes.processScope.maxExecutionTimeMs }
					: {}),
				...(requestedScopes.processScope.allowedCommands !== undefined
					? { allowedCommands: [...requestedScopes.processScope.allowedCommands] }
					: {}),
				...(requestedScopes.processScope.deniedCommands !== undefined
					? { deniedCommands: [...requestedScopes.processScope.deniedCommands] }
					: {}),
			};
		}

		let networkScope: NetworkScope | undefined;
		if (parent.networkScope) {
			const reqNet = requestedScopes?.networkScope;
			let allowedHosts: string[] | undefined;
			if (parent.networkScope.allowedHosts !== undefined) {
				if (reqNet?.allowedHosts !== undefined) {
					// Strict intersection (even if empty)
					const parentSet = new Set(parent.networkScope.allowedHosts);
					allowedHosts = reqNet.allowedHosts.filter((h) => parentSet.has(h));
				} else {
					allowedHosts = [...parent.networkScope.allowedHosts];
				}
			} else if (reqNet?.allowedHosts !== undefined) {
				allowedHosts = [...reqNet.allowedHosts];
			}
			networkScope = {
				...(allowedHosts !== undefined ? { allowedHosts } : {}),
			};
		} else if (requestedScopes?.networkScope) {
			networkScope = {
				...(requestedScopes.networkScope.allowedHosts !== undefined
					? { allowedHosts: [...requestedScopes.networkScope.allowedHosts] }
					: {}),
			};
		}

		return freezeCapabilityGrant({
			taskId: childTaskId,
			capabilities,
			issuedBy: "parent-task",
			...(filesystemScope ? { filesystemScope } : {}),
			...(processScope ? { processScope } : {}),
			...(networkScope ? { networkScope } : {}),
		});
	}
}
