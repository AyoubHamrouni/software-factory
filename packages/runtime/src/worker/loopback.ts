import {
	validateHandoffPackage,
	validateWorkerResult,
	verifyWorkerResultEvidence,
	type WorkerClient,
	type WorkerExecutionOptions,
	type WorkerHandoffPackage,
	type WorkerResultPackage,
} from "./protocol.ts";

export type LoopbackWorkerHandler = (
	handoff: WorkerHandoffPackage,
	signal?: AbortSignal,
) => Promise<Partial<WorkerResultPackage> | undefined>;

export class LoopbackWorker implements WorkerClient {
	private readonly handler?: LoopbackWorkerHandler;

	constructor(handler?: LoopbackWorkerHandler) {
		this.handler = handler;
	}

	async execute(rawHandoff: WorkerHandoffPackage, options?: WorkerExecutionOptions): Promise<WorkerResultPackage> {
		const handoff = validateHandoffPackage(rawHandoff);

		const abortController = new AbortController();
		let timedOut = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		const onParentAbort = () => {
			abortController.abort(options?.signal?.reason ?? new Error("Parent signal aborted"));
		};

		if (options?.signal) {
			if (options.signal.aborted) {
				abortController.abort(options.signal.reason);
			} else {
				options.signal.addEventListener("abort", onParentAbort);
			}
		}

		if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				abortController.abort(new Error(`Worker execution timed out after ${options.timeoutMs}ms`));
			}, options.timeoutMs);
		}

		try {
			if (abortController.signal.aborted) {
				return {
					subtaskId: handoff.taskId,
					status: "aborted",
					artifacts: [],
					verifications: [],
					reason: timedOut
						? `Worker execution timed out after ${options?.timeoutMs}ms`
						: "Execution aborted before commencement",
				};
			}

			let partialResult: Partial<WorkerResultPackage> | undefined;
			if (this.handler) {
				partialResult = await this.handler(handoff, abortController.signal);
			} else {
				// Default loopback execution: auto-fulfill contract expected evidence
				const defaultArtifacts = (handoff.contract.expectedEvidence ?? []).map((id) => ({
					id,
					content: `Auto-generated loopback artifact for ${id}`,
				}));
				const defaultVerifications = (handoff.contract.expectedEvidence ?? []).map((id) => ({
					evidenceId: id,
					passed: true,
				}));
				partialResult = {
					status: "completed",
					artifacts: defaultArtifacts,
					verifications: defaultVerifications,
				};
			}

			// Check if cancelled/aborted during execution
			if (abortController.signal.aborted) {
				return {
					subtaskId: handoff.taskId,
					status: "aborted",
					artifacts: partialResult?.artifacts ?? [],
					verifications: partialResult?.verifications ?? [],
					reason: timedOut
						? `Worker execution timed out after ${options?.timeoutMs}ms`
						: "Worker execution aborted",
				};
			}

			const resultPackage: WorkerResultPackage = {
				subtaskId: partialResult?.subtaskId ?? handoff.taskId,
				status: partialResult?.status ?? "completed",
				artifacts: partialResult?.artifacts ?? [],
				verifications: partialResult?.verifications ?? [],
				...(partialResult?.output !== undefined ? { output: partialResult.output } : {}),
				...(partialResult?.reason ? { reason: partialResult.reason } : {}),
			};

			const validated = validateWorkerResult(resultPackage);

			// LoopbackWorker validates that returned artifacts and verifications match expected evidence
			const evidenceCheck = verifyWorkerResultEvidence(handoff.contract, validated);
			if (!evidenceCheck.valid && validated.status === "completed") {
				validated.status = "failed";
				validated.reason = evidenceCheck.reason;
			}

			return validated;
		} catch (error) {
			if (abortController.signal.aborted) {
				return {
					subtaskId: handoff.taskId,
					status: "aborted",
					artifacts: [],
					verifications: [],
					reason: timedOut
						? `Worker execution timed out after ${options?.timeoutMs}ms`
						: error instanceof Error
							? error.message
							: String(error),
				};
			}
			return {
				subtaskId: handoff.taskId,
				status: "failed",
				artifacts: [],
				verifications: [],
				reason: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (timeoutHandle) {
				clearTimeout(timeoutHandle);
			}
			if (options?.signal) {
				options.signal.removeEventListener("abort", onParentAbort);
			}
		}
	}
}
