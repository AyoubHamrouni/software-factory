import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
	EXECUTION_HOST_PROTOCOL_VERSION,
	type HostConfinementMetadata,
	type HostExecMessage,
	type HostHelloMessage,
	type HostOutgoingMessage,
	type HostTerminalMessage,
} from "./types.ts";

export interface ExecutionHostClientOptions {
	binaryPath?: string;
}

export class ExecutionHostError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExecutionHostError";
	}
}

export class ExecutionHostClient {
	private child: ChildProcess | null = null;
	private binaryPath: string;
	private initialized = false;
	private capabilities: HostConfinementMetadata | null = null;
	private activeRequest: {
		requestId: string;
		resolve: (terminal: HostTerminalMessage) => void;
		reject: (err: Error) => void;
		onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
	} | null = null;

	constructor(options?: ExecutionHostClientOptions) {
		this.binaryPath = options?.binaryPath ?? ExecutionHostClient.locateBinary();
	}

	static locateBinary(): string {
		if (process.env.EXECUTION_HOST_BIN && existsSync(process.env.EXECUTION_HOST_BIN)) {
			return process.env.EXECUTION_HOST_BIN;
		}
		// Search up from packages/runtime
		const candidates = [
			resolve(process.cwd(), "crates/execution-host/target/release/execution-host"),
			resolve(process.cwd(), "crates/execution-host/target/debug/execution-host"),
			resolve(process.cwd(), "../../crates/execution-host/target/debug/execution-host"),
			resolve(process.cwd(), "../../crates/execution-host/target/release/execution-host"),
		];
		for (const cand of candidates) {
			if (existsSync(cand)) return cand;
		}
		return candidates[1];
	}

	get isAvailable(): boolean {
		return existsSync(this.binaryPath);
	}

	get confinement(): HostConfinementMetadata | null {
		return this.capabilities;
	}

	async init(): Promise<HostConfinementMetadata> {
		if (this.initialized && this.capabilities) {
			return this.capabilities;
		}
		if (!existsSync(this.binaryPath)) {
			throw new ExecutionHostError(`Execution host binary not found at: ${this.binaryPath}`);
		}

		this.child = spawn(this.binaryPath, [], {
			stdio: ["pipe", "pipe", "inherit"],
		});

		const rl = createInterface({
			input: this.child.stdout!,
			crlfDelay: Infinity,
		});

		const helloPromise = new Promise<HostConfinementMetadata>((resolve, reject) => {
			const onLine = (line: string) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				try {
					const msg = JSON.parse(trimmed) as HostOutgoingMessage;
					if (msg.type === "hello_ack") {
						this.capabilities = msg.confinement;
						this.initialized = true;
						rl.off("line", onLine);
						resolve(msg.confinement);
					} else if (msg.type === "error") {
						rl.off("line", onLine);
						reject(new ExecutionHostError(`Host error during init: ${msg.message}`));
					}
				} catch (err) {
					reject(new ExecutionHostError(`Failed to parse host response: ${err}`));
				}
			};
			rl.on("line", onLine);

			this.child?.once("error", (err) => {
				reject(new ExecutionHostError(`Execution host process error: ${err.message}`));
			});
			this.child?.once("exit", (code) => {
				if (!this.initialized) {
					reject(new ExecutionHostError(`Execution host exited before handshake (code ${code})`));
				}
			});
		});

		// Send hello
		const helloMsg: HostHelloMessage = {
			type: "hello",
			protocol_version: EXECUTION_HOST_PROTOCOL_VERSION,
			supported_engines: ["bwrap"],
		};
		this.send(helloMsg);

		const caps = await helloPromise;

		// Attach main message dispatcher
		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			try {
				const msg = JSON.parse(trimmed) as HostOutgoingMessage;
				this.handleMessage(msg);
			} catch (err) {
				console.error("[ExecutionHostClient] Unparseable message:", line, err);
			}
		});

		this.child.on("exit", (code, signal) => {
			if (this.activeRequest) {
				this.activeRequest.reject(
					new ExecutionHostError(
						`Host process unexpectedly exited during request ${this.activeRequest.requestId} (code ${code}, signal ${signal})`,
					),
				);
				this.activeRequest = null;
			}
			this.child = null;
			this.initialized = false;
		});

		return caps;
	}

	async execute(
		request: Omit<HostExecMessage, "type">,
		onOutput?: (stream: "stdout" | "stderr", chunk: string) => void,
		signal?: AbortSignal,
	): Promise<HostTerminalMessage> {
		if (!this.initialized || !this.child) {
			await this.init();
		}

		if (this.activeRequest) {
			throw new ExecutionHostError("Host is currently busy with another request");
		}

		const fullRequest: HostExecMessage = {
			type: "exec",
			...request,
		};

		return new Promise<HostTerminalMessage>((resolve, reject) => {
			this.activeRequest = {
				requestId: request.request_id,
				resolve,
				reject,
				onOutput,
			};

			if (signal) {
				signal.addEventListener(
					"abort",
					() => {
						this.cancel(request.request_id);
					},
					{ once: true },
				);
			}

			this.send(fullRequest);
		});
	}

	cancel(requestId: string): void {
		if (this.child?.stdin?.writable) {
			this.send({
				type: "cancel",
				request_id: requestId,
				signal: "SIGTERM",
			});
		}
	}

	private handleMessage(msg: HostOutgoingMessage): void {
		if (!this.activeRequest) return;

		switch (msg.type) {
			case "output":
				if (msg.request_id === this.activeRequest.requestId) {
					this.activeRequest.onOutput?.(msg.stream, msg.chunk);
				}
				break;
			case "terminal":
				if (msg.request_id === this.activeRequest.requestId) {
					const req = this.activeRequest;
					this.activeRequest = null;
					req.resolve(msg);
				}
				break;
			case "error":
				if (!msg.request_id || msg.request_id === this.activeRequest.requestId) {
					const req = this.activeRequest;
					this.activeRequest = null;
					req.reject(new ExecutionHostError(msg.message));
				}
				break;
		}
	}

	private send(msg: unknown): void {
		if (this.child?.stdin?.writable) {
			this.child.stdin.write(`${JSON.stringify(msg)}\n`);
		}
	}

	close(): void {
		if (this.child) {
			this.child.stdin?.end();
			this.child.kill();
			this.child = null;
			this.initialized = false;
		}
	}
}
