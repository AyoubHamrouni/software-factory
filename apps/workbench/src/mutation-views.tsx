/**
 * Workbench mutation views for Plan 10.5 (10.5 core, not 10.6) plus the
 * Plan 11.4 observe form.
 *
 * Accept revision, run, pause/resume/cancel, approve/deny, and observe go through the
 * authenticated command route via `commands.ts`. Interaction contract:
 * - every attempt builds an envelope with a fresh command ID; a retry of the
 *   same attempt re-sends the SAME envelope (command-ID reuse), so a
 *   double-click or reconnect replays the byte-identical acknowledgement;
 * - a changed payload can never reuse consent: the server refuses with 409
 *   and the refusal renders as an error, never a result;
 * - results render ONLY after the authoritative acknowledgement returns.
 *   Before that there is pending state and nothing else — no optimistic
 *   results, no invented revisions.
 */

import { useState } from "react";
import {
	acceptEnvelope,
	approveEnvelope,
	type CommandAck,
	type CommandEnvelope,
	CommandFailedError,
	cancelEnvelope,
	createCommandId,
	denyEnvelope,
	observeEnvelope,
	pauseEnvelope,
	resumeEnvelope,
	runEnvelope,
	sendProjectCommand,
	type WorkbenchSession,
} from "./commands.ts";

interface ActionState {
	pending: boolean;
	error: string | undefined;
	ack: CommandAck | undefined;
	lastEnvelope: CommandEnvelope | undefined;
}

/**
 * Read a text field without DOM lib types (the repo compiler lib is
 * ES2022-only, so HTMLInputElement is unavailable here).
 */
function fieldValue(target: EventTarget): string {
	return (target as unknown as { value: string }).value ?? "";
}

function initialActionState(): ActionState {
	return { pending: false, error: undefined, ack: undefined, lastEnvelope: undefined };
}

function AckSummary({ ack }: { ack: CommandAck }): React.JSX.Element {
	return (
		<output>
			Acknowledged revision {ack.revision} (command {ack.commandId}; {ack.eventIds.length} event(s)).
		</output>
	);
}

/**
 * Persistent polite live region for command progress (`output` carries the
 * implicit status role). Empty while idle so assistive technology announces
 * the pending text when it appears; failures use `role="alert"` at each
 * call site instead.
 */
function ProgressStatus({ state }: { state: ActionState }): React.JSX.Element {
	return <output>{state.pending ? "Sending command — waiting for the server acknowledgement." : null}</output>;
}

function useCommandAction(
	session: WorkbenchSession,
	projectId: string,
): {
	state: ActionState;
	send: (envelope: CommandEnvelope) => Promise<void>;
	retry: () => Promise<void>;
} {
	const [state, setState] = useState<ActionState>(initialActionState);
	async function send(envelope: CommandEnvelope): Promise<void> {
		setState((current) => ({ ...current, pending: true, error: undefined, lastEnvelope: envelope }));
		try {
			// The ONLY place a result becomes visible: the authoritative ack.
			const ack = await sendProjectCommand(session, projectId, envelope);
			setState((current) => ({ ...current, pending: false, ack }));
		} catch (error) {
			const message =
				error instanceof CommandFailedError
					? `Command refused (status ${error.status}): ${error.detail}`
					: error instanceof Error
						? error.message
						: "Command failed";
			setState((current) => ({ ...current, pending: false, error: message }));
		}
	}
	async function retry(): Promise<void> {
		const envelope = state.lastEnvelope;
		// Retry reuses the identical envelope (same command ID): the server
		// replays the stored acknowledgement instead of executing twice.
		if (envelope && !state.pending) {
			await send(envelope);
		}
	}
	return { state, send, retry };
}

