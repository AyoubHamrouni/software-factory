/**
 * Types and protocol for the local OS execution host boundary (Plan 20).
 */

export const EXECUTION_HOST_PROTOCOL_VERSION = 1;

export type HostMountMode = "ro" | "rw";

export interface HostMountSpec {
	host_path: string;
	guest_path: string;
	mode: HostMountMode;
}

export interface HostExecutionLimits {
	timeout_ms: u64 | number;
	max_output_bytes: number;
	allow_network: boolean;
}

type u64 = number;

export interface HostConfinementMetadata {
	engine: string;
	engine_version: string;
	network_isolated: boolean;
	filesystem_isolated: boolean;
	process_isolated: boolean;
	ro_mounts: string[];
	rw_mounts: string[];
}

export interface HostHelloMessage {
	type: "hello";
	protocol_version: number;
	supported_engines?: string[];
}

export interface HostExecMessage {
	type: "exec";
	request_id: string;
	task_id: string;
	attempt: number;
	authority_digest: string;
	argv: string[];
	cwd: string;
	env?: Record<string, string>;
	mounts: HostMountSpec[];
	limits: HostExecutionLimits;
}

export interface HostCancelMessage {
	type: "cancel";
	request_id: string;
	signal?: string;
}

export type HostIncomingMessage = HostHelloMessage | HostExecMessage | HostCancelMessage;

export interface HostHelloAckMessage {
	type: "hello_ack";
	protocol_version: number;
	engine: string;
	engine_version: string;
	confinement: HostConfinementMetadata;
}

export interface HostStartedMessage {
	type: "started";
	request_id: string;
	pid: number;
	timestamp: string;
}

export interface HostOutputMessage {
	type: "output";
	request_id: string;
	stream: "stdout" | "stderr";
	chunk: string;
}

export interface HostTerminalMessage {
	type: "terminal";
	request_id: string;
	exit_code: number | null;
	signal: string | null;
	duration_ms: number;
	confinement: HostConfinementMetadata;
	output_truncated: boolean;
	error: string | null;
}

export interface HostErrorMessage {
	type: "error";
	request_id: string | null;
	message: string;
}

export type HostOutgoingMessage =
	| HostHelloAckMessage
	| HostStartedMessage
	| HostOutputMessage
	| HostTerminalMessage
	| HostErrorMessage;
