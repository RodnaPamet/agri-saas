#!/usr/bin/env bash
# Run ONE leg of the restore drill inside Cloud Build and record its exit code
# in /workspace, then exit 0 so the next leg still runs.
#
# Why exit 0: a failed Cloud Build step stops every later step, and the two
# backups are independent — one red leg must not hide the other's answer (the
# workflow's `!cancelled()` rule, restated for a build). The verdict is NOT
# lost: `write-result.sh` reads both codes and fails the build when either is
# non-zero, and a leg that never wrote a code counts as failed.
#
# Usage: run-leg.sh dump | pitr
set -euo pipefail

leg="${1:?usage: run-leg.sh dump|pitr}"
out="/workspace/drill-${leg}.exit"
rm -f "$out"

case "$leg" in
    dump)
        script=./infra/scripts/restore-test-dump.sh
        ;;
    pitr)
        script=./infra/scripts/restore-test-pitr.sh
        # pgBackRest's `token` key type sends the key VERBATIM as the
        # Authorization header, so it carries its own scheme — the second live
        # drill, 2026-12-21. The token is the BUILD's service account's, from
        # the metadata server; it never leaves this step.
        access_token="$(gcloud auth print-access-token)"
        export PGBACKREST_REPO1_GCS_KEY_TYPE=token
        export PGBACKREST_REPO1_GCS_KEY="Bearer ${access_token}"
        unset access_token
        ;;
    *)
        echo "::error::unknown leg ${leg}"
        exit 2
        ;;
esac

if "$script"; then code=0; else code=$?; fi
echo "$code" > "$out"
echo "── leg ${leg} finished with exit ${code} ──"
