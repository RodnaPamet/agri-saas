#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  PITR restore drill — WAL archive in GCS → a real Postgres → the battery
#
#  P11.3 (#1202). `restore-test-dump.sh` proves the NIGHTLY DUMP restores. This
#  proves the OTHER backup, the one that gives point-in-time recovery: the
#  newest pgBackRest base backup in gs://$WAL_BUCKET, PLUS every WAL segment
#  archived after it, replayed into a clean cluster on the image production
#  runs. A base backup that restores while the WAL behind it does not is a
#  24-hour RPO dressed up as a 5-minute one, so the WAL half is asserted on
#  its own, not inferred from a healthy-looking database.
#
#  ═══ HOW IT PROVES THE WAL WAS REPLAYED ═══
#
#  `pgbackrest info` names the newest archived segment (`archive max`) BEFORE
#  the restore. After recovery the cluster's log lists every segment
#  `restore_command` fetched. The drill requires the highest fetched segment
#  to be at least that `archive max`. A restore that stopped at the base
#  backup, or a `restore_command` that silently found nothing, fails here
#  rather than passing on the strength of the backup alone.
#
#  ═══ IT MUST NEVER WRITE TO THE PRODUCTION ARCHIVE ═══
#
#  The restored cluster is promoted onto a new timeline, and a cluster with
#  `archive_mode=on` would push that timeline into the very bucket it was
#  restored from. Three independent things prevent that, any one sufficient:
#    - `--archive-mode=off` on the restore, written into postgresql.auto.conf;
#    - `-c archive_mode=off` on the restored postmaster's command line;
#    - the CI identity holds objectViewer on the WAL bucket, never a write role.
#  Production sets archiving on the db service's COMMAND LINE, not in a file in
#  PGDATA, so a physical copy of PGDATA does not carry it anyway. The three
#  above exist because that is an accident of today's compose file.
#
#  ═══ CREDENTIALS ═══
#
#  Nothing from this repository. In CI the workflow mints a short-lived OAuth
#  token through Workload Identity Federation and passes it as
#  PGBACKREST_REPO1_GCS_KEY with key type `token`, WITH its "Bearer " scheme:
#  pgBackRest sends that key as the Authorization header verbatim. Every
#  PGBACKREST_* variable in this script's environment is forwarded to the
#  containers, which is also how a local run points the drill at a `posix`
#  repository.
#
#  ═══ WHAT IT DOES NOT ASSERT ═══
#
#  FRESHNESS, for the same reason the dump drill does not: a daily check owns
#  that. The newest replayed transaction time is PRINTED, as information.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

PG_IMAGE="${PG_IMAGE:?PG_IMAGE is required — built from deploy/postgres/Dockerfile}"
CONTAINER="${PITR_CONTAINER:-restore-drill-pitr}"
STANZA="${PITR_STANZA:-agrent}"
# The cluster's bootstrap superuser. A physical restore brings production's
# roles with it, and the role initdb created is named by POSTGRES_USER there.
PG_SUPERUSER="${PITR_PG_SUPERUSER:-postgres}"
CONF="$(cd "$(dirname "$0")/../.." && pwd)/deploy/postgres/pgbackrest.conf"
VOLUME="${CONTAINER}-pgdata"
# The configuration travels in a docker VOLUME rather than a bind mount of
# "$CONF". A bind mount names a path on the DOCKER HOST, which is this
# machine on a GitHub runner but not inside a Cloud Build step, where the
# daemon is the worker's and the checkout is in the step's /workspace. A
# volume is resolved by the daemon wherever it runs.
CONF_VOLUME="${CONTAINER}-conf"
WORK="$(mktemp -d)"
READY_TIMEOUT_S="${PITR_READY_TIMEOUT_S:-900}"
# LOCAL RUNS ONLY: extra `docker run` arguments, word-split, e.g. a volume
# holding a `posix` repository. CI sets nothing here.
read -r -a EXTRA_ARGS <<< "${PITR_DOCKER_ARGS:-}"

