import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { uuidv7 } from "@engineering-runtime/providers";
import type { DeliveryOutboxEntry, ObservationInput } from "@engineering-runtime/runtime";
import { ArtifactStore, computeWorkspaceTreeDigest } from "@engineering-runtime/runtime";
import chalk from "chalk";
import { getAgentDir, getPackageDir } from "../config.ts";
import { AuthStorage } from "../core/auth-storage.ts";
import {
	assessLearning,
	type CreateProjectInput,
	correctObservation,
	deliverProjectLocal,
	exportAcceptedBrief,
	importFeedback,
	listObservations,
	listSources,
	openProjectService,
	type ProposeRevisionInput,
	planProject,
	previewRevision,
	proposeFromLearning,
	rebuildObservationProjections,
	reconcileGitHubPrDelivery,
	recordObservation,
	recordSourceReference,
	replanProject,
	requestGitHubPrDelivery,
	resolveLocalActor,
	resolveProjectDatabasePath,
	revokeSourceReference,
	sendGitHubPrDelivery,
} from "../core/project-sdk.ts";
import { SupervisedVerificationExecutor } from "../core/project-verification.ts";
import { createProjectServer } from "../project-server/server.ts";

function printProjectGeneralHelp(): void {
	console.log(`Usage:
  engineering-runtime project create (--input <json> | <json>) [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project propose <id> --input <json> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project accept <id> --proposal <id> --expected-revision <n> [--expected-digest <sha>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project plan <id> [--budget-tokens <n>] [--budget-wall-time <ms>] [--purpose <text>] [--propose] [--expected-revision <n>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project diff <id> --proposal <id> [--database-path <p>] [--json]
  engineering-runtime project replan <id> (--input <json> | <json>) --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project show <id> [--database-path <p>] [--json]
  engineering-runtime project list [--database-path <p>] [--json]
  engineering-runtime project verify <id> --milestone <id> [--cwd <path>] [--candidate-digest <sha>] [--database-path <p>] [--json]
  engineering-runtime project review <id> --milestone <id> --criterion <id> --reviewer <name> [--decision approved|rejected] [--notes <text>] [--cwd <path>] [--candidate-digest <sha>] [--database-path <p>] [--json]
  engineering-runtime project deliver <id> --milestone <id> --destination local [--cwd <path>] [--candidate-digest <sha>] [--export-dir <p>] [--limitations <text>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project deliver-remote <receipt> --repo <owner/name> --base <branch> --head <branch> --credential <id> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project deliver-reconcile <outbox-id> [--credential <id>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project feedback-import <id> --milestone <id> --file <path> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project observe <id> --input <json> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project observe-correct <id> --observation <id> --input <json> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project observe-list <id> [--database-path <p>] [--json]
  engineering-runtime project observe-rebuild <id> [--database-path <p>] [--json]
  engineering-runtime project source-add <id> --uri <uri> [--file <path>] [--content <text>] [--provenance <p>] [--scope <s>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project source-revoke <id> --source-id <id> [--reason <r>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project source-list <id> [--include-revoked] [--database-path <p>] [--json]
  engineering-runtime project export-brief <id> [--database-path <p>] [--json]
  engineering-runtime project run <id> --milestone <id> --expected-revision <n> [--candidate-base <b>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project run-status <id> --run <runId> [--candidate-digest <sha>] [--database-path <p>] [--json]
  engineering-runtime project pause <id> --run <runId> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project resume <id> --run <runId> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project cancel <id> --run <runId> --expected-revision <n> [--reason <r>] [--command-id <id>] [--database-path <p>] [--json]

Manage engineering runtime projects, commitments, and decisions.

Subcommands:
  create        Create a new project (requires absent-revision precondition)
  propose       Propose a revision to an existing project
  accept        Accept a proposed revision to an existing project
  plan          Generate a sourced milestone proposal (read-only unless --propose is set)
  diff          Display impact preview and diff for a proposed revision
  replan        Propose a change of scope with immediate impact preview
  show          Display details and commitments for a project
  list          List all local projects
  verify        Run trusted verification checks for a milestone
  review        Record human review for an inspection criterion
  deliver       Export a local review bundle and manifest for a milestone
  deliver-remote Request remote delivery of a prepared bundle as a GitHub pull request
  deliver-reconcile Reconcile an uncertain remote delivery by querying the remote
  feedback-import Import an authenticated adapter response as milestone feedback (local file, offline)
  observe       Record a supplied-feedback/measurement observation (full contract shape, verbatim)
  observe-correct Record an explicit correction superseding a prior observation (history preserved)
  observe-list  List recorded observations for a project (oldest first)
  observe-rebuild Discard and rebuild the derived observation projections from durable rows
  source-add    Register a durable source reference
  source-revoke Revoke an existing source reference
  source-list   List registered sources for a project
  export-brief  Export concise accepted brief and decision history for task execution
  run           Start a durable serial run for a milestone
  run-status    Show a run's distinct outcome cause and permitted recovery actions
  pause         Pause a run (--run) or the project itself (no --run)
  resume        Resume a paused run (--run) or the project itself (no --run)
  cancel        Cancel a run (--run is required)
  serve         Serve the local workbench on a loopback address (no remote access)

Options:
  --input <json>            JSON string or file path containing project or proposal definition
  --expected-revision <n>   Expected project aggregate revision (CAS check)
  --proposal <id>           Proposal ID to accept
  --expected-digest <sha>   Expected proposal payload digest (exact-hash recheck at acceptance)
  --command-id <id>         Command ID for idempotent retry
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show command help
`);
}

function printCreateHelp(): void {
	console.log(`Usage:
  engineering-runtime project create (--input <json> | <json>) [--command-id <id>] [--database-path <p>] [--json]

Create a new project with an explicit absent-revision precondition.

Options:
  --input <json>       JSON string or file path containing project definition
  --command-id <id>    Command ID for idempotent retry (generated if omitted)
  --database-path <p>  Custom SQLite database path
  --json               Output structured JSON
  --help, -h           Show this help message
`);
}

