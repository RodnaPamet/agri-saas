#!/usr/bin/env bash
# Submit the restore drill as a regional Cloud Build and wait for it — the
# GitHub half of infra/restore-drill/cloudbuild.yaml. Runs on the GitHub
# runner, which never receives backup data and never streams the build log.
#
# The verdict is proved, not inferred. This exits 0 ONLY when:
#   1. the build ended in SUCCESS (QUEUED/PENDING/WORKING keep waiting; every
#      other status — FAILURE, TIMEOUT, CANCELLED, INTERNAL_ERROR, EXPIRED,
#      an unknown one, or an EMPTY one after the retries — fails), AND
#   2. the result object the build wrote exists, names THIS build's id, and
#      records both legs as passed.
# A build that "succeeded" without writing its result did not prove it ran.
#
# Writes step outputs: build_id, status, dump, pitr (passed|failed|unknown).
#
# Env: PROJECT_ID DRILL_REGION DRILL_SA STAGING_BUCKET BACKUP_BUCKET
#      BACKUP_PREFIX WAL_BUCKET; optional WORKER_POOL (a private pool's
#      name), GCLOUD (a stub, in tests),
#      POLL_INTERVAL_S, POLL_DEADLINE_S, DESCRIBE_RETRIES.
set -euo pipefail

: "${PROJECT_ID:?}" "${DRILL_REGION:?}" "${DRILL_SA:?}" "${STAGING_BUCKET:?}"
: "${BACKUP_BUCKET:?}" "${BACKUP_PREFIX:?}" "${WAL_BUCKET:?}"
GCLOUD="${GCLOUD:-gcloud}"
POLL_INTERVAL_S="${POLL_INTERVAL_S:-20}"
POLL_DEADLINE_S="${POLL_DEADLINE_S:-5700}"
DESCRIBE_RETRIES="${DESCRIBE_RETRIES:-5}"
OUT="${GITHUB_OUTPUT:-/dev/null}"

emit() { echo "$1=$2" >> "$OUT"; }
emit dump unknown
emit pitr unknown

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$(mktemp -d)"
RESULT="$(mktemp)"
cleanup() { rm -rf "$SRC" "$RESULT"; }
trap cleanup EXIT

# The build's source: the drill's own files and nothing else.
mkdir -p "$SRC/infra" "$SRC/deploy"
cp -R "$ROOT/infra/scripts" "$SRC/infra/scripts"
cp -R "$ROOT/infra/restore-drill" "$SRC/infra/restore-drill"
cp -R "$ROOT/deploy/postgres" "$SRC/deploy/postgres"

# The FALLBACK when the default regional pool has no quota in this project:
# a private pool in the same region, named by a repository variable, so the
# switch is configuration rather than a code change.
# Expanded with `+` below: under `set -u`, bash before 4.4 (macOS ships 3.2)
# calls an empty array unbound, and the drill is tested on a Mac as well.
POOL_ARGS=()
if [ -n "${WORKER_POOL:-}" ]; then
    POOL_ARGS=(--worker-pool="projects/${PROJECT_ID}/locations/${DRILL_REGION}/workerPools/${WORKER_POOL}")
fi

BUILD_ID="$("$GCLOUD" builds submit "$SRC" \
    ${POOL_ARGS[@]+"${POOL_ARGS[@]}"} \
    --project="$PROJECT_ID" \
    --region="$DRILL_REGION" \
    --config="$SRC/infra/restore-drill/cloudbuild.yaml" \
    --service-account="projects/${PROJECT_ID}/serviceAccounts/${DRILL_SA}" \
    --gcs-source-staging-dir="gs://${STAGING_BUCKET}/source" \
    --substitutions="_BACKUP_BUCKET=${BACKUP_BUCKET},_BACKUP_PREFIX=${BACKUP_PREFIX},_WAL_BUCKET=${WAL_BUCKET},_RESULT_URI=gs://${STAGING_BUCKET}/results/" \
    --async --format='value(id)')"
[[ "$BUILD_ID" =~ ^[0-9a-f-]{20,}$ ]] || { echo "::error::build submit returned no usable id (got: ${BUILD_ID:-nothing})"; exit 1; }
emit build_id "$BUILD_ID"
echo "submitted build ${BUILD_ID} in ${DRILL_REGION}"

status=""
failures=0
deadline=$(( $(date +%s) + POLL_DEADLINE_S ))
while :; do
    # An EMPTY answer is not a status: it counts toward the retries exactly
    # like a failed call, or a describe that keeps answering nothing would
    # poll until the deadline and then read as a timeout.
    if now_status="$("$GCLOUD" builds describe "$BUILD_ID" --project="$PROJECT_ID" \
            --region="$DRILL_REGION" --format='value(status)' 2>/dev/null)" \
            && [ -n "$now_status" ]; then
        failures=0
        status="$now_status"
    else
        failures=$(( failures + 1 ))
        status=""
        if [ "$failures" -ge "$DESCRIBE_RETRIES" ]; then
            echo "::error::could not read the build's status ${failures} times in a row — this drill could not look, which is NOT a statement about the backup"
            break
        fi
    fi
    case "$status" in
        QUEUED|PENDING|WORKING|"") ;;
        *) break ;;
    esac
    if [ "$(date +%s)" -ge "$deadline" ]; then
        echo "::error::the build had not finished after ${POLL_DEADLINE_S}s"
        break
    fi
    sleep "$POLL_INTERVAL_S"
done
emit status "${status:-unknown}"
echo "build ${BUILD_ID} ended: ${status:-unknown}"

# The result object is read even after a failure: it is what says WHICH leg
# failed. Its absence is itself a failure.
if "$GCLOUD" storage cat "gs://${STAGING_BUCKET}/results/${BUILD_ID}.json" > "$RESULT" 2>/dev/null \
        && [ -s "$RESULT" ]; then
    verdict="$(python3 - "$RESULT" "$BUILD_ID" <<'PY'
import json, sys
path, build_id = sys.argv[1], sys.argv[2]
try:
    doc = json.load(open(path))
except ValueError:
    print("unreadable unknown unknown"); sys.exit(0)
same = doc.get("build_id") == build_id
legs = doc.get("legs") or {}
def word(name):
    leg = legs.get(name) or {}
    return "passed" if leg.get("passed") is True else "failed"
print(("this-build" if same else "other-build"), word("dump"), word("pitr"))
PY
)"
    read -r whose dump pitr <<< "$verdict"
else
    whose="missing"; dump="unknown"; pitr="unknown"
fi
emit dump "$dump"
emit pitr "$pitr"

[ "$status" = "SUCCESS" ] || { echo "::error::the build ended ${status:-with no status}, not SUCCESS"; exit 1; }
[ "$whose" = "this-build" ] || { echo "::error::the result object is ${whose} — the drill did not prove it ran"; exit 1; }
[ "$dump" = "passed" ] || { echo "::error::the dump leg did not pass"; exit 1; }
[ "$pitr" = "passed" ] || { echo "::error::the PITR leg did not pass"; exit 1; }
echo "── restore drill passed in ${DRILL_REGION}: build ${BUILD_ID} ──"
