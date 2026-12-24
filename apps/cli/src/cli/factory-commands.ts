import { join } from "node:path";
import { parseArgs } from "node:util";
import { FactoryTaskError, type FactoryVerdict, runFactoryTask } from "@engineering-runtime/runtime";
import chalk from "chalk";
import { getAgentDir } from "../config.ts";

const HELP = `Usage:
  engineering-runtime factory run --repo <path> --task <file> [--json]

An AI agent does one task in a private copy of the repository. Checks it cannot
change then decide whether the result is proven. The repository is not touched,
and nothing is pushed.

Options:
  --repo <path>   Git repository the task is about (required)
  --task <file>   Task file, kept outside that repository (required)
  --json          Print the report as JSON
  --help, -h      Show this help message

Needs Linux with Bubblewrap, and a Pi subscription login (run \`pi\`, then /login).
The model provider receives the repository content the agent reads.

Exit codes:
  0   Proven
  1   Refuted
  2   Inconclusive: you decide
  3   Error: nothing was run
`;

const EXIT_CODES: Record<FactoryVerdict, number> = { proven: 0, refuted: 1, inconclusive: 2 };

export async function handleFactoryCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "factory") return false;
	const usageError = (message: string) => {
		console.error(chalk.red(`Error: ${message}`));
		console.error(HELP);
		process.exitCode = 3;
		return true;
	};

	let values: { repo?: string; task?: string; json?: boolean; help?: boolean };
	let positionals: string[];
	try {
		({ values, positionals } = parseArgs({
			args: args.slice(1),
			allowPositionals: true,
			options: {
				repo: { type: "string" },
				task: { type: "string" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			},
		}));
	} catch (error) {
		return usageError((error as Error).message);
	}
	if (values.help || args.length === 1) {
		console.log(HELP);
		return true;
	}
	if (positionals.join(" ") !== "run") return usageError(`unknown factory command '${positionals.join(" ")}'`);
	const { repo, task, json } = values;
	if (!repo || !task) return usageError("--repo and --task are required");

	const controller = new AbortController();
	const cancel = () => {
		console.error("Cancelling. Press Ctrl-C again to stop at once.");
		controller.abort();
	};
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const { report, reportPath } = await runFactoryTask({
			repo,
			taskFile: task,
			home: join(getAgentDir(), "factory"),
			signal: controller.signal,
			onProgress: (message) => console.error(chalk.dim(`${message}...`)),
			createAgent: async (context) => {
				// Loaded here so that other commands do not pay for it.
				const { createPiAgent, openPiLogin } = await import("../core/factory/pi-agent.ts");
				return createPiAgent(context, await openPiLogin());
			},
		});
		if (json) console.log(JSON.stringify(report, null, 2));
		else {
			const color = { proven: chalk.green, refuted: chalk.red, inconclusive: chalk.yellow }[report.verdict];
			console.log(color.bold(report.verdict.toUpperCase()));
			for (const reason of report.reasons) console.log(`- ${reason}`);
			console.log(`Report: ${reportPath}`);
		}
		process.exitCode = EXIT_CODES[report.verdict];
	} catch (error) {
		const message = (error as Error).message;
		console.error(chalk.red(`Error: ${error instanceof FactoryTaskError ? message : `unexpected: ${message}`}`));
		process.exitCode = 3;
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
	return true;
}
