# Workbench (Plan 10, slices 10.1–10.6)

Project workbench UI: four views (Overview, Plan, Work, Evidence) over live
`ProjectService` projections, plus the original labeled fixture prototype and
a governed mutation surface. Slice history:

- 10.1 — labeled fixture prototype: four navigable fixture screens covering
  five fixture states, plus a scripted walkthrough.
- 10.2 — live read path: `src/live-adapter.ts` loads the four views from
  live `ProjectService` projections; `src/live-views.tsx` renders them with
  explicit unknown/empty states. Fixture views stay labeled and are never
  mixed into the live path.
- 10.3 — Overview + Plan detail: accepted brief, decision history, source
  references, full proposals with estimates and impact previews, budget
  ledger view (unknown costs stay unknown, never zero).
- 10.4 — Work + Evidence detail: durable runs with distinct-cause outcomes,
  verification binding with bounded log excerpts, human-review separation,
  and the Plan 11 observations empty state.
- 10.5 — governed mutations: accept, run, pause/resume/cancel, approve/deny
  through the authenticated command route (`src/commands.ts`,
  `src/mutation-views.tsx`). Results render only after the authoritative
  acknowledgement; retries reuse the command ID; changed payloads are
  refused (409) and shown as errors.
- 10.6 — usability and accessibility: hierarchical headings, skip link,
  `aria-current` nav, polite/assertive live regions for command progress and
  failures, text (never color-only) status cues, bounded long outputs
  (`src/accessibility.tsx`), keyboard-scrollable log regions. No user
  walkthrough has run — the usability study is still
  pending, separately from the implementation checks asserted in `test/accessibility.test.ts`.

## Boundary (binding)

Fixture views are plainly labeled **FIXTURE** and render invented fixture
data only — never presentable as real project state. Live views
(`live-views.tsx`) render ONLY the live state they are given: an
`undefined` projection renders an explicit unknown state, an empty
projection an explicit empty state, and nothing invents content or claims
success. The existing CLI/SDK remains a complete interface.

No Next.js hosting, no Tauri packaging, no second agent loop, no cloud state
store.

## Mutation and security posture (10.5, unchanged by 10.6)

- Mutations go through `POST {origin}/api/projects/:id/commands` with the
  same command envelope, validation, policy, and compare-and-swap as the
  CLI. The allowlist is exactly: accept, run, pause, resume, cancel,
  approve, deny.
- The client refuses non-loopback origins (`127.0.0.1` / `[::1]` only).
  Owner sessions open by redeeming a CLI-printed one-time code, which
  travels in the POST body only and burns on first use; cookies ride
  automatically same-origin, and a CSRF token is attached explicitly.
- No optimistic results: a result renders only after the authoritative
  acknowledgement. A retry re-sends the byte-identical envelope (same
  command ID) and replays the stored acknowledgement; a changed payload is
  refused and rendered as an error, never a result.
- 10.6 changes presentation only (attributes, heading levels, output
  bounds). It does not touch the command route, envelopes, or session
  handling.

## Dependencies (pinned, minimal)

Resolved 2026-09-23 against the reachable npm registry (`npm ping` PONG):

- `react` 19.3.0 + `react-dom` 19.3.0 — UI rendering; `react-dom/server`
  (`renderToString`) keeps component tests DOM-free under the node
  environment, so no jsdom/testing-library is needed.
- `@types/react` 19.3.0 + `@types/react-dom` 19.3.0 — exact-match types for
  React 19.
- `vitest` 4.1.9, `typescript` 5.9.3, `@types/node` 22.19.19, `shx` 0.4.0 —
  same pins as the rest of the repository.

## Live read adapter (10.2 — read-only)

Seam choice: the adapter consumes `ProjectService` directly from
`@engineering-runtime/runtime` — the same class the CLI SDK
(`apps/cli/src/core/project-sdk.ts`) wraps for its own read functions.
Reusing the SDK module would create an app-to-app edge (workbench -> CLI)
and drag the CLI's full dependency closure into the workbench build for
thin open-call-close wrappers. The declared arrow is workbench -> runtime;
`packages/runtime` has no knowledge of workbench or CLI
(`test/architecture-guard.test.ts` asserts the source-text boundary and
both manifest directions).

Properties, all asserted in `test/`:

- Live views show ONLY actual service data. Missing projects and empty
  stores render explicit unknown/empty states, never invented content.
- Restarting the UI changes no state: two adapter loads across a
  close/re-open cycle return identical views with identical
  revision/event counts, and loading itself performs no writes.
- No live provider calls. Offline only (temp SQLite databases in tests).

## Layout and responsiveness (10.6)

No CSS-in-JS or stylesheet ships in this workspace: views render unstyled
semantic HTML (landmarks, headings, lists, labeled controls) that follows
the viewport width by normal block flow. There are no fixed widths, no
media queries, and no tables — asserted in `test/accessibility.test.ts`
("uses no fixed-width styling").

Limits: the host page owns responsive chrome and overflow handling. Log
`<pre>` blocks preserve long lines verbatim, so a host must provide
overflow styling for narrow viewports; every excerpt is a
keyboard-focusable scroll region (a named `<section>` carrying the implicit
`region` role, `tabIndex={0}`, with an accessible name) so it stays operable once the host makes it scroll. Long
entity lists render at most 100 rows and log excerpts at most 20 lines,
each with a text overflow note, so the DOM cannot grow without bound.

## Scripts

- `npm run test -w @engineering-runtime/workbench` — fixture render tests.
- `npm run test:e2e -w @engineering-runtime/workbench` — offline end-to-end
  browser trail (real project API → accepted plan → scripted executor with
  real checks → rendered evidence, incl. a FAILED path; headless, no
  Playwright).
- `npm run build -w @engineering-runtime/workbench` — typecheck/emit via
  `tsgo -p tsconfig.build.json`.
- Root `build` / `build:offline` include this workspace; root `test
  --workspaces --if-present` picks it up automatically.

## Walkthrough evidence

`archive/evidence/plan-10-prototype-2026-09-23.md` records what was walked,
decisions found, evidence traced, and notes. Usability is explicitly not
inferred from screenshots alone.
