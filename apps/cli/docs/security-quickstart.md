# Security Verification Quickstart & Adoption Guide

This guide walks through using the Engineering Runtime security verification command to independently inspect Git pull requests and diffs for secrets, known vulnerabilities, and unauthorized capability usage.

---

## 1. Prerequisites and Doctor Check

Before running verifications, verify that your local environment has the required scanners and permissions:

```bash
engineering-runtime security doctor
```

Output:
```text
Security Prerequisites Doctor

Platform: linux-x64 (Node: v22.22.2) [CERTIFIED]
Network Isolation: unrestricted (Supervision: process-group)

Scanners:
- Git:      Found (git version 2.55.0)
- Gitleaks: Found (8.24.0 @ /usr/local/bin/gitleaks)
- Semgrep:  Found (1.164.0 @ /usr/local/bin/semgrep)

Checks:
[PASS] [PLATFORM_CERTIFIED] Platform Linux x86_64 is certified for security verification.
[PASS] [SCRATCH_WRITABLE] Private temporary scratch directory is writable with restricted permissions.
[PASS] [ISOLATION_HONEST] Process groups provide process lifetime supervision. Network enforcement is unrestricted (no OS network sandbox).
[PASS] [SCANNER_GIT_FOUND] Git found: git version 2.55.0
[PASS] [SCANNER_GITLEAKS_FOUND] Gitleaks executable resolved.
[PASS] [SCANNER_SEMGREP_FOUND] Semgrep executable resolved.

Overall Doctor Status: READY
Next setup step: All security prerequisites are satisfied. Ready to run 'engineering-runtime security verify'.
```

You can also pass `--policy <file>` to check your policy rules, scanner version pins, and rule digests:
```bash
engineering-runtime security doctor --policy /path/to/security-policy.json
```

---

## 2. Initializing an Owner Policy

Security policy files must be maintained by repository owners **outside** candidate repository control (e.g. in a protected CI configuration directory or trusted central path):

```bash
engineering-runtime security policy init --profile diff-only --output /path/to/trusted-policies/security-policy.json
```

Supported profiles:
- `preview-secrets` (`minimal-diff`): Secret scanning with Gitleaks only.
- `diff-only` (`standard-diff`): Secret scanning (Gitleaks) + static vulnerability analysis (Semgrep).
- `observed-execution`: Complete static diff scanning plus runtime-sealed execution trace verification (`trace-capability`).

Generated policy structure:
```json
{
  "schemaVersion": 1,
  "profile": "diff-only",
  "requiredChecks": [
    "gitleaks",
    "semgrep"
  ],
  "blockingSeverities": [
    "critical",
    "high",
    "medium"
  ],
  "limits": {
    "maxChangedPaths": 10000,
    "maxFileSizeBytes": 10485760,
    "maxCapturedContentBytes": 104857600,
    "maxScannerTimeoutSeconds": 60,
    "maxTotalTimeoutSeconds": 120,
    "maxOutputBytes": 2097152
  },
  "rules": {
    "expectedScannerVersions": {
      "gitleaks": "8.24.0",
      "semgrep": "1.164.0"
    }
  },
  "exclusions": {
    "paths": [],
    "ruleIds": []
  }
}
```

---

## 3. Walkthrough A: Clean Pull Request Diff

When a commit contains clean code without secrets or vulnerabilities:

```bash
engineering-runtime security verify \
  --repo /path/to/repo \
  --base main \
  --head feature-branch \
  --policy /path/to/trusted-policies/security-policy.json \
  --output ./security-reports/bundle
```

Output:
```text
Security verification verdict: PASS
Report written to: ./security-reports/bundle/report.json
Markdown summary: ./security-reports/bundle/report.md
```
Exit code: `0`

---

## 4. Walkthrough B: Seeded Risk Detection

When a commit introduces a secret (e.g., hardcoded token) or vulnerability:

```bash
engineering-runtime security verify \
  --repo /path/to/repo \
  --base main \
  --head risky-branch \
  --policy /path/to/trusted-policies/security-policy.json \
  --output ./security-reports/bundle
```