cleanup() {
    # shell-check-ok: best-effort teardown. Every path that dies before the
    # container or volume exists makes these fail, and a trap that propagated
    # that would replace the drill's real exit code with the teardown's.
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    # shell-check-ok: as above.
    docker volume rm -f "$VOLUME" >/dev/null 2>&1 || true
    # shell-check-ok: as above.
    docker volume rm -f "$CONF_VOLUME" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

say() { echo "  $*"; }
# A failure prints the redacted error lines of any stderr kept in $WORK, then
# its own message — never the raw output (restore-log-redact.sh).
die() {
    local f
    for f in "$WORK"/*.err; do [ -e "$f" ] && redact_errors_file "$f" 5; done
    echo "::error::$1"; exit 1
}
# A key=value line in "$DRILL_RESULT_FILE", when one is named: the facts the
# Cloud Build run reports back (#restore-drill-eu). Names, times and counts
# only — never row contents.
record() {
    if [ -n "${DRILL_RESULT_FILE:-}" ]; then printf 'pitr_%s=%s\n' "$1" "$2" >> "$DRILL_RESULT_FILE"; fi
}
# shellcheck source=infra/scripts/restore-battery-social.sh
. "$(dirname "$0")/restore-battery-social.sh"
# shellcheck source=infra/scripts/restore-log-redact.sh
. "$(dirname "$0")/restore-log-redact.sh"

[ -r "$CONF" ] || die "$CONF is unreadable — the drill restores with production's own pgBackRest configuration"
docker volume create "$CONF_VOLUME" >/dev/null
docker run --rm -i -v "$CONF_VOLUME:/conf" --entrypoint sh "$PG_IMAGE" \
    -c 'cat > /conf/pgbackrest.conf && chmod 0644 /conf/pgbackrest.conf' < "$CONF"

# Every PGBACKREST_* variable, forwarded by NAME so no value is written into
# this script's argv or log. `docker run -e NAME` reads the value from here.
ENV_ARGS=()
while IFS= read -r name; do
    ENV_ARGS+=(-e "$name")
done < <(env | sed -n 's/^\(PGBACKREST_[A-Z0-9_]*\)=.*/\1/p' | sort -u)

pgbr() {
    docker run --rm -u postgres "${ENV_ARGS[@]}" "${EXTRA_ARGS[@]}" \
        -v "$CONF_VOLUME:/etc/pgbackrest:ro" \
        -v "$VOLUME:/var/lib/postgresql/data" \
        --entrypoint pgbackrest "$PG_IMAGE" --stanza="$STANZA" "$@"
}

echo "── reading the archive: newest base backup and newest WAL segment ──"
docker volume create "$VOLUME" >/dev/null
if ! pgbr --output=json info > "$WORK/info.json" 2> "$WORK/info.err"; then
    die "pgbackrest info failed — this drill could not READ the archive, which is not a statement about the backup (its error lines above)"
fi
# `info` exits 0 even when it could NOT read the repository: since pgBackRest
# grew multi-repo support it reports a repo error as the stanza's `status`
# (code 99, "other") and carries on. Read that status before counting
# backups, or an access failure is reported as "no base backup" — which is
# exactly what the first live drill did on 2026-12-21.
read -r STATUS_CODE BACKUPS BACKUP_LABEL BACKUP_STOP ARCHIVE_MAX < <(python3 - "$WORK/info.json" "$WORK/info.status" <<'PY'
import json, sys
stanzas = json.load(open(sys.argv[1]))
s = stanzas[0] if stanzas else {}
status = s.get("status") or {}
messages = [status.get("message") or "no status reported"]
for repo in s.get("repo") or []:
    rs = repo.get("status") or {}
    if rs.get("code"):
        messages.append("repo%s: %s" % (repo.get("key", "?"), rs.get("message") or "code %s" % rs.get("code")))
open(sys.argv[2], "w").write("; ".join(messages))
backups = s.get("backup") or []
archives = [a for a in (s.get("archive") or []) if a.get("max")]
last = backups[-1] if backups else {}
print(status.get("code", -1),
      len(backups),
      last.get("label") or "-",
      (last.get("archive") or {}).get("stop") or "-",
      max((a["max"] for a in archives), default="-"))
PY
)
STATUS_MSG="$(cut -c1-300 < "$WORK/info.status")"
say "stanza status: ${STATUS_CODE} (${STATUS_MSG})"
# 0 = ok, 2 = no valid backups (a BACKUP failure, caught below). Anything
# else means the archive was not read as expected — say so, with its words.
case "$STATUS_CODE" in
    0|2) ;;
    1) die "pgbackrest found no stanza ${STANZA} at the configured repo path — either nothing was ever written there, or this drill reads a different bucket/path than production writes (${STATUS_MSG})" ;;
    *) die "pgbackrest could not read the archive (status ${STATUS_CODE}: ${STATUS_MSG}) — this is a statement about access or configuration, not about the backup" ;;
esac
[ "$BACKUPS" -gt 0 ] || die "the archive holds NO base backup for stanza ${STANZA} — there is nothing to restore. That is a BACKUP failure: the weekly/daily agrent-pgbackrest-backup timer is not running, or is writing elsewhere."
[ "$ARCHIVE_MAX" != "-" ] || die "the archive holds NO WAL — archive_command is not pushing. PITR is not available."
say "base backups  : ${BACKUPS} (newest ${BACKUP_LABEL}, its WAL ends at ${BACKUP_STOP})"
say "archive max   : ${ARCHIVE_MAX}"
[[ "$ARCHIVE_MAX" > "$BACKUP_STOP" || "$ARCHIVE_MAX" == "$BACKUP_STOP" ]] \
    || die "the newest archived segment ${ARCHIVE_MAX} is OLDER than the newest backup's stop segment ${BACKUP_STOP} — the archive and the backups disagree"

echo "── restoring the newest backup, archiving OFF ──"
if ! pgbr --archive-mode=off restore > "$WORK/restore.log" 2>&1; then
    redact_errors 20 < "$WORK/restore.log"
    die "pgbackrest restore failed — its error lines above, values masked"
