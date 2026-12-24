import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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
		// Search up from this file, never from the working directory: that may be an untrusted repository.
		let directory = dirname(fileURLToPath(import.meta.url));
		while (dirname(directory) !== directory && basename(directory) !== "node_modules") {
			for (const profile of ["release", "debug"]) {
				const candidate = join(directory, "crates/execution-host/target", profile, "execution-host");
				if (existsSync(candidate)) return candidate;
			}
			directory = dirname(directory);
		}
		return "execution-host (not built: run `npm run build:host`)";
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

		if (signal?.aborted) {
			throw new ExecutionHostError("Request was cancelled before it started");
		}

		if (this.activeRequest) {
			throw new ExecutionHostError("Host is currently busy with another request");
		}

		const fullRequest: HostExecMessage = {
			type: "exec",
			...request,
		};

		const onAbort = () => this.cancel(request.request_id);
		return new Promise<HostTerminalMessage>((resolve, reject) => {
			this.activeRequest = {
				requestId: request.request_id,
				resolve,
				reject,
				onOutput,
			};

			signal?.addEventListener("abort", onAbort, { once: true });
			this.send(fullRequest);
		}).finally(() => signal?.removeEventListener("abort", onAbort));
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
