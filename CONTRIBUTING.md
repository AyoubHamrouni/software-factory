# Contributing

## Set up

```bash
npm install --ignore-scripts
git config core.hooksPath .husky   # turn on the commit and push checks
npm run build
npm run build:host   # sandbox runner: Linux, Rust and Bubblewrap
```

Do both `install` and `build` in every new checkout or worktree.

## Check your change

| Do | Command |
|---|---|
| All static checks (rewrites formatting) | `npm run check` |
| One test file | `cd packages/runtime && npx vitest --run test/<file>.test.ts` |
| One package | `npm test -w @engineering-runtime/<runtime, cli, evals, ...>` |
| Everything, in a clean home directory | `./test.sh` |

`packages/tui` uses Node's own test runner, not Vitest.

## Before you open a pull request

1. Run `npm run check` and the tests of each package you touched.
2. Start a bug fix with a test that fails without the fix.
3. Give any test that needs a real model a path that works offline.
4. Pin dependencies exactly. A lockfile commit needs `ENGINEERING_RUNTIME_ALLOW_LOCKFILE_CHANGE=1`.
5. Keep the notices for code derived from Pi, and update `THIRD_PARTY_NOTICES.md` when that code changes materially.

Report a security problem as [SECURITY.md](SECURITY.md) describes, not in a public issue.
