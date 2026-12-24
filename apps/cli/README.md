# Engineering Runtime CLI

The CLI is the interactive application and embeddable SDK for Engineering Runtime. It keeps the mature terminal, provider, authentication, streaming, session-import, and extension behavior inherited from the Pi baseline while routing durable work through runtime-owned task, context, provider, execution, artifact, and verification boundaries.

## Run from source

From the repository root:

```bash
npm install --ignore-scripts
npm run build:offline
node apps/cli/dist/bundle/cli.js
```

The installed command is `engineering-runtime`.

```bash
engineering-runtime
engineering-runtime -p "explain this repository"
engineering-runtime --mode json -p "run the tests"
```

Configuration lives under `~/.engineering-runtime/agent` by default. Set `ENGINEERING_RUNTIME_HOME` to use another directory. Legacy Pi paths, package-manifest keys, and selected `PI_*` variables are accepted only by the isolated import-compatibility layer; new integrations should use the Engineering Runtime names.

## SDK

```ts
import { createAgentSessionRuntime } from "@engineering-runtime/cli";

const runtime = await createAgentSessionRuntime({ cwd: process.cwd() });
await runtime.session.prompt("Inspect the project and run the relevant checks.");
runtime.session.dispose();
```

The returned runtime includes the durable EngineeringTask projection. A task ID is independent of the UI process and can be passed back as `taskId` when reopening a runtime. Forking uses an explicit parent task ID.

## Current ownership boundary

- `@engineering-runtime/runtime` owns task identity, append-only events, snapshots, artifact references, context compilation contracts, execution policy, and verification settlement.
- `@engineering-runtime/providers` owns retained provider transport, model discovery, authentication, streaming, and token accounting.
- `@engineering-runtime/runtime` contains the temporary compatibility loop used by the CLI while the runtime incrementally replaces inherited orchestration.
- `@engineering-runtime/tui` provides terminal rendering only.

Provider messages and legacy JSONL sessions remain compatibility projections. They are not the canonical EngineeringTask state. See the root [README](../../README.md) and [SECURITY.md](../../SECURITY.md) for limitations.

## Development

```bash
npm run check
npm test
npm run build:offline
```

Tests requiring localhost fixture servers can fail in restricted sandboxes with `listen EPERM`; rerun them in an environment that permits loopback binding. Live provider tests require credentials and are not counted as verified when skipped.

## Compatibility and attribution

This package retains substantial MIT-licensed Pi-derived implementation. Historical behavior documentation and changelogs remain available in Git history and migration audits. Legal attribution is preserved in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the repository-level [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).
