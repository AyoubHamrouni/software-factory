import chalk from "chalk";
import { APP_NAME } from "../../../config.ts";
import type { SessionManager } from "../../../core/session/session-manager.ts";
import { killTrackedDetachedChildren } from "../../../utils/shell.ts";
import { formatResumeCommand } from "./session-resume.ts";

export const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

export function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

export interface GracefulShutdownContext {
	isShuttingDown: boolean;
	readonly runtimeHost: { dispose(): Promise<void> };
	readonly themeController: { disableAutoSync(): void };
	readonly ui: {
		terminal: { drainInput(ms: number): Promise<void> };
	};
	readonly sessionManager?: SessionManager;
	stop(): void;
}

export async function performGracefulShutdown(
	context: GracefulShutdownContext,
	options?: { fromSignal?: boolean },
): Promise<void> {
	if (context.isShuttingDown) return;
	context.isShuttingDown = true;

	if (options?.fromSignal) {
		await context.runtimeHost.dispose();
		context.themeController.disableAutoSync();
		await context.ui.terminal.drainInput(1000);
		context.stop();
		process.exit(0);
	}

	context.themeController.disableAutoSync();
	await context.ui.terminal.drainInput(1000);

	context.stop();
	await context.runtimeHost.dispose();

	if (context.sessionManager) {
		const resumeCommand = formatResumeCommand(context.sessionManager);
		if (resumeCommand) {
			process.stdout.write(`${chalk.dim("To resume this session:")} ${resumeCommand}\n`);
		}
	}

	process.exit(0);
}

export function performEmergencyTerminalExit(
	signalCleanupHandlers: Array<() => void>,
	setShuttingDown?: (value: boolean) => void,
): never {
	if (setShuttingDown) setShuttingDown(true);
	unregisterSignalHandlers(signalCleanupHandlers);
	killTrackedDetachedChildren();
	process.exit(129);
}

export function performUncaughtCrash(
	error: Error,
	isShuttingDown: boolean,
	signalCleanupHandlers: Array<() => void>,
	ui?: { stop(): void },
	setShuttingDown?: (value: boolean) => void,
): never {
	if (isShuttingDown) {
		process.exit(1);
	}
	if (setShuttingDown) setShuttingDown(true);
	try {
		unregisterSignalHandlers(signalCleanupHandlers);
	} catch {}
	try {
		killTrackedDetachedChildren();
	} catch {}
	try {
		ui?.stop();
	} catch {}
	console.error(`${APP_NAME} exiting due to uncaughtException:`);
	console.error(error);
	process.exit(1);
}

export function registerSignalHandlers(context: {
	signalCleanupHandlers: Array<() => void>;
	onShutdown: (options: { fromSignal: boolean }) => void;
	onEmergencyExit: () => never;
	onUncaughtCrash: (error: Error) => never;
}): void {
	unregisterSignalHandlers(context.signalCleanupHandlers);

	const signals: NodeJS.Signals[] = ["SIGTERM"];
	if (process.platform !== "win32") {
		signals.push("SIGHUP");
	}

	for (const signal of signals) {
		const handler = () => {
			killTrackedDetachedChildren();
			context.onShutdown({ fromSignal: true });
		};
		process.prependListener(signal, handler);
		context.signalCleanupHandlers.push(() => process.off(signal, handler));
	}

	const terminalErrorHandler = (error: Error) => {
		if (isDeadTerminalError(error)) {
			context.onEmergencyExit();
		}
		throw error;
	};
	process.stdout.on("error", terminalErrorHandler);
	process.stderr.on("error", terminalErrorHandler);
	context.signalCleanupHandlers.push(() => process.stdout.off("error", terminalErrorHandler));
	context.signalCleanupHandlers.push(() => process.stderr.off("error", terminalErrorHandler));

	const uncaughtExceptionHandler = (error: Error) => context.onUncaughtCrash(error);
	process.prependListener("uncaughtException", uncaughtExceptionHandler);
	context.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
}

export function unregisterSignalHandlers(signalCleanupHandlers: Array<() => void>): void {
	for (const cleanup of signalCleanupHandlers) {
		cleanup();
	}
	signalCleanupHandlers.length = 0;
}
