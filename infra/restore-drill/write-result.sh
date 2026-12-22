#!/usr/bin/env bash
# Assemble the drill's result object, upload it, and decide the build.
#
# The workflow on GitHub never sees the build log (`CLOUD_LOGGING_ONLY`) and
# never receives backup data. What it does receive is THIS object, which is
# how it proves the drill ran rather than inferring it from a status string:
# it carries this build's id, which the workflow compares with the id it
# submitted. Names, times and counts only — never row contents.
#
# Usage: write-result.sh <gs:// destination>
set -euo pipefail

dest="${1:?usage: write-result.sh gs://bucket/results/BUILD_ID.json}"
build_id="${BUILD_ID:?BUILD_ID is set by Cloud Build}"

leg_code() {
    local f="/workspace/drill-$1.exit" code
    if [ -r "$f" ]; then code="$(tr -d '[:space:]' < "$f")"; else code=""; fi
    # A leg that wrote nothing did not pass: missing is a failure, never a 0.
    if [[ "$code" =~ ^[0-9]+$ ]]; then echo "$code"; else echo "missing"; fi
}

dump_code="$(leg_code dump)"
pitr_code="$(leg_code pitr)"

DRILL_RESULT_FILE="${DRILL_RESULT_FILE:-/workspace/drill-result.env}"
if [ ! -r "$DRILL_RESULT_FILE" ]; then : > "$DRILL_RESULT_FILE"; fi

# The runner image has no python3 on PATH — the cloud-sdk build asserts
# `! command -v python3` — only gcloud's bundled interpreter, at this path.
PY="${DRILL_PYTHON:-/usr/lib/google-cloud-sdk/platform/bundledpythonunix/bin/python3}"
command -v "$PY" >/dev/null || { echo "::error::no Python at ${PY}; the result object cannot be written"; exit 1; }

"$PY" - "$build_id" "$dump_code" "$pitr_code" "$DRILL_RESULT_FILE" > /workspace/drill-result.json <<'PY'
import json, sys, datetime
build_id, dump_code, pitr_code, facts_path = sys.argv[1:5]
facts = {}
with open(facts_path) as fh:
    for line in fh:
        line = line.rstrip("\n")
        if "=" in line:
            key, value = line.split("=", 1)
            facts[key] = value
def leg(code, prefix):
    return {
        "exit": code,
        "passed": code == "0",
        "facts": {k[len(prefix):]: v for k, v in facts.items() if k.startswith(prefix)},
    }
print(json.dumps({
    "schema": 1,
    "build_id": build_id,
    "finished_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "legs": {"dump": leg(dump_code, "dump_"), "pitr": leg(pitr_code, "pitr_")},
}, indent=2, sort_keys=True))
PY

"${GCLOUD:-gcloud}" storage cp --quiet /workspace/drill-result.json "$dest"
echo "── result written to ${dest}: dump=${dump_code} pitr=${pitr_code} ──"

[ "$dump_code" = "0" ] || { echo "::error::the dump leg did not pass (exit ${dump_code})"; exit 1; }
[ "$pitr_code" = "0" ] || { echo "::error::the PITR leg did not pass (exit ${pitr_code})"; exit 1; }
echo "── RESTORE DRILL PASSED: both legs ──"