fi
say "✓ base backup restored into a clean volume"

echo "── starting it: recovery replays the archived WAL, then promotes ──"
docker run -d --name "$CONTAINER" "${ENV_ARGS[@]}" "${EXTRA_ARGS[@]}" \
    -v "$CONF_VOLUME:/etc/pgbackrest:ro" \
    -v "$VOLUME:/var/lib/postgresql/data" \
    "$PG_IMAGE" postgres -c archive_mode=off >/dev/null

q() { docker exec -u postgres "$CONTAINER" psql -U "$PG_SUPERUSER" -d "$DB" -tAc "$1" 2>> "$WORK/q.err"; }

DEADLINE=$(( $(date +%s) + READY_TIMEOUT_S ))
PROMOTED=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    # shell-check-ok: polled; a not-yet-accepting server is the expected state
    # until recovery ends, and the deadline below is what fails the drill.
    STATE="$(docker exec -u postgres "$CONTAINER" psql -U "$PG_SUPERUSER" -d postgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null || true)"
    if [ "$STATE" = "f" ]; then PROMOTED=1; break; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" != "true" ]; then
        docker logs --tail 40 "$CONTAINER" 2>&1 | redact_errors 20
        die "the restored postmaster EXITED during recovery — see the log above"
    fi
    sleep 5
done
if [ -z "$PROMOTED" ]; then
    docker logs --tail 40 "$CONTAINER" 2>&1 | redact_errors 20
    die "recovery did not finish within ${READY_TIMEOUT_S}s (or role ${PG_SUPERUSER} does not exist — set PITR_PG_SUPERUSER)"
fi
docker logs "$CONTAINER" > "$WORK/pg.log" 2>&1
say "✓ recovery finished and the cluster promoted"

# The WAL half, asserted on its own — see the header.
LAST_RESTORED="$(grep -oE 'restored log file "[0-9A-F]{24}"' "$WORK/pg.log" | grep -oE '[0-9A-F]{24}' | sort | tail -1 || true)"
[ -n "$LAST_RESTORED" ] || die "recovery fetched NO WAL from the archive — the restore stopped at the base backup, so PITR is not working"
[[ "$LAST_RESTORED" > "$ARCHIVE_MAX" || "$LAST_RESTORED" == "$ARCHIVE_MAX" ]] \
    || die "recovery replayed up to ${LAST_RESTORED} but the archive holds ${ARCHIVE_MAX} — the WAL stream has a gap or restore_command could not fetch the rest"
say "✓ WAL replayed through ${LAST_RESTORED} (archive max ${ARCHIVE_MAX})"
record backup_label "$BACKUP_LABEL"
record wal_replayed_through "$LAST_RESTORED"
record archive_max "$ARCHIVE_MAX"
REPLAYED_TO="$(grep -oE 'last completed transaction was at log time [^"]+$' "$WORK/pg.log" | tail -1 | sed 's/.*log time //' || true)"
say "ℹ last replayed transaction: ${REPLAYED_TO:-not logged} (informational — freshness is not this drill's gate)"
record last_transaction "${REPLAYED_TO:-not logged}"

echo "── validation battery ──"
# The application database, discovered from the cluster rather than assumed.
DB="$(docker exec -u postgres "$CONTAINER" psql -U "$PG_SUPERUSER" -d postgres -tAc "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY pg_database_size(datname) DESC LIMIT 1")"
[ -n "$DB" ] || die "no application database in the restored cluster"
say "database      : ${DB}"

MIGRATIONS="$(q 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')"
[ "$MIGRATIONS" -gt 0 ] || die "_prisma_migrations is empty in the restored cluster"
say "✓ _prisma_migrations: ${MIGRATIONS} applied"
TENANTS="$(q 'SELECT count(*) FROM "Tenant"')"
[ -n "$TENANTS" ] || die "Tenant table unreadable on the restored cluster"
say "✓ Tenant table reachable (${TENANTS} rows)"
POLICIES="$(q "SELECT count(*) FROM pg_policies WHERE policyname = 'tenant_isolation'")"
[ "$POLICIES" -gt 0 ] || die "no tenant_isolation policies — RLS did NOT survive"
say "✓ pg_policies: ${POLICIES} tenant_isolation policies"
APP_USER="$(q "SELECT count(*) FROM pg_roles WHERE rolname = 'app_user'")"
[ "$APP_USER" = "1" ] || die "role app_user missing from the restored cluster"
say "✓ pg_roles: app_user present"

assert_social_tables q

record migrations "$MIGRATIONS"
record tenant_isolation_policies "$POLICIES"
record tenants "$TENANTS"
echo "── PITR DRILL PASSED ──"
say "restored backup ${BACKUP_LABEL} and replayed WAL through ${LAST_RESTORED}: ${MIGRATIONS} migrations, ${POLICIES} policies, ${TENANTS} tenants"