function AcceptSection({ session, projectId }: { session: WorkbenchSession; projectId: string }): React.JSX.Element {
	const { state, send, retry } = useCommandAction(session, projectId);
	const [proposalId, setProposalId] = useState("");
	const [expectedRevision, setExpectedRevision] = useState("");
	return (
		<section aria-label="Accept revision">
			<h3>Accept revision</h3>
			<label>
				Proposal ID{" "}
				<input
					aria-label="Proposal ID"
					value={proposalId}
					onChange={(event) => setProposalId(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Expected revision{" "}
				<input
					aria-label="Expected revision"
					value={expectedRevision}
					onChange={(event) => setExpectedRevision(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<button
				type="button"
				disabled={state.pending}
				onClick={() => void send(acceptEnvelope(createCommandId(), Number(expectedRevision), proposalId.trim()))}
			>
				{state.pending ? "Accepting…" : "Accept revision"}
			</button>{" "}
			<button type="button" disabled={state.pending || !state.lastEnvelope} onClick={() => void retry()}>
				Retry same command
			</button>
			<ProgressStatus state={state} />
			{state.error ? <p role="alert">{state.error}</p> : null}
			{state.ack ? <AckSummary ack={state.ack} /> : null}
		</section>
	);
}

function RunSection({ session, projectId }: { session: WorkbenchSession; projectId: string }): React.JSX.Element {
	const { state, send, retry } = useCommandAction(session, projectId);
	const [milestoneId, setMilestoneId] = useState("");
	const [runId, setRunId] = useState("");
	const [expectedRevision, setExpectedRevision] = useState("");
	const revision = Number(expectedRevision);
	return (
		<section aria-label="Run lifecycle">
			<h3>Run, pause, resume, cancel</h3>
			<label>
				Milestone ID{" "}
				<input
					aria-label="Milestone ID"
					value={milestoneId}
					onChange={(event) => setMilestoneId(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Run ID{" "}
				<input aria-label="Run ID" value={runId} onChange={(event) => setRunId(fieldValue(event.currentTarget))} />
			</label>{" "}
			<label>
				Expected revision{" "}
				<input
					aria-label="Expected revision"
					value={expectedRevision}
					onChange={(event) => setExpectedRevision(fieldValue(event.currentTarget))}
				/>
			</label>
			<div>
				<button
					type="button"
					disabled={state.pending}
					onClick={() => void send(runEnvelope(createCommandId(), revision, milestoneId.trim()))}
				>
					Run
				</button>{" "}
				<button
					type="button"
					disabled={state.pending}
					onClick={() => void send(pauseEnvelope(createCommandId(), revision, runId.trim()))}
				>
					Pause
				</button>{" "}
				<button
					type="button"
					disabled={state.pending}
					onClick={() => void send(resumeEnvelope(createCommandId(), revision, runId.trim()))}
				>
					Resume
				</button>{" "}
				<button
					type="button"
					disabled={state.pending}
					onClick={() => void send(cancelEnvelope(createCommandId(), revision, runId.trim()))}
				>
					Cancel
				</button>{" "}
				<button type="button" disabled={state.pending || !state.lastEnvelope} onClick={() => void retry()}>
					Retry same command
				</button>
			</div>
			<ProgressStatus state={state} />
			{state.error ? <p role="alert">{state.error}</p> : null}
			{state.ack ? <AckSummary ack={state.ack} /> : null}
		</section>
	);
}

function ApprovalSection({ session, projectId }: { session: WorkbenchSession; projectId: string }): React.JSX.Element {
	const { state, send, retry } = useCommandAction(session, projectId);
	const [operationDigest, setOperationDigest] = useState("");
	const [operation, setOperation] = useState("");
	const [expectedRevision, setExpectedRevision] = useState("");
	const [planRevision, setPlanRevision] = useState("");
	const revision = Number(expectedRevision);
	const planRev = planRevision.trim() === "" ? undefined : Number(planRevision);
	const operations = operation.trim() ? [operation.trim()] : [];
	return (
		<section aria-label="Approve or deny">
			<h3>Approve or deny</h3>
			<label>
				Operation digest{" "}
				<input
					aria-label="Operation digest"
					value={operationDigest}
					onChange={(event) => setOperationDigest(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Operation{" "}
				<input
					aria-label="Operation"
					value={operation}
					onChange={(event) => setOperation(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Expected revision{" "}
				<input
					aria-label="Expected revision"
					value={expectedRevision}
					onChange={(event) => setExpectedRevision(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Plan revision (binding){" "}
				<input
					aria-label="Plan revision"
					value={planRevision}
					onChange={(event) => setPlanRevision(fieldValue(event.currentTarget))}
				/>
			</label>
			<div>
				<button
					type="button"
					disabled={state.pending}
					onClick={() =>
						void send(
							approveEnvelope(
								createCommandId(),
								revision,
								operationDigest.trim(),
								operations,
								undefined,
								planRev,
							),
						)
					}
				>
					Approve
				</button>{" "}
				<button
					type="button"
					disabled={state.pending}
					onClick={() =>
						void send(
							denyEnvelope(createCommandId(), revision, operationDigest.trim(), operations, undefined, planRev),
						)
					}
				>
					Deny
				</button>{" "}
				<button type="button" disabled={state.pending || !state.lastEnvelope} onClick={() => void retry()}>
					Retry same command
				</button>
			</div>
			<ProgressStatus state={state} />
			{state.error ? <p role="alert">{state.error}</p> : null}
			{state.ack ? <AckSummary ack={state.ack} /> : null}
		</section>
	);
}

export function MutationPanel({
	session,
	projectId,
}: {
	session: WorkbenchSession;
	projectId: string;
}): React.JSX.Element {
	return (
		<main>
			<h2>Mutations — {projectId}</h2>
			<p>
				Every action below sends a typed command through the authenticated command route and renders a result only
				after the server acknowledges it. A retry re-sends the same command ID; a changed payload is refused and
				shown as an error.
			</p>
			<AcceptSection session={session} projectId={projectId} />
			<RunSection session={session} projectId={projectId} />
			<ApprovalSection session={session} projectId={projectId} />
			<ObserveSection session={session} projectId={projectId} />
		</main>
	);
}

/**
 * Record a supplied-feedback/measurement observation (Plan 11.4) through
 * the authenticated command route: the same envelope, actor, idempotency,
 * and CAS governance as every other mutation, and the same service path
 * as `project observe`. Results render only from the authoritative ack.
 * Learnings entered below stay suggestions: observing never creates
 * proposals, decisions, or instruction changes.
 */
function ObserveSection({ session, projectId }: { session: WorkbenchSession; projectId: string }): React.JSX.Element {
	const { state, send, retry } = useCommandAction(session, projectId);
	const [source, setSource] = useState("");
	const [collector, setCollector] = useState("");
	const [collectedAt, setCollectedAt] = useState("");
	const [window, setWindow] = useState("");
	const [subject, setSubject] = useState("");
	const [method, setMethod] = useState("");
	const [limitations, setLimitations] = useState("");
	const [accessScope, setAccessScope] = useState("project-local");
	const [provenance, setProvenance] = useState("manual-entry");
	const [result, setResult] = useState("unknown");
	const [expectedRevision, setExpectedRevision] = useState("");
	const revision = Number(expectedRevision);
	function submit(): void {
		const observation: Record<string, unknown> = {
			source: source.trim(),
			collector: collector.trim(),
			collectedAt: collectedAt.trim(),
			window: window.trim(),
			subject: subject.trim(),
			method: method.trim(),
			limitations: limitations
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0),
			accessScope: accessScope.trim() || "project-local",
			provenance,
			result: result.trim() || "unknown",
		};
		void send(observeEnvelope(createCommandId(), revision, observation));
	}
	return (
		<section aria-label="Record observation">
			<h3>Record observation</h3>
			<p>
				Supplied feedback and measurements only. Imported feedback is attributed testimony; a manually entered
				result is not independently measured telemetry.
			</p>
			<label>
				Source{" "}
				<input
					aria-label="Observation source"
					value={source}
					onChange={(event) => setSource(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Collector{" "}
				<input
					aria-label="Observation collector"
					value={collector}
					onChange={(event) => setCollector(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Collected at{" "}
				<input
					aria-label="Observation collected at"
					value={collectedAt}
					onChange={(event) => setCollectedAt(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Window{" "}
				<input
					aria-label="Observation window"
					value={window}
					onChange={(event) => setWindow(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Subject{" "}
				<input
					aria-label="Observation subject"
					value={subject}
					onChange={(event) => setSubject(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Method{" "}
				<input
					aria-label="Observation method"
					value={method}
					onChange={(event) => setMethod(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Limitations (one per line){" "}
				<textarea
					aria-label="Observation limitations"
					value={limitations}
					onChange={(event) => setLimitations(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Access scope{" "}
				<input
					aria-label="Observation access scope"
					value={accessScope}
					onChange={(event) => setAccessScope(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Provenance{" "}
				<select
					aria-label="Observation provenance"
					value={provenance}
					onChange={(event) => setProvenance(fieldValue(event.currentTarget))}
				>
					<option value="manual-entry">manual entry (not independently measured)</option>
					<option value="testimony">attributed testimony (imported feedback)</option>
				</select>
			</label>{" "}
			<label>
				Result{" "}
				<input
					aria-label="Observation result"
					value={result}
					onChange={(event) => setResult(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<label>
				Expected revision{" "}
				<input
					aria-label="Expected revision"
					value={expectedRevision}
					onChange={(event) => setExpectedRevision(fieldValue(event.currentTarget))}
				/>
			</label>{" "}
			<button type="button" disabled={state.pending} onClick={submit}>
				{state.pending ? "Recording…" : "Record observation"}
			</button>{" "}
			<button type="button" disabled={state.pending || !state.lastEnvelope} onClick={() => void retry()}>
				Retry same command
			</button>
			<ProgressStatus state={state} />
			{state.error ? <p role="alert">{state.error}</p> : null}
			{state.ack ? <AckSummary ack={state.ack} /> : null}
		</section>
	);
}
