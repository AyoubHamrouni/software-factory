# Factory run

Give an AI agent one task and get back a branch and a verdict: **proven**, **refuted** or **inconclusive**. The verdict comes from checks you choose, run where the agent cannot change them. Nothing is pushed, and your repository is not touched.

> Early and Linux only. Read the diff before you use a change, whatever the verdict.

## What you need

- Linux with [Bubblewrap](https://github.com/containers/bubblewrap), and the sandbox runner: `npm run build:host`.
- A subscription login in [Pi](https://github.com/earendil-works/pi): run `pi`, then `/login`, and choose a default model. API keys are refused.

The model provider receives the repository content the agent reads.

## Run a task

```bash
engineering-runtime factory run --repo ~/code/shop --task ~/tasks/fix-total.json
```

Keep the task file outside the repository:

```json
{
  "schemaVersion": 1,
  "id": "fix-total",
  "goal": "The cart total ignores the discount. Apply it before tax.",
  "base": "main",
  "allowedPaths": ["src/cart/"],
  "checks": [
    {
      "id": "cart-tests",
      "command": "/usr/bin/node",
      "args": ["--test", "test/cart.test.js"],
      "before": "fail"
    }
  ],
  "heldOut": "fix-total-tests"
}
```

| Field | Meaning |
|---|---|
| `goal` | What the agent must achieve, in plain words |
| `base` | The commit or branch to start from |
| `allowedPaths` | Files the agent may change. An entry that ends in `/` is a directory |
| `checks` | Commands that decide. `before` says how each behaves on the base code; at least one must be `"fail"`, because a check that already passes proves nothing. Optional: `args`, `cwd`, `env`, `timeoutSeconds` (300) |
| `heldOut` | Optional directory beside the task file. Its files are laid over the code when the checks run, and the agent never sees them |
| `protectedPaths` | Optional extra files that need your review when changed |
| `readOnlyMounts` | Optional absolute paths of installed dependencies. The agent can read them |
| `agentTimeoutSeconds` | Optional. 900 by default |

## How it decides

1. The checks run on the base code and must behave as declared.
2. The agent works in a private copy. Its commands run in a sandbox with no network, none of your environment and none of your files.
3. The checks run on the exact commit you would receive, then once more on the base code to catch unreliable checks.

| Verdict | Exit | When |
|---|---|---|
| Proven | 0 | Every check passed on the change |
| Refuted | 1 | A check failed, nothing changed, or a file outside `allowedPaths` changed |
| Inconclusive | 2 | The agent changed existing tests or build configuration, a check was unreliable, or the run was cut short |
| Error | 3 | Nothing was run |

The report shows the `git fetch` command that brings the change into your repository.

## Limits

- The proof covers your checks and nothing else.
- Tests run in the same process as the code they test. Code written to deceive could fake a pass, so review every diff.
- Commands have no memory, disk or process-count limit.
- Runs are kept in `~/.engineering-runtime/agent/factory/`. Delete a run's folder when you no longer need it.
