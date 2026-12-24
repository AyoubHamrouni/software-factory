# Engineering Runtime

A software factory you control. You give it a task; an AI agent does the work in isolation; checks the agent cannot influence decide whether the change is proven. You review and merge.

> **Status: early.** The factory itself is being built and no command runs it yet. Nothing here is ready for production.

## What works today

- `engineering-runtime`: an interactive coding agent in the terminal.
- `engineering-runtime project`: goals, plans, checks and stored evidence for a project.
- `engineering-runtime security verify`: a check of a git diff for secrets and a limited set of flaws.

The interactive agent runs with your own authority and has no sandbox. Read [SECURITY.md](SECURITY.md) before you use it on code you do not trust.

## Try it from source

Needs Node 22.19 or later. The sandbox runner also needs Linux, Rust and Bubblewrap.

```bash
npm install --ignore-scripts
npm run build
npx tsx apps/cli/src/cli.ts project --help
```

## How it is organised

| Path | What it holds |
|---|---|
| `apps/cli` | The `engineering-runtime` command ([documentation](apps/cli/docs/index.md)) |
| `apps/workbench` | A local web view of a project |
| `packages/runtime` | Tasks, projects, permissions, checks, evidence and delivery |
| `packages/providers` | Model connections |
| `packages/tui`, `packages/observability`, `packages/evals` | Terminal interface, telemetry, evaluations |
| `crates/execution-host` | The sandbox runner, in Rust |

To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence and attribution

MIT. Large parts come from [Pi](https://github.com/earendil-works/pi), also MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
