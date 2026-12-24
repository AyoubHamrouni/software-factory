import { posix } from "node:path";
import type { FactoryTask } from "./task-file.ts";

export type FactoryVerdict = "proven" | "refuted" | "inconclusive";

export interface ChangedFile {
	path: string;
	status: "added" | "modified" | "deleted";
}

export interface ChangeReview {
	changed: ChangedFile[];
	outOfScope: string[];
	/** Existing tests, and any test or build configuration, that the agent touched. */
	protectedTouched: string[];
	/** New test files: allowed, listed for the reviewer. */
	newTests: string[];
}

const TEST_DIRECTORIES = new Set(["test", "tests", "__tests__", "__mocks__", "testdata", "fixtures"]);
const TEST_FILE = /^(test_.+\.py|.+_test\.(py|go)|.+\.(test|spec)\.[cm]?[jt]sx?)$/;
/** Files that can change what a check runs or how it counts, wherever they are. */
const CONTROL_FILE =
	/^(conftest\.py|pytest\.ini|tox\.ini|noxfile\.py|setup\.(cfg|py)|pyproject\.toml|uv\.(lock|toml)|requirements.*\.txt|sitecustomize\.py|usercustomize\.py|.+\.pth|package(-lock)?\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|\.npmrc|\.pnpmfile\.cjs|tsconfig.*\.json|(vitest|vite|jest|babel|playwright|webpack|rollup|esbuild)\..+|\.babelrc.*|\.mocharc.*|GNUmakefile|[Mm]akefile|justfile|Cargo\.(toml|lock)|build\.rs|go\.(mod|sum)|\.coveragerc|\.gitattributes|\.gitignore)$/;
const CONTROL_DIRECTORIES = new Set([".github", ".cargo", ".husky"]);

function covers(entries: string[], path: string): boolean {
	return entries.some((entry) =>
		entry === "./" ? true : entry.endsWith("/") ? path.startsWith(entry) : path === entry,
	);
}

export function reviewChanges(task: Pick<FactoryTask, "allowedPaths" | "protectedPaths">, changed: ChangedFile[]) {
	const review: ChangeReview = { changed, outOfScope: [], protectedTouched: [], newTests: [] };
	for (const { path, status } of changed) {
		if (!covers(task.allowedPaths, path)) review.outOfScope.push(path);
		const name = posix.basename(path);
		const directories = posix.dirname(path).split("/");
		const isTestFile = TEST_FILE.test(name);
		const isTest = isTestFile || directories.some((directory) => TEST_DIRECTORIES.has(directory));
		const isControl = CONTROL_FILE.test(name) || directories.some((directory) => CONTROL_DIRECTORIES.has(directory));
		if (covers(task.protectedPaths, path) || isControl) review.protectedTouched.push(path);
		else if (isTest && status === "added" && isTestFile) review.newTests.push(path);
		else if (isTest) review.protectedTouched.push(path);
	}
	return review;
}

export interface CheckOutcome {
	id: string;
	/** "unknown" covers timeouts, sandbox errors and trees modified while checking. */
	result: "passed" | "failed" | "unknown";
	detail: string;
}

export interface VerdictInput {
	/** Set when the run could not produce a judgeable change (agent error, timeout, cancel, unsafe tree). */
	stopped?: string;
	review: ChangeReview;
	/** Empty when the proof was not run. */
	checks: CheckOutcome[];
	expectedCheckIds: string[];
}

/** The agent's own statement is deliberately not an input. */
export function decideVerdict(input: VerdictInput): { verdict: FactoryVerdict; reasons: string[] } {
	if (input.stopped) return { verdict: "inconclusive", reasons: [input.stopped] };
	const { review } = input;
	if (review.changed.length === 0) return { verdict: "refuted", reasons: ["The agent changed nothing."] };

	const refuted: string[] = [];
	if (review.outOfScope.length > 0)
		refuted.push(`Changed files outside allowedPaths: ${review.outOfScope.join(", ")}`);
	for (const check of input.checks) {
		if (check.result === "failed") refuted.push(`Check '${check.id}' failed: ${check.detail}`);
	}
	if (refuted.length > 0) return { verdict: "refuted", reasons: refuted };

	const open: string[] = [];
	for (const id of input.expectedCheckIds) {
		const outcomes = input.checks.filter((check) => check.id === id);
		if (outcomes.length !== 1) open.push(`Check '${id}' has ${outcomes.length} results; exactly one is required.`);
		else if (outcomes[0].result !== "passed") open.push(`Check '${id}' gave no answer: ${outcomes[0].detail}`);
	}
	if (input.expectedCheckIds.length === 0) open.push("No checks were declared.");
	if (review.protectedTouched.length > 0) {
		open.push(
			`The agent changed tests or build configuration, so you must review it: ${review.protectedTouched.join(", ")}`,
		);
	}
	if (open.length > 0) return { verdict: "inconclusive", reasons: open };
	return {
		verdict: "proven",
		reasons: ["Every check behaved as declared on the base code and passed on the change."],
	};
}