function printProposeHelp(): void {
	console.log(`Usage:
  engineering-runtime project propose <id> --input <json> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]

Propose a revision to an existing project.

Options:
  --input <json>            JSON string or file path containing proposal definition
  --expected-revision <n>   Expected project aggregate revision (CAS check)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printAcceptHelp(): void {
	console.log(`Usage:
  engineering-runtime project accept <id> --proposal <id> --expected-revision <n> [--expected-digest <sha>] [--command-id <id>] [--database-path <p>] [--json]

Accept a proposed revision to an existing project.

Options:
  --proposal <id>           ID of the proposal to accept
  --expected-revision <n>   Expected project aggregate revision (CAS check)
  --expected-digest <sha>   Expected proposal payload digest (exact-hash recheck at acceptance)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printShowHelp(): void {
	console.log(`Usage:
  engineering-runtime project show <id> [--database-path <p>] [--json]

Display details, brief, and commitments for a project.

Options:
  --database-path <p>  Custom SQLite database path
  --json               Output structured JSON
  --help, -h           Show this help message
`);
}

function printListHelp(): void {
	console.log(`Usage:
  engineering-runtime project list [--database-path <p>] [--json]

List all known local projects.

Options:
  --database-path <p>  Custom SQLite database path
  --json               Output structured JSON
  --help, -h           Show this help message
`);
}

function printLinkTaskHelp(): void {
	console.log(`Usage:
  engineering-runtime project link-task <id> --expected-revision <n> [--milestone <id>] [--task-id <id>] [--objective <obj>] [--cwd <path>] [--command-id <id>] [--database-path <p>] [--json]

Link an engineering task to a project (or atomically create and link a native task).

Options:
  --expected-revision <n>  Expected project aggregate revision (CAS check)
  --milestone <id>         Target milestone ID (optional)
  --task-id <id>           Existing task ID to link (optional)
  --objective <obj>        Objective for newly created task (if task-id omitted)
  --cwd <path>             Workspace CWD for newly created task (defaults to process.cwd())
  --command-id <id>        Command ID for idempotent retry (generated if omitted)
  --database-path <p>      Custom SQLite database path
  --json                   Output structured JSON
  --help, -h               Show this help message
`);
}

function printSourceAddHelp(): void {
	console.log(`Usage:
  engineering-runtime project source-add <id> --uri <uri> [--file <path>] [--content <text>] [--provenance <p>] [--scope <s>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]

Register a durable source reference for a project.

Options:
  --uri <uri>              Unique canonical URI for the source
  --file <path>            Path to local file whose content will be stored and digested
  --content <text>         Inline text content to store and digest
  --provenance <p>         Source origin/provenance description (default: user-supplied)
  --scope <s>              Access scope: project-local or shared (default: project-local)
  --expected-revision <n>  Expected project aggregate revision (CAS check)
  --command-id <id>        Command ID for idempotent retry (generated if omitted)
  --database-path <p>      Custom SQLite database path
  --json                   Output structured JSON
  --help, -h               Show this help message
`);
}

function printSourceRevokeHelp(): void {
	console.log(`Usage:
  engineering-runtime project source-revoke <id> --source-id <id> [--reason <r>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]

Revoke an existing source reference for a project.

Options:
  --source-id <id>         ID of source to revoke
  --reason <r>             Reason for revocation
  --expected-revision <n>  Expected project aggregate revision (CAS check)
  --command-id <id>        Command ID for idempotent retry (generated if omitted)
  --database-path <p>      Custom SQLite database path
  --json                   Output structured JSON
  --help, -h               Show this help message
`);
}

function printSourceListHelp(): void {
	console.log(`Usage:
  engineering-runtime project source-list <id> [--include-revoked] [--database-path <p>] [--json]
  engineering-runtime project export-brief <id> [--database-path <p>] [--json]

List registered source references for a project.

Options:
  --include-revoked    Include revoked sources in output
  --database-path <p>  Custom SQLite database path
  --json               Output structured JSON
  --help, -h           Show this help message
`);
}

function printPlanHelp(): void {
	console.log(`Usage:
  engineering-runtime project plan <id> [--budget-tokens <n>] [--budget-wall-time <ms>] [--purpose <text>] [--propose] [--expected-revision <n>] [--command-id <id>] [--database-path <p>] [--json]

Generate a sourced milestone proposal using deterministic offline planning.
Read-only planning: does not mutate workspace files or repository code.
Use --propose with --expected-revision to record the proposal in project aggregate history.

Options:
  --budget-tokens <n>      Maximum token budget for proposal
  --budget-wall-time <ms>  Maximum wall-time budget in milliseconds
  --purpose <text>         High-level planning purpose or context
  --propose                Atomically submit the generated proposal (requires --expected-revision)
  --expected-revision <n>  Expected project revision for atomic proposal submission
  --command-id <id>        Command ID for idempotent retry (generated if omitted)
  --database-path <p>      Custom SQLite database path
  --json                   Output structured JSON
  --help, -h               Show this help message
`);
}

function printDiffHelp(): void {
	console.log(`Usage:
  engineering-runtime project diff <id> --proposal <id> [--database-path <p>] [--json]

Display detailed impact preview and diff for a proposed revision against project aggregate history.

Options:
  --proposal <id>      Proposal ID to diff
  --database-path <p>  Custom SQLite database path
  --json               Output structured JSON
  --help, -h           Show this help message
`);
}

function printReplanHelp(): void {
	console.log(`Usage:
  engineering-runtime project replan <id> (--input <json> | <json>) --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]

Propose a scope change with immediate impact preview and validation against project aggregate history.

Options:
  --input <json>           JSON string or file path containing revised proposal definition
  --expected-revision <n>  Expected project aggregate revision (CAS check)
  --command-id <id>        Command ID for idempotent retry (generated if omitted)
  --database-path <p>      Custom SQLite database path
  --json                   Output structured JSON
  --help, -h               Show this help message
`);
}

function printServeHelp(): void {
	console.log(`Usage:
  engineering-runtime project serve [--port <n>] [--database-path <p>]

Serve the local project workbench for this machine only.

The server binds ONLY to an explicit loopback address (127.0.0.1) on an
ephemeral port and opens the local runtime database. There is no remote
access flag in this release: --host, --remote, and --bind do not exist.

On start the CLI prints the launch URL and a single one-time code. Enter
the code in the browser to open an owner session; the code is consumed on
first use and never appears in a URL afterwards. Untrusted previews are
served from a second loopback listener on its own port (separate origin).

Options:
  --port <n>            Local port to bind (default: 0, an ephemeral loopback port)
  --database-path <p>   Local runtime SQLite database path
  --help, -h            Show this help message
`);
}

function printDeliverHelp(): void {
	console.log(`Usage:
  engineering-runtime project deliver <id> --milestone <id> --destination local [--cwd <path>] [--candidate-digest <sha>] [--export-dir <p>] [--limitations <text>] [--command-id <id>] [--database-path <p>] [--json]

Export a reviewable local delivery bundle and manifest from actual
milestone artifacts. Missing, stale, or unsatisfied evidence is refused
(never silently omitted), and a bound durable scope approval for the exact
content is rechecked before export. Preparation and acceptance are separate
records: this command prepares the bundle; the owner's review decision is
recorded separately against the returned receipt.

Only '--destination local' is supported by this command. Remote delivery of
a prepared receipt is requested with 'project deliver-remote' and recovered
with 'project deliver-reconcile'.

Options:
  --milestone <id>          Milestone to deliver (required)
  --destination <d>         Delivery destination, must be 'local' (required)
  --cwd <path>              Candidate workspace directory (defaults to process.cwd())
  --candidate-digest <sha>  Explicit candidate tree digest (rechecked against --cwd when both are given)
  --export-dir <p>          Bundle export root (defaults to <agent-dir>/deliveries)
  --limitations <text>      Known limitation to bind into the manifest (repeatable)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printDeliverRemoteHelp(): void {
	console.log(`Usage:
  engineering-runtime project deliver-remote <receipt> --repo <owner/name> --base <branch> --head <branch> --credential <id> [--title <text>] [--cwd <path>] [--candidate-digest <sha>] [--command-id <id>] [--database-path <p>] [--json]

Request remote delivery of a prepared local delivery as a GitHub pull
request. The outbox entry is persisted before any remote work, gated on
explicit target configuration, the current candidate digest, and a standing
or one-off scoped durable approval for the exact receipt and target.
Uncertain effects (no remote response) persist for 'project
deliver-reconcile': the remote is queried for the delivery marker and the
existing pull request is adopted instead of opening a second one.

Options:
  --repo <owner/name>       Target repository, explicit (required)
  --base <branch>           Base branch the pull request targets (required)
  --head <branch>           Head branch carrying the candidate, must differ from --base (required)
  --credential <id>         Credential id in the authorized store (required, resolved at send time only)
  --title <text>            Pull request title (defaults to an evidence-linked title)
  --cwd <path>              Candidate workspace directory (rechecked against the prepared digest)
  --candidate-digest <sha>  Explicit candidate tree digest (must match the prepared digest)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printDeliverReconcileHelp(): void {
	console.log(`Usage:
  engineering-runtime project deliver-reconcile <outbox-id> [--credential <id>] [--command-id <id>] [--database-path <p>] [--json]

Reconcile an uncertain remote delivery (sending after an interrupt,
needs-reconciliation, or quota pause) by querying the remote for the
delivery marker. An existing pull request is adopted; absence re-arms the
entry while attempts remain. Never sends blindly.

Options:
  --credential <id>         Credential id for authenticated queries (optional)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printFeedbackImportHelp(): void {
	console.log(`Usage:
  engineering-runtime project feedback-import <id> --milestone <id> --file <path> [--command-id <id>] [--database-path <p>] [--json]

Import an authenticated issue / pull-request / review / CI event response
from a local file (offline fixture) as normalized feedback linked to the
owning milestone. Every imported event carries a stable source ID and
repository scope; replaying the same file collapses to a single effect
(reported as duplicate). There is no webhook listener in this release:
only local files are read, never the network.

Review instruction text is untrusted task input: it is quarantined and can
never widen capability grants or rewrite accepted scope. Whether an
imported check verifies the milestone is decided later through the 07
verification binding — stale or unrelated checks cannot verify it.

Options:
  --milestone <id>          Owning milestone to link (required, must exist in the project)
  --file <path>             JSON file with the authenticated adapter response (required)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printObserveHelp(): void {
	console.log(`Usage:
  engineering-runtime project observe <id> --input <json> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project observe-correct <id> --observation <id> --input <json> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project observe-list <id> [--database-path <p>] [--json]
  engineering-runtime project observe-rebuild <id> [--database-path <p>] [--json]

Record supplied feedback and measurements as durable observations carrying
the full Observation contract shape (source, collector, collection
time/window, subject/cohort, criterion or outcome hypothesis, measurement
method, artifact reference, limitations, access scope). Method, window, and
limitations are retained verbatim. Imported feedback is attributed
testimony; a manually entered result is not independently measured
telemetry (see --input provenance: "testimony" vs "manual-entry").

Correction appends a new row superseding the prior observation id; history
is preserved, never edited in place. Revoking an 08 source ref cascades to
derived eligibility (observe-list shows supersede pointers; eligibility is
derived at read time). Rebuild discards the derived index and rebuilds it
from durable rows. Unknown results remain unknown after restart. Learnings
in --input suggestions stay suggestions: observing never creates proposals,
decisions, or instruction changes (the 08 bridge is a separate step).

Options:
  --input <json>            JSON string or file path with the observation contract fields (required for observe, observe-correct)
  --observation <id>        Prior observation id to correct (required for observe-correct)
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printRunHelp(): void {
	console.log(`Usage:
  engineering-runtime project run <id> --milestone <id> --expected-revision <n> [--candidate-base <b>] [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project run-status <id> --run <runId> [--candidate-digest <sha>] [--database-path <p>] [--json]
  engineering-runtime project pause <id> --run <runId> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project resume <id> --run <runId> --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]
  engineering-runtime project cancel <id> --run <runId> --expected-revision <n> [--reason <r>] [--command-id <id>] [--database-path <p>] [--json]

Start, pause, resume, or cancel a durable serial run for a milestone.
Attempt dispatch is persisted before any driver work; the run holds a
fenced single-run lease per milestone. Completion never accepts the
milestone; acceptance is a separate gate.

run-status is read-only: it reports the run's distinct outcome cause
(denied authority, expired approval, budget pause, missing credential,
failed check, or uncertain effect) with the permitted recovery actions.
Reducing work or cancelling preserves spent usage, evidence, and decision
history; scope is never weakened automatically to pass.

Without --run, pause/resume keep their legacy meaning (project lifecycle).
Cancel always requires --run.

Options:
  --milestone <id>          Milestone to run (required for run)
  --run <runId>             Run ID to pause, resume, cancel, or report status on (required for run-status)
  --candidate-digest <sha>  Candidate tree digest the status assessment binds (derived from bound evidence when omitted)
  --expected-revision <n>   Expected project aggregate revision (CAS check, re-read per command)
  --candidate-base <b>      Candidate base for isolated per-attempt workspaces
  --reason <r>              Reason for cancellation
  --command-id <id>         Command ID for idempotent retry (generated if omitted)
  --database-path <p>       Custom SQLite database path
  --json                    Output structured JSON
  --help, -h                Show this help message
`);
}

function printOutboxEntry(entry: DeliveryOutboxEntry, asJson: boolean, commandId: string): void {
	if (asJson) {
		console.log(JSON.stringify({ commandId, entry }, null, 2));
		return;
	}
	console.log(`Remote delivery outbox entry '${entry.outboxId}' (receipt '${entry.receipt}').`);
	console.log(`Command ID: ${commandId}`);
	console.log(`Status: ${entry.status}`);
	console.log(`Target: ${entry.repository} (${entry.headBranch} into ${entry.baseBranch})`);
	console.log(`Attempts: ${entry.attempts}`);
	if (entry.remoteIdentity) {
		console.log(`Pull request: ${entry.remoteIdentity.prUrl} (#${entry.remoteIdentity.prNumber})`);
	}
	if (entry.nextRetryAt) {
		console.log(`Retry after: ${entry.nextRetryAt}`);
	}
	if (entry.lastError) {
		console.log(`Detail: ${entry.lastError}`);
	}
	if (entry.status === "needs-reconciliation" || entry.status === "paused") {
		console.log(`Recover with: engineering-runtime project deliver-reconcile ${entry.outboxId} [--credential <id>]`);
	}
}

interface ParsedProjectArgs {
	subcommand?: string;
	help: boolean;
	json: boolean;
	commandId?: string;
	inputRaw?: string;
	expectedRevisionRaw?: string;
	expectedDigest?: string;
	proposalId?: string;
	milestoneId?: string;
	runId?: string;
	candidateBase?: string;
	taskId?: string;
	objective?: string;
	cwd?: string;
	action?: string;
	reason?: string;
	destination?: string;
	exportDir?: string;
	limitations?: string[];
	repo?: string;
	baseBranch?: string;
	headBranch?: string;
	credentialId?: string;
	title?: string;
	scopeDigest?: string;
	candidateDigest?: string;
	targetRevisionRaw?: string;
	supersedesDecisionId?: string;
	criterionId?: string;
	reviewer?: string;
	decision?: string;
	notes?: string;
	uri?: string;
	file?: string;
	content?: string;
	provenance?: string;
	scope?: string;
	sourceId?: string;
	observationId?: string;
	question?: string;
	window?: string;
	subject?: string;
	outcomeHypothesis?: string;
	includeRevoked?: boolean;
	budgetTokensRaw?: string;
	budgetWallTimeRaw?: string;
	purpose?: string;
	propose?: boolean;
	portRaw?: string;
	databasePath?: string;
	positionals: string[];
	unknownOption?: string;
	missingOptionValue?: string;
}

function parseProjectArgs(args: string[]): ParsedProjectArgs {
	const parsed: ParsedProjectArgs = {
		help: false,
		json: false,
		positionals: [],
	};

	if (args.length <= 1 || args[1] === "--help" || args[1] === "-h" || args[1] === "help") {
		parsed.help = true;
		return parsed;
	}

	parsed.subcommand = args[1];
	const subArgs = args.slice(2);

	for (let i = 0; i < subArgs.length; i++) {
		const arg = subArgs[i];
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
		} else if (arg === "--json") {
			parsed.json = true;
		} else if (arg === "--command-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--command-id";
				return parsed;
			}
			parsed.commandId = subArgs[i];
		} else if (arg.startsWith("--command-id=")) {
			parsed.commandId = arg.slice("--command-id=".length);
		} else if (arg === "--expected-revision") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--expected-revision";
				return parsed;
			}
			parsed.expectedRevisionRaw = subArgs[i];
		} else if (arg.startsWith("--expected-revision=")) {
			parsed.expectedRevisionRaw = arg.slice("--expected-revision=".length);
		} else if (arg === "--expected-digest") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--expected-digest";
				return parsed;
			}
			parsed.expectedDigest = subArgs[i];
		} else if (arg.startsWith("--expected-digest=")) {
			parsed.expectedDigest = arg.slice("--expected-digest=".length);
		} else if (arg === "--proposal" || arg === "--proposal-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--proposal";
				return parsed;
			}
			parsed.proposalId = subArgs[i];
		} else if (arg.startsWith("--proposal=")) {
			parsed.proposalId = arg.slice("--proposal=".length);
		} else if (arg.startsWith("--proposal-id=")) {
			parsed.proposalId = arg.slice("--proposal-id=".length);
		} else if (arg === "--milestone" || arg === "--milestone-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--milestone";
				return parsed;
			}
			parsed.milestoneId = subArgs[i];
		} else if (arg.startsWith("--milestone=")) {
			parsed.milestoneId = arg.slice("--milestone=".length);
		} else if (arg.startsWith("--milestone-id=")) {
			parsed.milestoneId = arg.slice("--milestone-id=".length);
		} else if (arg === "--run" || arg === "--run-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--run";
				return parsed;
			}
			parsed.runId = subArgs[i];
		} else if (arg.startsWith("--run=")) {
			parsed.runId = arg.slice("--run=".length);
		} else if (arg.startsWith("--run-id=")) {
			parsed.runId = arg.slice("--run-id=".length);
		} else if (arg === "--candidate-base") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--candidate-base";
				return parsed;
			}
			parsed.candidateBase = subArgs[i];
		} else if (arg.startsWith("--candidate-base=")) {
			parsed.candidateBase = arg.slice("--candidate-base=".length);
		} else if (arg === "--criterion" || arg === "--criterion-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--criterion";
				return parsed;
			}
			parsed.criterionId = subArgs[i];
		} else if (arg.startsWith("--criterion=")) {
			parsed.criterionId = arg.slice("--criterion=".length);
		} else if (arg.startsWith("--criterion-id=")) {
			parsed.criterionId = arg.slice("--criterion-id=".length);
		} else if (arg === "--reviewer") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--reviewer";
				return parsed;
			}
			parsed.reviewer = subArgs[i];
		} else if (arg.startsWith("--reviewer=")) {
			parsed.reviewer = arg.slice("--reviewer=".length);
		} else if (arg === "--decision") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--decision";
				return parsed;
			}
			parsed.decision = subArgs[i];
		} else if (arg.startsWith("--decision=")) {
			parsed.decision = arg.slice("--decision=".length);
		} else if (arg === "--notes") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--notes";
				return parsed;
			}
			parsed.notes = subArgs[i];
		} else if (arg.startsWith("--notes=")) {
			parsed.notes = arg.slice("--notes=".length);
		} else if (arg === "--task-id" || arg === "--task") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--task-id";
				return parsed;
			}
			parsed.taskId = subArgs[i];
		} else if (arg.startsWith("--task-id=")) {
			parsed.taskId = arg.slice("--task-id=".length);
		} else if (arg.startsWith("--task=")) {
			parsed.taskId = arg.slice("--task=".length);
		} else if (arg === "--objective") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--objective";
				return parsed;
			}
			parsed.objective = subArgs[i];
		} else if (arg.startsWith("--objective=")) {
			parsed.objective = arg.slice("--objective=".length);
		} else if (arg === "--cwd") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--cwd";
				return parsed;
			}
			parsed.cwd = subArgs[i];
		} else if (arg.startsWith("--cwd=")) {
			parsed.cwd = arg.slice("--cwd=".length);
		} else if (arg === "--action") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--action";
				return parsed;
			}
			parsed.action = subArgs[i];
		} else if (arg.startsWith("--action=")) {
			parsed.action = arg.slice("--action=".length);
		} else if (arg === "--destination") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--destination";
				return parsed;
			}
			parsed.destination = subArgs[i];
		} else if (arg.startsWith("--destination=")) {
			parsed.destination = arg.slice("--destination=".length);
		} else if (arg === "--export-dir") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--export-dir";
				return parsed;
			}
			parsed.exportDir = subArgs[i];
		} else if (arg.startsWith("--export-dir=")) {
			parsed.exportDir = arg.slice("--export-dir=".length);
		} else if (arg === "--limitations") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--limitations";
				return parsed;
			}
			parsed.limitations ??= [];
			parsed.limitations.push(subArgs[i]);
		} else if (arg.startsWith("--limitations=")) {
			parsed.limitations ??= [];
			parsed.limitations.push(arg.slice("--limitations=".length));
		} else if (arg === "--repo") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--repo";
				return parsed;
			}
			parsed.repo = subArgs[i];
		} else if (arg.startsWith("--repo=")) {
			parsed.repo = arg.slice("--repo=".length);
		} else if (arg === "--base") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--base";
				return parsed;
			}
			parsed.baseBranch = subArgs[i];
		} else if (arg.startsWith("--base=")) {
			parsed.baseBranch = arg.slice("--base=".length);
		} else if (arg === "--head") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--head";
				return parsed;
			}
			parsed.headBranch = subArgs[i];
		} else if (arg.startsWith("--head=")) {
			parsed.headBranch = arg.slice("--head=".length);
		} else if (arg === "--credential") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--credential";
				return parsed;
			}
			parsed.credentialId = subArgs[i];
		} else if (arg.startsWith("--credential=")) {
			parsed.credentialId = arg.slice("--credential=".length);
		} else if (arg === "--title") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--title";
				return parsed;
			}
			parsed.title = subArgs[i];
		} else if (arg.startsWith("--title=")) {
			parsed.title = arg.slice("--title=".length);
		} else if (arg === "--reason") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--reason";
				return parsed;
			}
			parsed.reason = subArgs[i];
		} else if (arg.startsWith("--reason=")) {
			parsed.reason = arg.slice("--reason=".length);
		} else if (arg === "--scope-digest") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--scope-digest";
				return parsed;
			}
			parsed.scopeDigest = subArgs[i];
		} else if (arg.startsWith("--scope-digest=")) {
			parsed.scopeDigest = arg.slice("--scope-digest=".length);
		} else if (arg === "--candidate-digest") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--candidate-digest";
				return parsed;
			}
			parsed.candidateDigest = subArgs[i];
		} else if (arg.startsWith("--candidate-digest=")) {
			parsed.candidateDigest = arg.slice("--candidate-digest=".length);
		} else if (arg === "--target-revision") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--target-revision";
				return parsed;
			}
			parsed.targetRevisionRaw = subArgs[i];
		} else if (arg.startsWith("--target-revision=")) {
			parsed.targetRevisionRaw = arg.slice("--target-revision=".length);
		} else if (arg === "--supersedes" || arg === "--supersedes-decision-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--supersedes";
				return parsed;
			}
			parsed.supersedesDecisionId = subArgs[i];
		} else if (arg.startsWith("--supersedes=")) {
			parsed.supersedesDecisionId = arg.slice("--supersedes=".length);
		} else if (arg.startsWith("--supersedes-decision-id=")) {
			parsed.supersedesDecisionId = arg.slice("--supersedes-decision-id=".length);
		} else if (arg === "--input") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--input";
				return parsed;
			}
			parsed.inputRaw = subArgs[i];
		} else if (arg.startsWith("--input=")) {
			parsed.inputRaw = arg.slice("--input=".length);
		} else if (arg === "--question") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--question";
				return parsed;
			}
			parsed.question = subArgs[i];
		} else if (arg.startsWith("--question=")) {
			parsed.question = arg.slice("--question=".length);
		} else if (arg === "--window") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--window";
				return parsed;
			}
			parsed.window = subArgs[i];
		} else if (arg.startsWith("--window=")) {
			parsed.window = arg.slice("--window=".length);
		} else if (arg === "--subject") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--subject";
				return parsed;
			}
			parsed.subject = subArgs[i];
		} else if (arg.startsWith("--subject=")) {
			parsed.subject = arg.slice("--subject=".length);
		} else if (arg === "--hypothesis" || arg === "--outcome-hypothesis") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--hypothesis";
				return parsed;
			}
			parsed.outcomeHypothesis = subArgs[i];
		} else if (arg.startsWith("--hypothesis=")) {
			parsed.outcomeHypothesis = arg.slice("--hypothesis=".length);
		} else if (arg.startsWith("--outcome-hypothesis=")) {
			parsed.outcomeHypothesis = arg.slice("--outcome-hypothesis=".length);
		} else if (arg === "--database-path") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--database-path";
				return parsed;
			}
			parsed.databasePath = subArgs[i];
		} else if (arg.startsWith("--database-path=")) {
			parsed.databasePath = arg.slice("--database-path=".length);
		} else if (arg === "--include-revoked") {
			parsed.includeRevoked = true;
		} else if (arg === "--uri") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--uri";
				return parsed;
			}
			parsed.uri = subArgs[i];
		} else if (arg.startsWith("--uri=")) {
			parsed.uri = arg.slice("--uri=".length);
		} else if (arg === "--file") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--file";
				return parsed;
			}
			parsed.file = subArgs[i];
		} else if (arg.startsWith("--file=")) {
			parsed.file = arg.slice("--file=".length);
		} else if (arg === "--content") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--content";
				return parsed;
			}
			parsed.content = subArgs[i];
		} else if (arg.startsWith("--content=")) {
			parsed.content = arg.slice("--content=".length);
		} else if (arg === "--provenance") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--provenance";
				return parsed;
			}
			parsed.provenance = subArgs[i];
		} else if (arg.startsWith("--provenance=")) {
			parsed.provenance = arg.slice("--provenance=".length);
		} else if (arg === "--scope" || arg === "--access-scope") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--scope";
				return parsed;
			}
			parsed.scope = subArgs[i];
		} else if (arg.startsWith("--scope=")) {
			parsed.scope = arg.slice("--scope=".length);
		} else if (arg.startsWith("--access-scope=")) {
			parsed.scope = arg.slice("--access-scope=".length);
		} else if (arg === "--source-id" || arg === "--source") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--source-id";
				return parsed;
			}
			parsed.sourceId = subArgs[i];
		} else if (arg.startsWith("--source-id=")) {
			parsed.sourceId = arg.slice("--source-id=".length);
		} else if (arg.startsWith("--source=")) {
			parsed.sourceId = arg.slice("--source=".length);
		} else if (arg === "--observation" || arg === "--observation-id") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--observation";
				return parsed;
			}
			parsed.observationId = subArgs[i];
		} else if (arg.startsWith("--observation=")) {
			parsed.observationId = arg.slice("--observation=".length);
		} else if (arg.startsWith("--observation-id=")) {
			parsed.observationId = arg.slice("--observation-id=".length);
		} else if (arg === "--propose") {
			parsed.propose = true;
		} else if (arg === "--budget-tokens") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--budget-tokens";
				return parsed;
			}
			parsed.budgetTokensRaw = subArgs[i];
		} else if (arg.startsWith("--budget-tokens=")) {
			parsed.budgetTokensRaw = arg.slice("--budget-tokens=".length);
		} else if (arg === "--budget-wall-time") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--budget-wall-time";
				return parsed;
			}
			parsed.budgetWallTimeRaw = subArgs[i];
		} else if (arg.startsWith("--budget-wall-time=")) {
			parsed.budgetWallTimeRaw = arg.slice("--budget-wall-time=".length);
		} else if (arg === "--purpose") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--purpose";
				return parsed;
			}
			parsed.purpose = subArgs[i];
		} else if (arg.startsWith("--purpose=")) {
			parsed.purpose = arg.slice("--purpose=".length);
		} else if (arg === "--port") {
			i++;
			if (i >= subArgs.length) {
				parsed.missingOptionValue = "--port";
				return parsed;
			}
			parsed.portRaw = subArgs[i];
		} else if (arg.startsWith("--port=")) {
			parsed.portRaw = arg.slice("--port=".length);
		} else if (arg.startsWith("-")) {
			parsed.unknownOption = arg;
			return parsed;
		} else {
			parsed.positionals.push(arg);
		}
	}

	return parsed;
}

