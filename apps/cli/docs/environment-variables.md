# Environment Variables

Engineering Runtime uses environment variables in three ways:

- Variables such as `ENGINEERING_RUNTIME_OFFLINE` configure the Engineering Runtime process.
- Engineering Runtime sets process markers so child processes can identify Engineering Runtime as the launching agent.
- Commands run by the LLM-callable shell tools receive `ENGINEERING_RUNTIME_*` variables describing the current session.

Provider API-key variables are documented separately in [Providers](providers.md#environment-variables-or-auth-file).

## Process Marker

The CLI and RPC entry points set two process markers:

- `AI_AGENT=engineering-runtime` is a generic marker that lets tooling identify Engineering Runtime as the agent that launched the process.
- `ENGINEERING_RUNTIME_CODING_AGENT=true` is Engineering Runtime-specific and lets child processes detect that they run inside Engineering Runtime.

Child processes inherit both markers. They are not session-specific and are not set automatically when Engineering Runtime is embedded through the SDK.

## Shell Tool Session Environment

Commands run by the `bash` and `powershell` tools receive the current Engineering Runtime session state:

| Variable | Description |
|----------|-------------|
| `ENGINEERING_RUNTIME_SESSION_ID` | Current session ID |
| `ENGINEERING_RUNTIME_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `ENGINEERING_RUNTIME_PROVIDER` | Currently selected model provider |
| `ENGINEERING_RUNTIME_MODEL` | Currently selected model ID |
| `ENGINEERING_RUNTIME_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next shell command without restarting Engineering Runtime. `ENGINEERING_RUNTIME_PROVIDER` and `ENGINEERING_RUNTIME_MODEL` identify the selected Engineering Runtime model, not a different upstream model that a router may choose internally.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$ENGINEERING_RUNTIME_PROVIDER" "$ENGINEERING_RUNTIME_MODEL"
printf 'reasoning=%s session=%s\n' "$ENGINEERING_RUNTIME_REASONING_LEVEL" "$ENGINEERING_RUNTIME_SESSION_ID"
```

The session file can be inspected directly when the session is persistent:

```bash
if [ -n "$ENGINEERING_RUNTIME_SESSION_FILE" ]; then
  tail -n 1 "$ENGINEERING_RUNTIME_SESSION_FILE"
fi
```

These variables are injected into the LLM-callable `bash` and `powershell` tools. They are not injected into user-entered `!` or `!!` commands.

### Custom Shell Tools

Tools created with `createBashTool()` or `createPowerShellTool()` expose the session environment by default when registered with Engineering Runtime. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const powershellTool = createPowerShellTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, Engineering Runtime removes inherited values for these variables so nested Engineering Runtime processes do not expose stale parent-session metadata.

## Engineering Runtime Process Configuration

These variables are read by Engineering Runtime itself:

| Variable | Description |
|----------|-------------|
| `ENGINEERING_RUNTIME_CODING_AGENT_DIR` | Override the config directory; default is `~/.engineering-runtime/agent` |
| `ENGINEERING_RUNTIME_CODING_AGENT_SESSION_DIR` | Override session storage; overridden by `--session-dir` |
| `ENGINEERING_RUNTIME_PACKAGE_DIR` | Override the package directory, useful for Nix/Guix store paths |
| `ENGINEERING_RUNTIME_OFFLINE` | Disable startup network operations, including update checks, package updates, and install/update telemetry |
| `ENGINEERING_RUNTIME_SKIP_VERSION_CHECK` | Disable the `engineering-runtime.dev` latest-version request |
| `ENGINEERING_RUNTIME_TELEMETRY` | Override install/update telemetry and provider attribution headers: `1`/`true`/`yes` or `0`/`false`/`no` |
| `ENGINEERING_RUNTIME_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `ENGINEERING_RUNTIME_SHARE_VIEWER_URL` | Override the base URL used by `/share` |
| `ENGINEERING_RUNTIME_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `ENGINEERING_RUNTIME_HYPERLINKS` | Override OSC 8 hyperlink detection with `1`, `0`, or `auto` |
| `ENGINEERING_RUNTIME_IMAGE_PROTOCOL` | Override inline image detection with `kitty`, `iterm2`, `none`, or `auto` |
| `ENGINEERING_RUNTIME_TRUE_COLOR` | Override truecolor detection with `1`, `0`, or `auto` |
| `ENGINEERING_RUNTIME_TUI_ESC_TIMEOUT` | How long to wait after a lone ESC before treating it as Escape, in milliseconds; defaults to `100` over SSH and `10` otherwise. Increase if Alt-key input is misread as Escape |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and cloud-provider configuration are listed in [Providers](providers.md#environment-variables-or-auth-file).

`ENGINEERING_RUNTIME_SERVER_DIR` and `ENGINEERING_RUNTIME_SERVER_ID` apply only to the source-only [experimental remote harness](development.md#experimental-remote-harness), not distributed builds.
