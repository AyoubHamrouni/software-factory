# Security Policy

Engineering Runtime is currently a local developer tool. It executes models, tools, and
trusted extensions with the operating-system authority of the user who launched it.
`ExecutionGateway` provides explicit admission and audit for agent tool calls, but the
current local grant is not a filesystem, process, network, or credential sandbox.

Use a container, VM, restricted account, or other external isolation when working with
untrusted repositories or commands. Project instructions, source comments, skills, and
model output can influence tool selection. Install only trusted executable extensions.

## In scope

- a demonstrated bypass of an implemented capability decision;
- unintended credential disclosure across a documented trust boundary;
- task/artifact/session isolation failures without prior local write authority;
- remote code execution caused by parsing untrusted external data before user approval;
- dependency vulnerabilities reachable through distributed runtime code.

Expected local-agent behavior, model prompt injection, malicious trusted extensions,
and effects explicitly approved by the user are not by themselves boundary bypasses.

## Reporting

Use the private GitHub Security Advisory flow for
`AyoubHamrouni/software-factory`. Include the affected commit/version, configuration,
reproduction, impact, and known mitigations. Do not publish credentials or sensitive
proofs in a public issue.

## Known limits

- Interactive agent sessions have no sandbox: tools run with your authority.
- `project verify` runs checks as an ordinary supervised process, not in the sandbox.
- The sandbox runner is Linux only, shows the host's `/usr` and `/etc` read-only, and sets
  no memory, disk or process-count limit.
- Tests run in the same process as the code they test, so deliberately hostile code could
  fake a pass. Review every diff.
- `security verify` reports what its pinned scanners find. A pass means "nothing found by
  these checks", not "secure".