/**
 * Resolve the directory holding built workbench assets, if one is present.
 * The server runs without static assets when none is found (boot page only).
 */
function resolveWorkbenchDir(): string | undefined {
	const candidates = [
		process.env.ENGINEERING_RUNTIME_WORKBENCH_DIR,
		join(getPackageDir(), "..", "workbench", "dist"),
		join(getPackageDir(), "..", "..", "workbench", "dist"),
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate) && existsSync(join(candidate, "index.js"))) {
			return candidate;
		}
	}
	return undefined;
}

/**
 * Handle project commands before ordinary chat or session interpretation.
 * Returns true if the command was recognized as a project command, false otherwise.
 */
export async function handleProjectCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "project") {
		return false;
	}

	const parsed = parseProjectArgs(args);

	if (parsed.missingOptionValue) {
		console.error(chalk.red(`Error: Missing value for ${parsed.missingOptionValue}`));
		process.exitCode = 1;
		return true;
	}

	if (parsed.unknownOption) {
		console.error(chalk.red(`Error: Unknown option '${parsed.unknownOption}' for project command`));
		process.exitCode = 1;
		return true;
	}

	if (parsed.subcommand === undefined || parsed.subcommand === "help") {
		printProjectGeneralHelp();
		return true;
	}

	switch (parsed.subcommand) {
		case "create": {
			if (parsed.help) {
				printCreateHelp();
				return true;
			}

			let raw = parsed.inputRaw;
			if (!raw && parsed.positionals.length > 0) {
				raw = parsed.positionals[0];
			}

			if (!raw) {
				console.error(chalk.red("Error: Missing required --input <json> or inline JSON for project create"));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project create (--input <json> | <json>) [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			let jsonContent = raw.trim();
			if (!jsonContent.startsWith("{") && existsSync(resolve(jsonContent))) {
				try {
					jsonContent = readFileSync(resolve(jsonContent), "utf-8").trim();
				} catch (readError) {
					console.error(
						chalk.red(
							`Error: Failed to read input file: ${readError instanceof Error ? readError.message : String(readError)}`,
						),
					);
					process.exitCode = 1;
					return true;
				}
			}

			let inputObj: unknown;
			try {
				inputObj = JSON.parse(jsonContent);
			} catch (parseError) {
				console.error(
					chalk.red(
						`Error: Invalid JSON input: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (typeof inputObj !== "object" || inputObj === null || Array.isArray(inputObj)) {
				console.error(chalk.red("Error: Project input must be a valid JSON object"));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.createProject({
					commandId: finalCommandId,
					expectedRevision: null,
					actor,
					input: inputObj as CreateProjectInput,
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								project: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Created project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Revision: ${result.revision}`);
					console.log(`Objective: ${result.result.objective}`);
					console.log(`Lifecycle: ${result.result.lifecycle}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "propose": {
			if (parsed.help) {
				printProposeHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project propose."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project propose <id> --input <json> --expected-revision <n> [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project propose."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			let raw = parsed.inputRaw;
			if (!raw && parsed.positionals.length > 1) {
				raw = parsed.positionals[1];
			}

			if (!raw) {
				console.error(chalk.red("Error: Missing required --input <json> for project propose."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project propose <id> --input <json> --expected-revision <n> [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			let jsonContent = raw.trim();
			if (!jsonContent.startsWith("{") && existsSync(resolve(jsonContent))) {
				try {
					jsonContent = readFileSync(resolve(jsonContent), "utf-8").trim();
				} catch (readError) {
					console.error(
						chalk.red(
							`Error: Failed to read input file: ${readError instanceof Error ? readError.message : String(readError)}`,
						),
					);
					process.exitCode = 1;
					return true;
				}
			}

			let inputObj: unknown;
			try {
				inputObj = JSON.parse(jsonContent);
			} catch (parseError) {
				console.error(
					chalk.red(
						`Error: Invalid JSON input: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (typeof inputObj !== "object" || inputObj === null || Array.isArray(inputObj)) {
				console.error(chalk.red("Error: Proposal input must be a valid JSON object"));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.proposeRevision({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					input: inputObj as ProposeRevisionInput,
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								proposal: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Proposed revision for project '${result.projectId}'.`);
					console.log(`Proposal ID: ${result.result.id}`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Aggregate Revision: ${result.revision}`);
					console.log(`Based on Revision: ${result.result.basedOnRevision}`);
					console.log(`Rationale: ${result.result.rationale}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "accept": {
			if (parsed.help) {
				printAcceptHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project accept."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project accept <id> --proposal <id> --expected-revision <n> [--expected-digest <sha>] [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const proposalId = parsed.proposalId?.trim();
			if (!proposalId) {
				console.error(chalk.red("Error: Missing required --proposal <id> for project accept."));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project accept."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.acceptRevision({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					proposalId,
					...(parsed.expectedDigest !== undefined ? { expectedPayloadDigest: parsed.expectedDigest.trim() } : {}),
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								project: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Accepted proposal '${proposalId}' for project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Aggregate Revision: ${result.revision}`);
					console.log(`Accepted Plan Revision: ${result.result.acceptedPlanRevision}`);
					console.log(`Lifecycle: ${result.result.lifecycle}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "plan": {
			if (parsed.help) {
				printPlanHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project plan."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project plan <id> [--budget-tokens <n>] [--budget-wall-time <ms>] [--purpose <text>] [--propose] [--expected-revision <n>] [--command-id <id>] [--database-path <p>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			let budgetTokens: number | undefined;
			if (parsed.budgetTokensRaw !== undefined) {
				budgetTokens = parseInt(parsed.budgetTokensRaw, 10);
				if (Number.isNaN(budgetTokens) || budgetTokens <= 0) {
					console.error(chalk.red("Error: --budget-tokens must be a positive integer."));
					process.exitCode = 1;
					return true;
				}
			}

			let budgetWallTimeMs: number | undefined;
			if (parsed.budgetWallTimeRaw !== undefined) {
				budgetWallTimeMs = parseInt(parsed.budgetWallTimeRaw, 10);
				if (Number.isNaN(budgetWallTimeMs) || budgetWallTimeMs <= 0) {
					console.error(chalk.red("Error: --budget-wall-time must be a positive integer."));
					process.exitCode = 1;
					return true;
				}
			}

			let expectedRev: number | undefined;
			if (parsed.expectedRevisionRaw !== undefined) {
				expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
				if (Number.isNaN(expectedRev) || expectedRev < 0) {
					console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
					process.exitCode = 1;
					return true;
				}
			}

			if (parsed.propose && expectedRev === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> when --propose is set."));
				process.exitCode = 1;
				return true;
			}

			try {
				const report = await planProject(projectId, {
					purpose: parsed.purpose?.trim(),
					budgetTokens,
					budgetWallTimeMs,
					propose: parsed.propose,
					expectedRevision: expectedRev,
					commandId: parsed.commandId,
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(JSON.stringify(report, null, 2));
				} else {
					console.log(`Plan Proposal for Project '${report.projectId}':`);
					console.log(`Current Revision: r${report.currentRevision}`);
					console.log(`Objective: ${report.objective}`);
					console.log(`Rationale: ${report.proposal.rationale}`);
					console.log(`Proposal ID: ${report.proposal.id}`);

					const pva = report.proposedVsAccepted;
					console.log("\nProposed vs Accepted:");
					if (pva.proposedOutcome) {
						console.log(`  Proposed Outcome: ${pva.proposedOutcome}`);
					}
					if (pva.acceptedOutcome) {
						console.log(`  Accepted Outcome: ${pva.acceptedOutcome}`);
					}
					console.log(
						`  Proposed Milestones: ${pva.proposedMilestonesCount} (New: ${pva.newMilestoneTitles.length}, Modified: ${pva.modifiedMilestoneTitles.length})`,
					);
					for (const title of pva.newMilestoneTitles) {
						console.log(`    + [NEW] ${title}`);
					}
					for (const title of pva.modifiedMilestoneTitles) {
						console.log(`    * [MOD] ${title}`);
					}

					if (report.investigationTasks.length > 0) {
						console.log("\nInvestigation Tasks Recommended:");
						for (const inv of report.investigationTasks) {
							console.log(`  - [${inv.id}] ${inv.objective}`);
							console.log(`    Reason: ${inv.reason}`);
							console.log(`    Assumption: ${inv.relatedAssumption}`);
						}
					}

					if (report.alternatives.length > 0) {
						console.log("\nAlternative Scope:");
						for (const alt of report.alternatives) {
							console.log(`  - ${alt}`);
						}
					}

					if (report.estimates) {
						console.log("\nEstimates:");
						if (report.estimates.totalTokens !== undefined) {
							console.log(`  Total Tokens: ${report.estimates.totalTokens}`);
						}
						if (report.estimates.totalWallTimeMs !== undefined) {
							console.log(`  Total Wall Time: ${report.estimates.totalWallTimeMs}ms`);
						}
						for (const item of report.estimates.items) {
							console.log(
								`  - ${item.milestoneId ?? "overall"}: uncertainty=${item.uncertainty}, basis='${item.basis}'`,
							);
						}
					}

					if (report.commandResult) {
						console.log("\nProposal recorded in project aggregate history:");
						console.log(`  Aggregate Revision: ${report.commandResult.revision}`);
						console.log(`  Event IDs: ${report.commandResult.eventIds.join(", ")}`);
					} else {
						console.log(
							`\n(Draft only: pass --propose --expected-revision ${report.currentRevision} to submit to project aggregate history)`,
						);
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "diff": {
			if (parsed.help) {
				printDiffHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project diff."));
				console.error(
					chalk.dim("Usage: engineering-runtime project diff <id> --proposal <id> [--database-path <p>] [--json]"),
				);
				process.exitCode = 1;
				return true;
			}

			const proposalId = parsed.proposalId?.trim();
			if (!proposalId) {
				console.error(chalk.red("Error: Missing required --proposal <id> for project diff."));
				process.exitCode = 1;
				return true;
			}

			try {
				const preview = await previewRevision(projectId, proposalId, {
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(JSON.stringify(preview, null, 2));
				} else {
					console.log(
						`Revision Impact Preview for Proposal '${preview.proposalId}' (Project '${preview.projectId}'):`,
					);
					console.log(`Based on Revision: r${preview.basedOnRevision}`);
					console.log(`Current Aggregate Revision: r${preview.currentRevision}`);
					console.log(`Payload Digest: ${preview.proposalPayloadDigest}`);

					console.log("\nMilestone Work Changes:");
					const w = preview.workDiff;
					for (const m of w.added) console.log(`  + [ADDED] ${m.title} (${m.id})`);
					for (const m of w.modified) console.log(`  * [MODIFIED] ${m.title} (${m.id}): ${m.changes.join("; ")}`);
					for (const m of w.dropped) console.log(`  - [DROPPED] ${m.title} (${m.id}) [${m.disposition}]`);
					for (const m of w.kept) console.log(`  = [KEPT] ${m.title} (${m.id})`);

					console.log("\nCriteria Changes:");
					const c = preview.criteriaDiff;
					for (const crit of c.added) console.log(`  + [ADDED] ${crit.id} (v${crit.version}): ${crit.statement}`);
					for (const crit of c.modified) {
						console.log(
							`  * [MODIFIED] ${crit.id}: v${crit.oldVersion} -> v${crit.newVersion}${crit.statementChanged ? " (statement updated)" : ""}`,
						);
					}
					for (const crit of c.removed) console.log(`  - [REMOVED] ${crit.id}: ${crit.statement}`);

					if (preview.evidenceInvalidations.length > 0) {
						console.log("\nEvidence Invalidations (Prior passing runs requiring re-verification):");
						for (const inv of preview.evidenceInvalidations) {
							console.log(
								`  ! Criterion '${inv.criterionId}': ${inv.reason} (${inv.affectedPriorRuns} prior runs affected)`,
							);
						}
					}

					if (preview.taskImpacts.length > 0) {
						console.log("\nTask Impacts:");
						for (const t of preview.taskImpacts) {
							console.log(`  - Task '${t.taskId}' [${t.disposition.toUpperCase()}]: ${t.reason}`);
						}
					}

					if (preview.coverageWarnings.length > 0) {
						console.log("\nCoverage Warnings:");
						for (const w of preview.coverageWarnings) {
							console.log(`  ? WARNING: ${w}`);
						}
					}

					console.log("\nBudget Impact:");
					console.log(
						`  Tokens: ${preview.budgetDiff.currentTokens ?? 0} -> ${preview.budgetDiff.proposedTokens ?? 0} (delta: ${preview.budgetDiff.tokensDelta ?? 0})`,
					);
					console.log(
						`  Wall Time: ${preview.budgetDiff.currentWallTimeMs ?? 0}ms -> ${preview.budgetDiff.proposedWallTimeMs ?? 0}ms (delta: ${preview.budgetDiff.wallTimeDelta ?? 0}ms)`,
					);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "replan": {
			if (parsed.help) {
				printReplanHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project replan."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project replan <id> (--input <json> | <json>) --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project replan."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			let raw = parsed.inputRaw;
			if (!raw && parsed.positionals.length > 1) {
				raw = parsed.positionals[1];
			}

			if (!raw) {
				console.error(chalk.red("Error: Missing required --input <json> for project replan."));
				process.exitCode = 1;
				return true;
			}

			let jsonContent = raw.trim();
			if (!jsonContent.startsWith("{") && existsSync(resolve(jsonContent))) {
				try {
					jsonContent = readFileSync(resolve(jsonContent), "utf-8").trim();
				} catch (readError) {
					console.error(
						chalk.red(
							`Error reading input file: ${readError instanceof Error ? readError.message : String(readError)}`,
						),
					);
					process.exitCode = 1;
					return true;
				}
			}

			let inputObj: unknown;
			try {
				inputObj = JSON.parse(jsonContent);
			} catch (parseError) {
				console.error(
					chalk.red(
						`Error: Invalid JSON input: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (typeof inputObj !== "object" || inputObj === null || Array.isArray(inputObj)) {
				console.error(chalk.red("Error: Proposal input must be a valid JSON object"));
				process.exitCode = 1;
				return true;
			}

			try {
				const result = await replanProject(projectId, inputObj as ProposeRevisionInput, expectedRev, {
					commandId: parsed.commandId,
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(JSON.stringify(result, null, 2));
				} else {
					console.log(`Replan Proposal Recorded for Project '${projectId}':`);
					console.log(`Proposal ID: ${result.proposal.result.id}`);
					console.log(`Aggregate Revision: r${result.proposal.revision}`);
					console.log(`Rationale: ${result.proposal.result.rationale}`);
					console.log("\nDeterministic Impact Preview Summary:");
					for (const impact of result.impact.deterministicImpact) {
						console.log(`  - ${impact}`);
					}
					if (result.impact.evidenceInvalidations.length > 0) {
						console.log(
							`  ! Warning: ${result.impact.evidenceInvalidations.length} criteria require re-verification`,
						);
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "run": {
			if (parsed.help) {
				printRunHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project run."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project run <id> --milestone <id> --expected-revision <n> [--candidate-base <b>] [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const milestoneId = parsed.milestoneId?.trim();
			if (!milestoneId) {
				console.error(chalk.red("Error: Missing required --milestone <id> for project run."));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project run."));
				process.exitCode = 1;
				return true;
			}
			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.startMilestone({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					milestoneId,
					input: {
						...(parsed.candidateBase !== undefined ? { candidateBase: parsed.candidateBase.trim() } : {}),
					},
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								run: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Started run '${result.result.id}' for milestone '${milestoneId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`State: ${result.result.state}`);
					console.log(`Accepted revision: ${result.result.acceptedRevision}`);
					console.log(`Fencing token: ${result.result.fencingToken}`);
					console.log(`Dispatched attempts: ${result.result.attemptIds.length}`);
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "cancel": {
			if (parsed.help) {
				printRunHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project cancel."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project cancel <id> --run <runId> --expected-revision <n> [--reason <r>] [--command-id <id>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const runId = parsed.runId?.trim();
			if (!runId) {
				console.error(chalk.red("Error: Missing required --run <runId> for project cancel."));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project cancel."));
				process.exitCode = 1;
				return true;
			}
			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.cancelRun({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					runId,
					...(parsed.reason !== undefined ? { input: { reason: parsed.reason.trim() } } : {}),
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								run: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Cancelled run '${result.result.id}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`State: ${result.result.state}`);
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "run-status": {
			if (parsed.help) {
				printRunHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project run-status."));
				console.error(chalk.dim("Usage: engineering-runtime project run-status <id> --run <runId> [--json]"));
				process.exitCode = 1;
				return true;
			}

			const runId = parsed.runId?.trim();
			if (!runId) {
				console.error(chalk.red("Error: Missing required --run <runId> for project run-status."));
				process.exitCode = 1;
				return true;
			}

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const outcome = await service.getRunOutcome(projectId, runId, {
					...(parsed.candidateDigest !== undefined ? { candidateTreeDigest: parsed.candidateDigest } : {}),
				});

				if (parsed.json) {
					console.log(JSON.stringify(outcome, null, 2));
				} else {
					console.log(`Run '${outcome.runId}' for milestone '${outcome.milestoneId}'.`);
					console.log(`State: ${outcome.state}`);
					console.log(`Accepted revision: ${outcome.acceptedRevision} (project at ${outcome.currentRevision})`);
					console.log(`Cause: ${outcome.cause ?? "none (no blocking cause)"}`);
					console.log(`Detail: ${outcome.detail}`);
					if (outcome.permittedActions.length > 0) {
						console.log("Permitted recovery actions:");
						for (const action of outcome.permittedActions) {
							console.log(`  - ${action}`);
						}
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "show": {
			if (parsed.help) {
				printShowHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID."));
				console.error(chalk.dim("Usage: engineering-runtime project show <id> [--json]"));
				process.exitCode = 1;
				return true;
			}

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const project = await service.getProject(projectId);
				if (!project) {
					console.error(chalk.red(`Error: Project '${projectId}' not found.`));
					process.exitCode = 1;
					return true;
				}

				if (parsed.json) {
					console.log(JSON.stringify(project, null, 2));
				} else {
					console.log(`Project: ${project.id}`);
					console.log(`Objective: ${project.objective}`);
					console.log(`Lifecycle: ${project.lifecycle}`);
					console.log(`Aggregate Revision: ${project.aggregateRevision}`);
					console.log(`Accepted Plan Revision: ${project.acceptedPlanRevision}`);
					console.log(`Repository: ${project.repositoryIdentity}`);
					console.log(`Created: ${project.createdAt}`);
					console.log(`Updated: ${project.updatedAt}`);
					const milestoneCount = Object.keys(project.milestones).length;
					console.log(`Milestones: ${milestoneCount}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "list": {
			if (parsed.help) {
				printListHelp();
				return true;
			}

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const projects = await service.listProjects();
				if (parsed.json) {
					console.log(JSON.stringify(projects, null, 2));
				} else {
					if (projects.length === 0) {
						console.log("No projects found.");
					} else {
						for (const p of projects) {
							const idCol = p.id.padEnd(20);
							const lifeCol = p.lifecycle.padEnd(10);
							const revCol = `r${p.aggregateRevision}`.padEnd(6);
							console.log(`${idCol} ${lifeCol} ${revCol} ${p.objective ?? ""}`);
						}
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "link-task": {
			if (parsed.help) {
				printLinkTaskHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project link-task."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project link-task <id> --expected-revision <n> [--milestone <id>] [--task-id <id>] [--objective <obj>] [--cwd <path>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project link-task."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const taskInput =
					parsed.taskId === undefined
						? {
								objective: parsed.objective,
								workspaceCwd: parsed.cwd || process.cwd(),
							}
						: undefined;

				const result = await service.linkTask({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					milestoneId: parsed.milestoneId,
					taskId: parsed.taskId,
					taskInput,
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								result: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Task linked to project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Task ID: ${result.result.taskId}`);
					if (result.result.milestoneId) {
						console.log(`Milestone ID: ${result.result.milestoneId}`);
					}
					console.log(`Aggregate Revision: ${result.revision}`);
					console.log(`Disposition: ${result.result.disposition}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "decide": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project decide."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project decide <id> --action <accepted|rejected|superseded> --reason <text> --expected-revision <n> [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project decide."));
				process.exitCode = 1;
				return true;
			}
			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			if (!parsed.action || !["accepted", "rejected", "superseded"].includes(parsed.action)) {
				console.error(
					chalk.red("Error: Missing or invalid --action: must be 'accepted', 'rejected', or 'superseded'."),
				);
				process.exitCode = 1;
				return true;
			}

			if (!parsed.reason || !parsed.reason.trim()) {
				console.error(chalk.red("Error: Missing required --reason <text> for project decide."));
				process.exitCode = 1;
				return true;
			}

			const targetRev =
				parsed.targetRevisionRaw !== undefined ? parseInt(parsed.targetRevisionRaw, 10) : expectedRev;
			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.recordDecision({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					input: {
						action: parsed.action as "accepted" | "rejected" | "superseded",
						reason: parsed.reason.trim(),
						scopeDigest: parsed.scopeDigest?.trim(),
						targetRevision: targetRev,
						supersedesDecisionId: parsed.supersedesDecisionId?.trim(),
					},
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								result: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Recorded decision for project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Decision ID: ${result.result.id}`);
					console.log(`Action: ${result.result.action}`);
					console.log(`Reason: ${result.result.reason}`);
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "pause":
		case "resume":
		case "archive": {
			// With --run, pause/resume manage a durable serial run through the
			// service; without it they keep their legacy project-lifecycle
			// meaning. Archive is project-only; run cancellation uses cancel.
			if ((parsed.subcommand === "pause" || parsed.subcommand === "resume") && parsed.runId?.trim()) {
				const projectId = parsed.positionals[0]?.trim();
				if (!projectId) {
					console.error(chalk.red(`Error: Missing required project ID for project ${parsed.subcommand}.`));
					process.exitCode = 1;
					return true;
				}
				if (parsed.help) {
					printRunHelp();
					return true;
				}
				if (parsed.expectedRevisionRaw === undefined) {
					console.error(
						chalk.red(`Error: Missing required --expected-revision <n> for project ${parsed.subcommand}.`),
					);
					process.exitCode = 1;
					return true;
				}
				const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
				if (Number.isNaN(expectedRev) || expectedRev < 0) {
					console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
					process.exitCode = 1;
					return true;
				}
				const finalCommandId = parsed.commandId?.trim() || uuidv7();
				const actor = resolveLocalActor();
				const service = await openProjectService({ databasePath: parsed.databasePath });
				try {
					const result =
						parsed.subcommand === "pause"
							? await service.pauseRun({
									commandId: finalCommandId,
									expectedRevision: expectedRev,
									actor,
									projectId,
									runId: parsed.runId.trim(),
								})
							: await service.resumeRun({
									commandId: finalCommandId,
									expectedRevision: expectedRev,
									actor,
									projectId,
									runId: parsed.runId.trim(),
								});
					if (parsed.json) {
						console.log(
							JSON.stringify(
								{
									commandId: finalCommandId,
									projectId: result.projectId,
									revision: result.revision,
									eventIds: result.eventIds,
									run: result.result,
								},
								null,
								2,
							),
						);
					} else {
						console.log(`Run '${result.result.id}' is now '${result.result.state}'.`);
						console.log(`Command ID: ${finalCommandId}`);
						console.log(`Fencing token: ${result.result.fencingToken}`);
						console.log(`Aggregate Revision: ${result.revision}`);
					}
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(chalk.red(`Error: ${message}`));
					process.exitCode = 1;
				} finally {
					service.close();
				}
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red(`Error: Missing required project ID for project ${parsed.subcommand}.`));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(
					chalk.red(`Error: Missing required --expected-revision <n> for project ${parsed.subcommand}.`),
				);
				process.exitCode = 1;
				return true;
			}
			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const targetLifecycle =
				parsed.subcommand === "pause" ? "paused" : parsed.subcommand === "resume" ? "active" : "archived";
			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			const actor = resolveLocalActor();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const result = await service.setLifecycle({
					commandId: finalCommandId,
					expectedRevision: expectedRev,
					actor,
					projectId,
					lifecycle: targetLifecycle,
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								project: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Project '${result.projectId}' lifecycle set to '${result.result.lifecycle}'.`);
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "overview": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project overview."));
				process.exitCode = 1;
				return true;
			}

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const overview = await service.getProjectOverview(projectId);
				if (!overview) {
					console.error(chalk.red(`Error: Project '${projectId}' not found.`));
					process.exitCode = 1;
					return true;
				}

				if (parsed.json) {
					console.log(JSON.stringify(overview, null, 2));
				} else {
					console.log(`Overview for project '${overview.projectId}':`);
					console.log(`Objective: ${overview.objective}`);
					console.log(`Lifecycle: ${overview.lifecycle}`);
					console.log(`Aggregate Revision: ${overview.aggregateRevision}`);
					console.log(`Accepted Plan Revision: ${overview.acceptedPlanRevision}`);
					console.log(`Active Milestones: ${overview.activeMilestones.length}`);
					for (const m of overview.activeMilestones) {
						console.log(`  - [${m.lifecycle}] ${m.title} (${m.id})`);
					}
					console.log(`Latest Decisions: ${overview.latestDecisions.length}`);
					for (const d of overview.latestDecisions) {
						console.log(`  - [${d.action}] ${d.reason} (${d.actor})`);
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "verify": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project verify."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project verify <id> --milestone <id> [--cwd <path>] [--candidate-digest <sha>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const milestoneId = parsed.milestoneId?.trim();
			if (!milestoneId) {
				console.error(chalk.red("Error: Missing required --milestone <id> for project verify."));
				process.exitCode = 1;
				return true;
			}

			const agentDir = getAgentDir();
			const artifactDir = join(agentDir, "artifacts");
			const artifactStore = new ArtifactStore(artifactDir);
			const executor = new SupervisedVerificationExecutor(artifactStore);
			const candidateDir = parsed.cwd || process.cwd();

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const assessment = await service.verifyMilestone({
					projectId,
					milestoneId,
					executor,
					artifactStore,
					candidateWorkspaceDir: candidateDir,
					candidateTreeDigest: parsed.candidateDigest,
				});

				if (parsed.json) {
					console.log(JSON.stringify(assessment, null, 2));
				} else {
					console.log(`Milestone '${assessment.milestoneId}' Verification Assessment:`);
					console.log(`Project: ${assessment.projectId}`);
					console.log(`Overall Status: ${assessment.overallStatus}`);
					console.log(`Accepted Plan Revision: ${assessment.acceptedPlanRevision}`);
					console.log(`Candidate Digest: ${assessment.candidateTreeDigest}`);
					console.log("Criteria:");
					for (const [cId, crit] of Object.entries(assessment.criteria)) {
						console.log(`  - [${crit.status.toUpperCase()}] ${cId} (v${crit.version}): ${crit.reason}`);
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "review": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project review."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project review <id> --milestone <id> --criterion <id> --reviewer <name> [--decision approved|rejected] [--notes <text>] [--cwd <path>] [--candidate-digest <sha>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const milestoneId = parsed.milestoneId?.trim();
			if (!milestoneId) {
				console.error(chalk.red("Error: Missing required --milestone <id> for project review."));
				process.exitCode = 1;
				return true;
			}

			const criterionId = parsed.criterionId?.trim();
			if (!criterionId) {
				console.error(chalk.red("Error: Missing required --criterion <id> for project review."));
				process.exitCode = 1;
				return true;
			}

			const reviewer = parsed.reviewer?.trim();
			if (!reviewer) {
				console.error(chalk.red("Error: Missing required --reviewer <name> for project review."));
				process.exitCode = 1;
				return true;
			}

			const decision = (parsed.decision?.trim().toLowerCase() || "approved") as "approved" | "rejected";
			if (!["approved", "rejected"].includes(decision)) {
				console.error(chalk.red("Error: --decision must be 'approved' or 'rejected'."));
				process.exitCode = 1;
				return true;
			}

			const candidateDir = parsed.cwd || process.cwd();
			const candidateDigest = parsed.candidateDigest || computeWorkspaceTreeDigest(candidateDir);

			const service = await openProjectService({ databasePath: parsed.databasePath });
			try {
				const run = await service.recordHumanReview({
					commandId: parsed.commandId,
					projectId,
					milestoneId,
					criterionId,
					reviewer,
					decision,
					notes: parsed.notes,
					candidateTreeDigest: candidateDigest,
				});

				if (parsed.json) {
					console.log(JSON.stringify(run, null, 2));
				} else {
					console.log(`Recorded human review for criterion '${criterionId}' in milestone '${milestoneId}':`);
					console.log(`Project: ${projectId}`);
					console.log(`Reviewer: ${reviewer}`);
					console.log(`Decision: ${decision.toUpperCase()}`);
					console.log(`Run ID: ${run.runId}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			} finally {
				service.close();
			}
			return true;
		}

		case "deliver": {
			if (parsed.help) {
				printDeliverHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project deliver."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project deliver <id> --milestone <id> --destination local [--cwd <path>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const milestoneId = parsed.milestoneId?.trim();
			if (!milestoneId) {
				console.error(chalk.red("Error: Missing required --milestone <id> for project deliver."));
				process.exitCode = 1;
				return true;
			}

			const destination = parsed.destination?.trim().toLowerCase();
			if (!destination) {
				console.error(chalk.red("Error: Missing required --destination <d> for project deliver."));
				process.exitCode = 1;
				return true;
			}
			if (destination !== "local") {
				console.error(
					chalk.red(
						`Error: Unsupported destination '${parsed.destination?.trim()}': only '--destination local' is supported in this release. Remote delivery arrives in a later slice.`,
					),
				);
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			try {
				const result = await deliverProjectLocal(projectId, milestoneId, {
					commandId: finalCommandId,
					databasePath: parsed.databasePath,
					candidateWorkspaceDir: parsed.cwd || process.cwd(),
					...(parsed.candidateDigest !== undefined ? { candidateTreeDigest: parsed.candidateDigest.trim() } : {}),
					...(parsed.exportDir !== undefined ? { exportRoot: parsed.exportDir.trim() } : {}),
					...(parsed.limitations !== undefined ? { limitations: parsed.limitations } : {}),
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								receipt: result.receipt,
								bundlePath: result.bundlePath,
								manifest: result.manifest,
								package: result.package,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Delivered milestone '${milestoneId}' for project '${projectId}' (local export).`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Receipt: ${result.receipt}`);
					console.log(`Bundle: ${result.bundlePath}`);
					console.log(`Bundle hash: ${result.package.bundleHash}`);
					console.log(`Status: ${result.package.status}`);
					console.log(`Accepted revision: ${result.package.acceptedRevision}`);
					console.log(`Candidate digest: ${result.package.candidateDigest}`);
					console.log("Criteria:");
					for (const crit of result.manifest.criteria) {
						console.log(`  - [${crit.status.toUpperCase()}] ${crit.criterionId} (v${crit.version})`);
					}
					console.log("Acceptance is recorded separately against the receipt once the bundle is reviewed.");
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "deliver-remote": {
			if (parsed.help) {
				printDeliverRemoteHelp();
				return true;
			}

			const receipt = parsed.positionals[0]?.trim();
			if (!receipt) {
				console.error(chalk.red("Error: Missing required delivery receipt for project deliver-remote."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project deliver-remote <receipt> --repo <owner/name> --base <b> --head <h> --credential <id> [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}
			for (const [flag, value] of [
				["--repo", parsed.repo],
				["--base", parsed.baseBranch],
				["--head", parsed.headBranch],
				["--credential", parsed.credentialId],
			] as const) {
				if (!value?.trim()) {
					console.error(chalk.red(`Error: Missing required ${flag} <value> for project deliver-remote.`));
					process.exitCode = 1;
					return true;
				}
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			try {
				const entry = await requestGitHubPrDelivery(
					receipt,
					{
						repository: parsed.repo!.trim(),
						baseBranch: parsed.baseBranch!.trim(),
						headBranch: parsed.headBranch!.trim(),
					},
					{
						commandId: finalCommandId,
						databasePath: parsed.databasePath,
						credentialId: parsed.credentialId!.trim(),
						...(parsed.cwd !== undefined ? { candidateWorkspaceDir: parsed.cwd } : {}),
						...(parsed.candidateDigest !== undefined
							? { candidateTreeDigest: parsed.candidateDigest.trim() }
							: {}),
						...(parsed.title !== undefined ? { title: parsed.title } : {}),
					},
				);
				const sent = await sendGitHubPrDelivery(entry.outboxId, {
					commandId: uuidv7(),
					databasePath: parsed.databasePath,
					credentialId: parsed.credentialId!.trim(),
					credentials: AuthStorage.create(),
				});
				printOutboxEntry(sent, parsed.json, finalCommandId);
				if (sent.status !== "requested" && sent.status !== "confirmed") {
					process.exitCode = 1;
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "deliver-reconcile": {
			if (parsed.help) {
				printDeliverReconcileHelp();
				return true;
			}

			const outboxId = parsed.positionals[0]?.trim();
			if (!outboxId) {
				console.error(chalk.red("Error: Missing required outbox ID for project deliver-reconcile."));
				console.error(chalk.dim("Usage: engineering-runtime project deliver-reconcile <outbox-id> [--json]"));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			try {
				const entry = await reconcileGitHubPrDelivery(outboxId, {
					commandId: finalCommandId,
					databasePath: parsed.databasePath,
					...(parsed.credentialId?.trim()
						? { credentialId: parsed.credentialId.trim(), credentials: AuthStorage.create() }
						: {}),
				});
				printOutboxEntry(entry, parsed.json, finalCommandId);
				if (entry.status !== "requested" && entry.status !== "confirmed" && entry.status !== "queued") {
					process.exitCode = 1;
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "feedback-import": {
			if (parsed.help) {
				printFeedbackImportHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project feedback-import."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project feedback-import <id> --milestone <id> --file <path> [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const milestoneId = parsed.milestoneId?.trim();
			if (!milestoneId) {
				console.error(chalk.red("Error: Missing required --milestone <id> for project feedback-import."));
				process.exitCode = 1;
				return true;
			}

			if (!parsed.file) {
				console.error(chalk.red("Error: Missing required --file <path> for project feedback-import."));
				process.exitCode = 1;
				return true;
			}
			const resolvedPath = resolve(parsed.file);
			if (!existsSync(resolvedPath)) {
				console.error(chalk.red(`Error: Feedback file '${parsed.file}' not found.`));
				process.exitCode = 1;
				return true;
			}
			let payload: unknown;
			try {
				payload = JSON.parse(readFileSync(resolvedPath, "utf-8"));
			} catch (err) {
				console.error(
					chalk.red(
						`Error reading feedback file '${parsed.file}': ${err instanceof Error ? err.message : String(err)}`,
					),
				);
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			try {
				const result = await importFeedback(projectId, payload, {
					milestoneId,
					commandId: finalCommandId,
					databasePath: parsed.databasePath,
				});
				if (parsed.json) {
					console.log(JSON.stringify({ commandId: finalCommandId, ...result }, null, 2));
				} else {
					console.log(
						result.duplicate
							? `Feedback '${result.stableId}' already imported for project '${result.projectId}' (duplicate, no new effect).`
							: `Imported feedback '${result.stableId}' for project '${result.projectId}'.`,
					);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Receipt: ${result.receipt}`);
					console.log(`Milestone: ${result.milestoneId ?? "(unlinked)"}`);
					console.log(`Repository: ${result.repository}`);
					if (result.revision) {
						console.log(`Revision: ${result.revision}`);
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "source-add": {
			if (parsed.help) {
				printSourceAddHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project source-add."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project source-add <id> --uri <uri> [--file <path>] [--content <text>] [--provenance <p>] [--scope <s>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			if (!parsed.uri || !parsed.uri.trim()) {
				console.error(chalk.red("Error: Missing required --uri <uri> for project source-add."));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project source-add."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			let content = parsed.content;
			if (parsed.file) {
				const resolvedPath = resolve(parsed.file);
				if (!existsSync(resolvedPath)) {
					console.error(chalk.red(`Error: Source file '${parsed.file}' not found.`));
					process.exitCode = 1;
					return true;
				}
				try {
					content = readFileSync(resolvedPath, "utf-8");
				} catch (err) {
					console.error(
						chalk.red(
							`Error reading source file '${parsed.file}': ${err instanceof Error ? err.message : String(err)}`,
						),
					);
					process.exitCode = 1;
					return true;
				}
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();

			try {
				const result = await recordSourceReference(
					projectId,
					{
						uri: parsed.uri.trim(),
						content,
						provenance: parsed.provenance?.trim() || "user-supplied",
						accessScope: parsed.scope?.trim() || "project-local",
					},
					expectedRev,
					{
						commandId: finalCommandId,
						databasePath: parsed.databasePath,
					},
				);

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								source: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Recorded source reference for project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(`Source ID: ${result.result.id}`);
					console.log(`URI: ${result.result.uri}`);
					console.log(`Provenance: ${result.result.provenance}`);
					console.log(`Access Scope: ${result.result.accessScope}`);
					if (result.result.digest) {
						console.log(`Digest: ${result.result.digest}`);
					}
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "source-revoke": {
			if (parsed.help) {
				printSourceRevokeHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project source-revoke."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project source-revoke <id> --source-id <id> [--reason <r>] --expected-revision <n> [--command-id <id>] [--database-path <p>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			const sourceId = parsed.sourceId?.trim();
			if (!sourceId) {
				console.error(chalk.red("Error: Missing required --source-id <id> for project source-revoke."));
				process.exitCode = 1;
				return true;
			}

			if (parsed.expectedRevisionRaw === undefined) {
				console.error(chalk.red("Error: Missing required --expected-revision <n> for project source-revoke."));
				process.exitCode = 1;
				return true;
			}

			const expectedRev = parseInt(parsed.expectedRevisionRaw, 10);
			if (Number.isNaN(expectedRev) || expectedRev < 0) {
				console.error(chalk.red("Error: Invalid --expected-revision: must be a non-negative integer."));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();

			try {
				const result = await revokeSourceReference(projectId, sourceId, expectedRev, {
					reason: parsed.reason?.trim(),
					commandId: finalCommandId,
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(
						JSON.stringify(
							{
								commandId: finalCommandId,
								projectId: result.projectId,
								revision: result.revision,
								eventIds: result.eventIds,
								source: result.result,
							},
							null,
							2,
						),
					);
				} else {
					console.log(`Revoked source reference '${sourceId}' for project '${result.projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					if (result.result.revocationReason) {
						console.log(`Reason: ${result.result.revocationReason}`);
					}
					console.log(`Aggregate Revision: ${result.revision}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "source-list": {
			if (parsed.help) {
				printSourceListHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project source-list."));
				console.error(
					chalk.dim(
						"Usage: engineering-runtime project source-list <id> [--include-revoked] [--database-path <p>] [--json]",
					),
				);
				process.exitCode = 1;
				return true;
			}

			try {
				const sources = await listSources(projectId, {
					includeRevoked: parsed.includeRevoked,
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(JSON.stringify(sources, null, 2));
				} else {
					if (sources.length === 0) {
						console.log(`No active sources found for project '${projectId}'.`);
					} else {
						for (const s of sources) {
							const status = s.revoked ? "[REVOKED]" : "[ACTIVE]";
							console.log(`${s.id.padEnd(20)} ${status.padEnd(10)} ${s.accessScope.padEnd(15)} ${s.uri}`);
						}
					}
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "export-brief": {
			if (parsed.help) {
				console.log(`Usage:
  engineering-runtime project export-brief <id> [--database-path <p>] [--json]

Export a concise accepted brief and decision history for task execution.
Derived from durable project state only; never relies on a PM transcript.
`);
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project export-brief."));
				console.error(
					chalk.dim("Usage: engineering-runtime project export-brief <id> [--database-path <p>] [--json]"),
				);
				process.exitCode = 1;
				return true;
			}

			try {
				const brief = await exportAcceptedBrief(projectId, {
					databasePath: parsed.databasePath,
				});

				if (parsed.json) {
					console.log(JSON.stringify(brief, null, 2));
				} else {
					console.log(`Accepted brief for project '${brief.projectId}' (plan rev ${brief.acceptedPlanRevision}).`);
					console.log(`Objective: ${brief.objective}`);
					if (brief.desiredOutcome) console.log(`Outcome: ${brief.desiredOutcome}`);
					console.log(`Constraints: ${brief.constraints.join("; ") || "(none)"}`);
					console.log(`Criteria: ${brief.criteria.length}, Decisions: ${brief.decisions.length}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "serve": {
			if (parsed.help) {
				printServeHelp();
				return true;
			}

			let port = 0;
			if (parsed.portRaw !== undefined) {
				port = parseInt(parsed.portRaw, 10);
				if (Number.isNaN(port) || port < 0 || port > 65535) {
					console.error(chalk.red("Error: Invalid --port: must be an integer between 0 and 65535."));
					process.exitCode = 1;
					return true;
				}
			}

			const databasePath = resolveProjectDatabasePath({ databasePath: parsed.databasePath });
			const actor = resolveLocalActor();
			const workbenchDir = resolveWorkbenchDir();

			let server: Awaited<ReturnType<typeof createProjectServer>>;
			try {
				server = await createProjectServer({
					databasePath,
					actor,
					...(port !== 0 ? { port } : {}),
					...(workbenchDir !== undefined ? { workbenchDir } : {}),
				});
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
				return true;
			}

			console.log(`Project workbench serving local database: ${databasePath}`);
			console.log(`Open: ${server.origin}`);
			console.log(`Previews (separate origin): ${server.previewOrigin}`);
			if (workbenchDir !== undefined) {
				console.log(`Workbench assets: ${workbenchDir}`);
			} else {
				console.log("Workbench assets: not found (serving launch page only)");
			}
			console.log(`One-time code (enter in the browser, never in a URL): ${server.handshakeCode}`);
			console.log("Listening on loopback only; no remote access in this release. Press Ctrl+C to stop.");
			const shutdown = (): void => {
				void server
					.close()
					.catch(() => {})
					.finally(() => process.exit(0));
			};
			process.once("SIGINT", shutdown);
			process.once("SIGTERM", shutdown);
			await new Promise<never>(() => {});
			return true;
		}

		case "observe":
		case "observe-correct":
		case "observe-list":
		case "observe-rebuild": {
			if (parsed.help) {
				printObserveHelp();
				return true;
			}

			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red(`Error: Missing required project ID for project ${parsed.subcommand}.`));
				process.exitCode = 1;
				return true;
			}

			if (parsed.subcommand === "observe-list") {
				try {
					const observations = await listObservations(projectId, { databasePath: parsed.databasePath });
					if (parsed.json) {
						console.log(JSON.stringify({ projectId, observations }, null, 2));
					} else if (observations.length === 0) {
						console.log(`No observations recorded for project '${projectId}' — impact is unknown.`);
					} else {
						for (const observation of observations) {
							const provenance =
								observation.provenance === "testimony"
									? "attributed testimony"
									: "manual entry (not independently measured)";
							console.log(
								`- ${observation.id} [${observation.status}] (${provenance}): ${observation.subject} — result: ${observation.result}`,
							);
							if (observation.supersededBy) {
								console.log(`  superseded by ${observation.supersededBy}`);
							}
						}
					}
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(chalk.red(`Error: ${message}`));
					process.exitCode = 1;
				}
				return true;
			}

			if (parsed.subcommand === "observe-rebuild") {
				try {
					const projection = await rebuildObservationProjections(projectId, {
						databasePath: parsed.databasePath,
					});
					if (parsed.json) {
						console.log(JSON.stringify({ projectId, projection }, null, 2));
					} else {
						console.log(
							`Rebuilt observation projections for project '${projectId}': ${projection.active.length} active, ${projection.eligible.length} eligible, ${projection.suggestions.length} suggestion(s).`,
						);
					}
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(chalk.red(`Error: ${message}`));
					process.exitCode = 1;
				}
				return true;
			}

			let raw = parsed.inputRaw;
			if (!raw && parsed.positionals.length > 1) {
				raw = parsed.positionals[1];
			}
			if (!raw) {
				console.error(chalk.red(`Error: Missing required --input <json> for project ${parsed.subcommand}.`));
				process.exitCode = 1;
				return true;
			}
			let jsonContent = raw.trim();
			if (!jsonContent.startsWith("{") && existsSync(resolve(jsonContent))) {
				try {
					jsonContent = readFileSync(resolve(jsonContent), "utf-8").trim();
				} catch (readError) {
					console.error(
						chalk.red(
							`Error: Failed to read input file: ${readError instanceof Error ? readError.message : String(readError)}`,
						),
					);
					process.exitCode = 1;
					return true;
				}
			}
			let inputObj: unknown;
			try {
				inputObj = JSON.parse(jsonContent);
			} catch (parseError) {
				console.error(
					chalk.red(
						`Error: Invalid JSON input: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
					),
				);
				process.exitCode = 1;
				return true;
			}
			if (typeof inputObj !== "object" || inputObj === null || Array.isArray(inputObj)) {
				console.error(chalk.red("Error: Observation input must be a valid JSON object"));
				process.exitCode = 1;
				return true;
			}

			const finalCommandId = parsed.commandId?.trim() || uuidv7();
			try {
				if (parsed.subcommand === "observe-correct") {
					const observationId = parsed.observationId?.trim();
					if (!observationId) {
						console.error(chalk.red("Error: Missing required --observation <id> for project observe-correct."));
						process.exitCode = 1;
						return true;
					}
					const result = await correctObservation(projectId, observationId, inputObj as ObservationInput, {
						commandId: finalCommandId,
						databasePath: parsed.databasePath,
					});
					if (parsed.json) {
						console.log(JSON.stringify({ commandId: finalCommandId, ...result }, null, 2));
					} else {
						console.log(`Corrected observation '${observationId}' for project '${projectId}'.`);
						console.log(`New observation ID: ${result.observationId}`);
						console.log(`Command ID: ${finalCommandId}`);
					}
					return true;
				}
				const result = await recordObservation(projectId, inputObj as ObservationInput, {
					commandId: finalCommandId,
					databasePath: parsed.databasePath,
				});
				if (parsed.json) {
					console.log(JSON.stringify({ commandId: finalCommandId, ...result }, null, 2));
				} else {
					console.log(`Recorded observation '${result.observationId}' for project '${projectId}'.`);
					console.log(`Command ID: ${finalCommandId}`);
					console.log(
						`Provenance: ${result.observation.provenance === "testimony" ? "attributed testimony" : "manual entry (not independently measured)"}`,
					);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "learn": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project learn."));
				process.exitCode = 1;
				return true;
			}
			const question = parsed.question?.trim();
			if (!question) {
				console.error(chalk.red("Error: Missing required --question <text> for project learn."));
				process.exitCode = 1;
				return true;
			}
			const evidenceWindow = parsed.window?.trim();
			if (!evidenceWindow) {
				console.error(chalk.red("Error: Missing required --window <range> for project learn."));
				process.exitCode = 1;
				return true;
			}
			const subject = parsed.subject?.trim() || "project";
			try {
				const assessment = await assessLearning(projectId, question, evidenceWindow, subject, {
					databasePath: parsed.databasePath,
					commandId: parsed.commandId,
					objective: parsed.objective,
					criterionId: parsed.criterionId,
					outcomeHypothesis: parsed.outcomeHypothesis,
				});
				if (parsed.json) {
					console.log(JSON.stringify(assessment, null, 2));
				} else {
					console.log(`Learning Assessment: ${assessment.id}`);
					console.log(`  Project: ${assessment.projectId}`);
					console.log(`  Question: ${assessment.question}`);
					console.log(`  Window: ${assessment.evidenceWindow}`);
					console.log(`  Status: ${assessment.status.toUpperCase()}`);
					console.log(`  Recommendation: ${assessment.recommendation.toUpperCase()}`);
					console.log(`  Usability observations: ${assessment.usabilityObservationIds.length}`);
					console.log(`  Functionality observations: ${assessment.functionalityObservationIds.length}`);
					console.log(`  Supporting: ${assessment.supportingObservationIds.join(", ") || "none"}`);
					console.log(`  Contradicted: ${assessment.contradictedObservationIds.join(", ") || "none"}`);
					if (assessment.limitations.length > 0) {
						console.log(`  Limitations: ${assessment.limitations.join("; ")}`);
					}
					console.log(`  Rationale: ${assessment.rationale}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		case "learn-propose": {
			const projectId = parsed.positionals[0]?.trim();
			if (!projectId) {
				console.error(chalk.red("Error: Missing required project ID for project learn-propose."));
				process.exitCode = 1;
				return true;
			}
			const question = parsed.question?.trim();
			if (!question) {
				console.error(chalk.red("Error: Missing required --question <text> for project learn-propose."));
				process.exitCode = 1;
				return true;
			}
			const evidenceWindow = parsed.window?.trim();
			if (!evidenceWindow) {
				console.error(chalk.red("Error: Missing required --window <range> for project learn-propose."));
				process.exitCode = 1;
				return true;
			}
			const subject = parsed.subject?.trim() || "project";
			try {
				const assessment = await assessLearning(projectId, question, evidenceWindow, subject, {
					databasePath: parsed.databasePath,
					commandId: parsed.commandId,
					objective: parsed.objective,
					criterionId: parsed.criterionId,
					outcomeHypothesis: parsed.outcomeHypothesis,
				});
				const action =
					(parsed.action as "stop" | "revise" | "proceed" | "investigate") || assessment.recommendation;
				const propResult = await proposeFromLearning(projectId, assessment, {
					databasePath: parsed.databasePath,
					action,
					targetMilestoneId: parsed.milestoneId,
					targetCriterionId: parsed.criterionId,
					rationale: parsed.reason,
				});
				if (parsed.json) {
					console.log(JSON.stringify({ assessment, proposal: propResult.result }, null, 2));
				} else {
					console.log(`Follow-up Proposal created from learning assessment:`);
					console.log(`  Proposal ID: ${propResult.result.id}`);
					console.log(`  Based on revision: ${propResult.result.basedOnRevision}`);
					console.log(`  Action: ${action.toUpperCase()}`);
					console.log(`  Rationale: ${propResult.result.rationale}`);
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: ${message}`));
				process.exitCode = 1;
			}
			return true;
		}

		default: {
			console.error(chalk.red(`Error: Unknown project subcommand '${parsed.subcommand}'.`));
			console.error(
				chalk.dim(
					"Usage: engineering-runtime project <create|propose|accept|plan|link-task|decide|pause|resume|archive|run|run-status|cancel|overview|show|list|verify|review|source-add|source-revoke|source-list|export-brief|observe|observe-correct|observe-list|observe-rebuild|learn|learn-propose|serve> ...",
				),
			);
			process.exitCode = 1;
			return true;
		}
	}
}
