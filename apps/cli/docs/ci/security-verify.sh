#!/usr/bin/env bash
# Provider-Neutral Security Verification CI Runner Script
# Compatible with GitLab CI, CircleCI, Jenkins, Buildkite, and generic Linux runners.
#
# Uses the repository's own built CLI (apps/cli/dist/cli.js under REPO_DIR).
# Build it first without executing candidate package scripts, e.g.:
#   npm ci --ignore-scripts --no-audit --no-fund && <pinned toolchain build>
# The script never fetches a CLI from a package registry.
set -euo pipefail

# 1. Parse Arguments / Environment
REPO_DIR="${1:-${REPO_PATH:-$(pwd)}}"
BASE_COMMIT="${2:-${BASE_REF:-${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}}}"
HEAD_COMMIT="${3:-${HEAD_REF:-${CI_COMMIT_SHA:-HEAD}}}"
POLICY_FILE="${4:-${POLICY_PATH:-.github/security-policy.json}}"
OUTPUT_DIRECTORY="${5:-${OUTPUT_DIR:-/tmp/security-bundle}}"

if [ -z "${BASE_COMMIT}" ]; then
  echo "Error: BASE_COMMIT must be supplied as argument 2 or via BASE_REF / CI_MERGE_REQUEST_DIFF_BASE_SHA" >&2
  exit 3
fi

if [ ! -f "${POLICY_FILE}" ]; then
  echo "Error: Policy file not found at '${POLICY_FILE}'" >&2
  exit 3
fi

CLI_BIN="${CLI_BIN:-${REPO_DIR}/apps/cli/dist/cli.js}"
if [ ! -x "${CLI_BIN}" ]; then
  echo "Error: built CLI not found at '${CLI_BIN}'. Build the repository CLI first; this script never downloads one." >&2
  exit 3
fi

# The verifier refuses policies inside the candidate tree, so stage an
# out-of-tree copy when the given policy resolves inside REPO_DIR.
STAGED_POLICY_DIR=""
POLICY_REALPATH="$(realpath -m "${POLICY_FILE}")"
REPO_REALPATH="$(realpath -m "${REPO_DIR}")"
if [ "${POLICY_REALPATH}" = "${REPO_REALPATH}" ] || [[ "${POLICY_REALPATH}" == "${REPO_REALPATH}/"* ]]; then
  STAGED_POLICY_DIR="$(mktemp -d /tmp/security-policy.XXXXXX)"
  trap 'rm -rf -- "${STAGED_POLICY_DIR}"' EXIT
  cp "${POLICY_FILE}" "${STAGED_POLICY_DIR}/policy.json"
  VERIFY_POLICY="${STAGED_POLICY_DIR}/policy.json"
  echo "Policy staged outside candidate tree at '${VERIFY_POLICY}'"
else
  VERIFY_POLICY="${POLICY_FILE}"
fi

echo "=========================================================="
echo "Engineering Runtime - Standalone Security Verification"
echo "Repository: ${REPO_DIR}"
echo "Base:       ${BASE_COMMIT}"
echo "Head:       ${HEAD_COMMIT}"
echo "Policy:     ${VERIFY_POLICY}"
echo "Output:     ${OUTPUT_DIRECTORY}"
echo "=========================================================="

# 2. Run Doctor Prerequisites Check
echo "Running environment doctor..."
node "${CLI_BIN}" security doctor --policy "${POLICY_FILE}" || DOCTOR_EXIT=$?
DOCTOR_EXIT=${DOCTOR_EXIT:-0}

if [ "${DOCTOR_EXIT}" -eq 1 ]; then
  echo "Doctor check failed: critical environment prerequisites missing or invalid." >&2
  exit 1
fi

# 3. Clean Output Staging
rm -rf "${OUTPUT_DIRECTORY}"
mkdir -p "${OUTPUT_DIRECTORY}"

# 4. Execute Verification
echo "Executing security verification..."
set +e
node "${CLI_BIN}" security verify \
  --repo "${REPO_DIR}" \
  --base "${BASE_COMMIT}" \
  --head "${HEAD_COMMIT}" \
  --policy "${VERIFY_POLICY}" \
  --output "${OUTPUT_DIRECTORY}"
VERIFY_EXIT=$?
set -e

# 5. Handle Verdict Exit Code
echo "Verification completed with exit code: ${VERIFY_EXIT}"
case "${VERIFY_EXIT}" in
  0)
    echo "VERDICT: PASS. Diff is clean and all required checks passed."
    exit 0
    ;;
  1)
    echo "VERDICT: FAIL. Blocking security findings detected in commit diff." >&2
    exit 1
    ;;
  2)
    echo "VERDICT: INCONCLUSIVE. Incomplete coverage, timeout, or missing scanner. Manual review required." >&2
    exit 2
    ;;
  *)
    echo "VERDICT: ERROR. Verification failed due to CLI, configuration, or environment error." >&2
    exit 3
    ;;
esac
