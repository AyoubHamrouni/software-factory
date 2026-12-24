# GitHub Actions CI Integration Guide

This guide describes how to configure the standalone security verification check in GitHub Actions with a trusted control plane.

---

## Security Principles for CI Verification

1. **Untrusted Code is Data Only**:
   The workflow checks out the Pull Request repository at explicit Git commit hashes, but **never executes candidate build scripts** (such as `npm install`, `make`, or `npm test` from the PR branch). Code under review is treated strictly as an inert data target for the scanners.

2. **Owner-Controlled Policy**:
   The security policy (`security-policy.json`) is maintained in the default branch or an owner-controlled configuration directory. PR authors cannot bypass checks by editing the policy in their PR branch if the workflow reads policy from a trusted path or branch.

3. **Minimal Permissions**:
   The workflow explicitly specifies `permissions: contents: read`. It runs without write tokens and without access to production deployment secrets, cloud provider credentials, or API keys.

4. **Immutable Commits & Superseded Head Handling**:
   Verification requires explicit commit references:
   - Base: `github.event.pull_request.base.sha`
   - Head: `github.event.pull_request.head.sha`
   
   If a developer pushes a new commit to an active PR, the `concurrency` block automatically cancels in-progress jobs for the previous commit:
   ```yaml
   concurrency:
     group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
     cancel-in-progress: true
   ```
   **Crucial invariant**: A passed verdict for an old head commit SHA cannot authorize or merge a new head commit SHA. Branch protection verifies status checks against the current head commit.

5. **Local Step Summary & Redacted Artifacts**:
   - The human-readable `report.md` summary is appended directly to `$GITHUB_STEP_SUMMARY`.
   - The full machine-readable report bundle (`report.json`, `manifest.json`, `report.md`) is uploaded via `actions/upload-artifact@v4` with a 14-day retention policy.
   - All secret tokens and sensitive credentials matched during scans are redacted before reports or logs are generated.

---

## Configuring Branch Protection

To require security verification before merge:

1. In GitHub, navigate to **Settings** > **Branches** > **Branch protection rules**.
2. Select your protected branch (e.g. `main`).
3. Enable **Require status checks to pass before merging**.
4. Search for and select: `Security Diff Verification`.
5. Enable **Require branches to be up to date before merging**.
6. Save changes.
