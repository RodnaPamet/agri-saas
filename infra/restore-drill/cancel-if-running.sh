#!/usr/bin/env bash
# Cancel the drill's build when the workflow run is cancelled or failed, so
# nothing keeps running in our project. Best-effort by design: the build's own
# `timeout: 5400s` kills it even if this never runs.
set -euo pipefail
GCLOUD="${GCLOUD:-gcloud}"
if [ -z "${BUILD_ID:-}" ]; then
    echo "no build was submitted; nothing to cancel"
    exit 0
fi
status="$("$GCLOUD" builds describe "$BUILD_ID" --project="${PROJECT_ID:?}" \
    --region="${DRILL_REGION:?}" --format='value(status)' 2>/dev/null)" || status=""
case "$status" in
    QUEUED|PENDING|WORKING|"")
        if "$GCLOUD" builds cancel "$BUILD_ID" --project="$PROJECT_ID" --region="$DRILL_REGION" >/dev/null 2>&1; then
            echo "cancelled build ${BUILD_ID} (was ${status:-unreadable})"
        else
            echo "::warning::could not cancel build ${BUILD_ID}; its 90-minute timeout will end it"
        fi
        ;;
    *) echo "build ${BUILD_ID} already ended (${status}); nothing to cancel" ;;
esac