Output:
```text
Security verification verdict: FAIL
Report written to: ./security-reports/bundle/report.json
Markdown summary: ./security-reports/bundle/report.md

Findings (1):
- [HIGH] src/credentials.ts:12 - Potential secret token detected by rule 'generic-api-key'

Reasons:
- Check 'gitleaks' produced 1 blocking finding(s) exceeding severity threshold.
```
Exit code: `1`

---

## 5. Inspecting Report Bundles with `security report`

Exported bundles are cryptographically verified against their recorded `manifest.json` sha256 checksums before viewing. Any tampering or file corruption is detected immediately:

```bash
engineering-runtime security report ./security-reports/bundle
```

View as JSON:
```bash
engineering-runtime security report ./security-reports/bundle --json
```

---

## 6. Programmatic SDK Equivalent

You can also run security verification programmatically from TypeScript or Node.js:

```typescript
import {
  verifySecurityDiff,
  runSecurityDoctor,
  initSecurityPolicy,
  readSecurityBundle,
} from "@engineering-runtime/cli";

// 1. Run doctor check
const doctor = await runSecurityDoctor({ policyPath: "/etc/security-policy.json" });
if (doctor.status === "invalid") {
  throw new Error(`Doctor check failed: ${doctor.nextStep}`);
}

// 2. Run verification
const result = await verifySecurityDiff({
  repoPath: "./my-repo",
  baseRef: "origin/main",
  headRef: "HEAD",
  policyPath: "/etc/security-policy.json",
  outputDir: "/tmp/reports/bundle",
});

console.log(`Verdict: ${result.report.verdict}`);
console.log(`Exit code: ${result.exitCode}`);

// 3. Inspect report bundle
const bundle = readSecurityBundle({ bundleDir: "/tmp/reports/bundle" });
console.log(`Report ID: ${bundle.report.reportId}`);
```

---

## 7. Operational Reference

### Exit Codes

| Exit Code | Name | Description |
|---|---|---|
| `0` | Passed / Ready | Complete required check coverage, zero blocking findings. Doctor ready. |
| `1` | Failed / Invalid | At least one trusted blocking finding detected. Doctor prerequisite failed. |
| `2` | Inconclusive | Incomplete check coverage, unsupported content, timeout, or missing scanner. Review required. |
| `3` | Error | Invalid CLI arguments, schema validation error, path escape, or storage failure. |

### Canonical Aliases

| Documented Alias | Canonical Check ID | Scanner / Module |
|---|---|---|
| `secrets` | `gitleaks` | Gitleaks scanner |
| `vulnerabilities` | `semgrep` | Semgrep rules |
| `trace` | `trace-capability` | Runtime capability verification |

### Resource Limits and Bounds

- `maxChangedPaths`: Maximum files in git diff (default: 10,000; ceiling: 50,000).
- `maxFileSizeBytes`: Maximum individual file size scanned (default: 10 MiB).
- `maxCapturedContentBytes`: Maximum total diff bytes captured into snapshot (default: 100 MiB).
- `maxScannerTimeoutSeconds`: Timeout per scanner execution (default: 60s).
- `maxTotalTimeoutSeconds`: Overall deadline for entire verification run (default: 120s).
- `maxOutputBytes`: Maximum raw output captured from child processes (default: 2 MiB).

### Isolation Reality & Network Disclosure

- **Supervision**: Scanner child processes are isolated in separate process groups. If a deadline expires or cancellation signal is triggered, the entire process group (`-pid`) is terminated with `SIGKILL`.
- **Network Isolation**: Process groups alone **do not** enforce OS network isolation. Network enforcement is honestly reported as `unrestricted`. To achieve hermetic network confinement, run the CLI inside a container or sandbox (Plan 20).
- **Redaction**: All secret tokens matching scanned patterns are strictly redacted from diagnostic logs, error messages, and markdown summaries prior to writing report files.
