#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  Restore drill — GCS dump → a real Postgres → the validation battery
#
#  Proves the production backup is RESTORABLE, not merely present. A dump
#  nobody has ever restored is a hypothesis, not a backup, and #2337 is the
#  proof that the distinction is not academic: the first version of this
#  backup passed every check it had — non-empty, uploaded size matched,
#  byte-identical round trip, its own TOC parsed — and could not be restored,
#  because `pg_dump` omits the roles its 142 GRANTs name.
#
#  It REPLACES infra/scripts/restore-test-gcp.sh, which drilled a GCE snapshot
#  schedule. That mechanism was deliberately deleted on 2026-10-12 (#2329), so
#  the old drill's first two assertions — schedule attached, newest snapshot
#  fresh — now fail on a mechanism that no longer exists. A monthly drill that
#  is red for a stale reason is worse than no drill: it teaches everyone to
#  ignore the one job whose whole value is being believed.
#
#  ═══ WHY THIS IS SHORTER THAN WHAT IT REPLACES ═══
#
#  The old script created a disk from the snapshot, booted a throwaway VM,
#  attached and mounted the disk, and started Postgres over the recovered data
#  directory so it would perform WAL recovery — which was the crash-consistent
#  snapshot's whole correctness argument.
#
#  A `pg_dump` has no WAL to recover and no disk to boot. It is already
#  application-consistent, which is why it was chosen. So those steps have no
#  analogue, and with them goes a failure family the drill's own history
#  records: the 2026-09-01 run reported `exit 75 — NOT TESTED` because BOTH
#  targets hit `ZONE_RESOURCE_POOL_EXHAUSTED` for a pd-balanced disk. A drill
#  that cannot get hardware cannot report on backups. This one needs none.
#
#  ═══ WHAT IT DOES NOT ASSERT, AND WHO DOES ═══
#
#  FRESHNESS. The old script hard-failed on `MAX_SNAPSHOT_AGE_HOURS`, and the
#  `Backup exists` workflow (#2329) now asks that question DAILY — which is
#  the point of it, because the old monthly cadence was longer than the time
#  the backups took to vanish entirely.
#
#  This matters for one line of the battery below. The AuditLog count is
#  informational, and the reason recorded in the old script was that staleness
#  "is already hard-failed upstream". That justification does not survive the
#  move, so it is restated here honestly: freshness is the daily probe's gate,
#  not this drill's, and the age printed below is information rather than an
#  assertion. The drill answers "does restoring work", which a months-old dump
#  can answer perfectly well.
set -euo pipefail

BUCKET="${BACKUP_BUCKET:?BACKUP_BUCKET is required — see deploy/backup/README.md}"
PREFIX="${BACKUP_PREFIX:-agrent/}"
CONTAINER="${RESTORE_CONTAINER:-restore-drill-pg}"
PG_IMAGE="${PG_IMAGE:?PG_IMAGE is required — built from deploy/postgres/Dockerfile}"
WORK="$(mktemp -d)"

cleanup() {
    # shell-check-ok: a cleanup trap must be best-effort. `docker rm` fails
    # when the container was never created — which is every path that dies
    # before the `docker run` below — and a trap that propagates that failure
    # would overwrite the real exit code with the teardown's, hiding the
    # diagnosis the drill just produced. The fallback here cannot be mistaken
    # for success of anything: nothing downstream reads it, and the drill's
    # verdict has already been decided by the time this runs.
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

say() { echo "  $*"; }
# A failure prints the redacted error lines of any psql/pg_restore stderr kept
# in $WORK, then its own message — never the raw output (restore-log-redact.sh).
die() {
    local f
    for f in "$WORK"/*.err; do [ -e "$f" ] && redact_errors_file "$f" 5; done
    echo "::error::$1"; exit 1
}
# A key=value line in "$DRILL_RESULT_FILE", when one is named — see the PITR
# script. Names, times and counts only, never row contents.
record() {
    if [ -n "${DRILL_RESULT_FILE:-}" ]; then printf 'dump_%s=%s\n' "$1" "$2" >> "$DRILL_RESULT_FILE"; fi
}
# P11.3 — the social tables' count assertion, shared with the PITR drill.
# shellcheck source=infra/scripts/restore-battery-social.sh
. "$(dirname "$0")/restore-battery-social.sh"
# shellcheck source=infra/scripts/restore-log-redact.sh
. "$(dirname "$0")/restore-log-redact.sh"

echo "── locating the newest dump in gs://${BUCKET}/${PREFIX} ──"

# `*.dump` specifically, not "the newest object". Since #2337 each night
# writes TWO objects with the SAME timestamp, and `.globals.sql` sorts after
# `.dump` — so "newest object" selects the 888-byte roles file. #2338 is that
# same mistake in the daily probe.
# `gcloud storage ls` exits NON-ZERO both when a glob matches nothing and
# when it genuinely cannot look, and the two deserve different answers:
# "there is no backup" is a BACKUP failure, while "I could not read the
# bucket" means nobody checked. Reported identically they are the uniform
# failure shape that tells an operator nothing — and the no-match arm made
# the explicit no-dump diagnosis below UNREACHABLE, which is the dead branch
# this drill criticises the old one for carrying.
LISTING=""
if ! LISTING="$(gcloud storage ls "gs://${BUCKET}/${PREFIX}**.dump" 2>"$WORK/err")"; then
    if grep -qE 'matched no object|One or more URLs matched no' "$WORK/err"; then
        LISTING=""
    else
        die "could not list gs://${BUCKET}/${PREFIX} — this drill could not look, which is NOT a statement about the backup: $(tr '\n' ' ' < "$WORK/err" | cut -c1-200)"
    fi
fi
DUMP="$(printf '%s\n' "$LISTING" | grep -E '\.dump$' | sort | tail -1 || true)"
[ -n "$DUMP" ] || die "no *.dump under gs://${BUCKET}/${PREFIX} — there is nothing to restore. That is a BACKUP failure, not a drill failure: the nightly job is not writing, or is writing somewhere else. See #2329 and deploy/backup/README.md."
GLOBALS="${DUMP%.dump}.globals.sql"
say "dump    : $DUMP"
say "globals : $GLOBALS"

# The load-bearing precondition. A dump without its globals is the #2337
# defect exactly: present, verifiable, and unrestorable. Checked BEFORE
# downloading so the diagnosis names the cause rather than surfacing as 142
# failed GRANTs three steps later.
if ! gcloud storage objects describe "$GLOBALS" --format='value(size)' >/dev/null 2>"$WORK/err"; then
    die "the newest dump has NO globals sibling at ${GLOBALS}. pg_dump omits roles while emitting every GRANT that needs them, so this backup cannot be restored into a clean cluster — it would fail with 42704 role \"app_user\" does not exist. See #2337."
fi

gcloud storage cp --quiet "$DUMP" "$WORK/db.dump"
gcloud storage cp --quiet "$GLOBALS" "$WORK/globals.sql"
DUMP_BYTES="$(stat -c %s "$WORK/db.dump")"
[ "$DUMP_BYTES" -gt 0 ] || die "downloaded dump is zero bytes"

# Age is REPORTED, not gated — see the header. Derived from the object name's
# UTC stamp rather than its GCS mtime, so a re-upload cannot make a stale
# backup look fresh.
STAMP="$(basename "$DUMP" | grep -oE '[0-9]{8}T[0-9]{6}Z' || true)"
if [ -n "$STAMP" ]; then
    ISO="${STAMP:0:4}-${STAMP:4:2}-${STAMP:6:2}T${STAMP:9:2}:${STAMP:11:2}:${STAMP:13:2}Z"
    if AGE_EPOCH="$(date -u -d "$ISO" +%s 2>/dev/null)"; then
        say "age     : $(( ( $(date -u +%s) - AGE_EPOCH ) / 3600 ))h (informational — freshness is the daily Backup exists probe)"
    fi
fi
say "size    : ${DUMP_BYTES} bytes"
record object "$(basename "$DUMP")"
record bytes "$DUMP_BYTES"

echo "── booting a throwaway Postgres on the image production runs ──"
docker run -d --name "$CONTAINER" \
    -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=postgres "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" pg_isready -U postgres >/dev/null 2>&1; then break; fi
    sleep 2
done
docker exec "$CONTAINER" pg_isready -U postgres >/dev/null 2>&1 || {
    echo "throwaway cluster never became ready — its error lines:"
    docker logs --tail 50 "$CONTAINER" 2>&1 | redact_errors 20; exit 1; }

echo "── restoring: GLOBALS FIRST, then the database ──"
# Order is not a preference. The globals create the roles the dump's GRANTs
# name; reversed, every GRANT fails.
# Piped through STDIN rather than `docker cp`. Two reasons, and the second is
# why it is not merely a style choice:
#
#   - fewer moving parts: no copy step to fail between download and restore;
#   - `docker cp` cannot read the source on a snap-packaged Docker, which has
#     a PRIVATE /tmp. `$WORK` is a `mktemp -d`, so on any machine with snap
#     docker — the maintainer's own, measured — every `docker cp` here would
#     fail with a file-not-found for a file that plainly exists. CI's docker is
#     not snap, so this would have passed CI forever while breaking exactly the
#     by-hand invocation `docs/backup-restore.md` advertises.
# `pg_dumpall --roles-only` dumps EVERY role in the source cluster, including
# `postgres` — which every target cluster already has, because initdb made it.
# So `ERROR: role "postgres" already exists` is expected on any restore into a
# live cluster, and `ON_ERROR_STOP=1` turns that expected line into a failed
# drill. Measured: the first real run of this script died there, exit 3.
#
# Blanket-tolerating errors is the wrong fix and is how I missed this in the
# first place — the hand rehearsal piped psql through `grep -v "already
# exists"` and read the result as clean. So errors are CLASSIFIED: anything
# that is not a benign already-exists is fatal, and the roles the dump
# actually needs are asserted by their EFFECT in the battery below
# (`app_user` present AND holding grants), which is the real gate.
docker exec -i "$CONTAINER" psql -U postgres -d postgres -q -f - \
    < "$WORK/globals.sql" 2>"$WORK/globals.err" || true   # shell-check-ok: classified below
UNEXPECTED="$(grep -E '^(psql:.*)?ERROR:' "$WORK/globals.err" 2>/dev/null \
    | grep -vE 'already exists' || true)"
if [ -n "$UNEXPECTED" ]; then
    printf '%s\n' "$UNEXPECTED" | redact_errors 5
    rm -f "$WORK/globals.err"   # printed above; die would repeat it
    die "the globals did not restore cleanly — see the ERROR line(s) above. Only 'already exists' is tolerated here, because the target cluster has its own postgres role."
fi
say "✓ globals applied (already-exists on pre-initialised roles is expected)"
docker exec -i "$CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c 'CREATE DATABASE restored'

# `--exit-on-error` is load-bearing. By DEFAULT pg_restore continues past
# errors and exits 0, reporting them only as warnings on stderr — so a restore
# that failed 142 GRANTs would still "succeed". Counting stderr lines is the
# weaker version of this check and it is what I used by hand before writing
# the drill; the flag is what makes the shell's own exit status mean something.
# Its stderr goes to a file: on failure it can quote the ROW it was loading.
docker exec -i "$CONTAINER" pg_restore -U postgres -d restored --no-owner --exit-on-error \
    < "$WORK/db.dump" 2> "$WORK/pg_restore.err" \
    || die "pg_restore failed — the error lines above, values masked"

echo "── validation battery ──"

# Discover the application database FROM THE RESTORED CLUSTER rather than
# assuming a name. Carried over from the old drill, whose comment is still
# the reason: a drill that mis-parses the database reports "does not exist",
# which reads like a corrupt backup when the backup is fine.
q() { docker exec "$CONTAINER" psql -U postgres -d restored -tAc "$1" 2>> "$WORK/q.err"; }

ONE="$(q 'SELECT 1')"
[ "$ONE" = "1" ] || die "SELECT 1 failed on the restored database"
say "✓ SELECT 1"

# Assigned from the substitution, never `cmd && echo "✓"`. The old script
# carries the scar: `cmd && echo` is not an assertion — under `set -euo
# pipefail` a failing left side short-circuits, prints nothing, and does NOT
# trip errexit, so a missing core table sailed through the drill.
TENANTS="$(q 'SELECT count(*) FROM "Tenant"')"
[ -n "$TENANTS" ] || die "Tenant table unreadable on the restored database"
say "✓ Tenant table reachable (${TENANTS} rows)"
USERS="$(q 'SELECT count(*) FROM "User"')"
[ -n "$USERS" ] || die "User table unreadable on the restored database"
say "✓ User table reachable (${USERS} rows)"

MIGRATIONS="$(q 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL')"
[ "$MIGRATIONS" -gt 0 ] || die "_prisma_migrations is empty — this is a restore of a half-migrated cluster"
say "✓ _prisma_migrations: ${MIGRATIONS} applied"

# RLS survived. Tenant isolation is the product's core security property, so a
# restore that silently loses policies is a breach wearing a green tick.
POLICIES="$(q "SELECT count(*) FROM pg_policies WHERE policyname = 'tenant_isolation'")"
[ "$POLICIES" -gt 0 ] || die "no tenant_isolation policies in pg_policies — RLS did NOT survive the restore"
say "✓ pg_policies: ${POLICIES} tenant_isolation policies"

# The role the policies GRANT to, which is the whole reason the globals object
# exists. Without it the policies are inert and the restore is a false pass.
APP_USER="$(q "SELECT count(*) FROM pg_roles WHERE rolname = 'app_user'")"
[ "$APP_USER" = "1" ] || die "role app_user missing — the globals did not restore, and every RLS policy is inert"
say "✓ pg_roles: app_user present"

# The GRANTs themselves, not just the role. A role can exist while its
# privileges did not land, and that is indistinguishable from a healthy
# restore until an application connects and reads nothing.
GRANTS="$(q "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = 'app_user'")"
[ "$GRANTS" -gt 0 ] || die "app_user exists but holds ZERO table grants — the restore dropped privileges"
say "✓ role_table_grants: ${GRANTS} grants to app_user"

# P11.3 — the tables the social launch added came back, by name.
assert_social_tables q

# Informational. See the header: freshness is the daily probe's gate, not
# this drill's, so a low number here is not a failure — a fresh dump of an
# idle database is not a restore defect.
RECENT="$(q "SELECT count(*) FROM \"AuditLog\" WHERE \"createdAt\" > now() - INTERVAL '14 days'")"
say "ℹ AuditLog rows in the last 14 days: ${RECENT} (informational)"

# Every extension production's PGDATA needs is PRESENT in the restored
# cluster — #2661.
#
# The declared set lives in `deploy/postgres/required-extensions`, measured
# from production rather than inferred from the Dockerfile's package list. That
# list is a CLAIM about what a restore needs and nothing checked it: #974
# stopped supplying `postgis_tiger_geocoder` while installing the two packages
# the product uses explicitly, and the repo's image could not restore the
# production backup for five weeks with every check green.
#
# This drill was the only thing that caught it, and it caught it as an opaque
# `pg_restore` error with no connection to the diff responsible. Comparing
# against a declared set turns that into a named missing extension.
#
# Asserted on the RESTORED cluster, not on the image's package list: a package
# being installed does not mean the extension was created, and the restore is
# the only place those two claims meet.
EXT_FILE="$(dirname "$0")/../../deploy/postgres/required-extensions"
if [ -r "$EXT_FILE" ]; then
    # Comments and blanks stripped here rather than in the query, so the file
    # can carry its reasoning.
    DECLARED="$(grep -vE '^[[:space:]]*(#|$)' "$EXT_FILE" | tr -d '[:blank:]' | sort -u)"
    [ -n "$DECLARED" ] || die "$EXT_FILE declares no extensions — an empty expectation asserts nothing"
    RESTORED="$(q 'SELECT extname FROM pg_extension' | tr -d '[:blank:]' | sort -u)"
    [ -n "$RESTORED" ] || die "could not read pg_extension from the restored cluster"
    MISSING="$(comm -23 <(printf '%s\n' "$DECLARED") <(printf '%s\n' "$RESTORED") | tr '\n' ' ')"
    EXTRA="$(comm -13 <(printf '%s\n' "$DECLARED") <(printf '%s\n' "$RESTORED") | tr '\n' ' ')"
    # MISSING fails: production needs it and the restored cluster has not got
    # it, which is #2652 exactly.
    [ -z "$(printf '%s' "$MISSING" | tr -d '[:space:]')" ] \
        || die "restored cluster is MISSING declared extension(s): ${MISSING}— the image's package set does not cover production's catalogue (see deploy/postgres/required-extensions, #2661)"
    # EXTRA only warns. A cluster carrying more than the declaration is not a
    # restore defect, and failing on it would make an ordinary addition break
    # the drill before anyone could update the file.
    if [ -n "$(printf '%s' "$EXTRA" | tr -d '[:space:]')" ]; then
        say "⚠ restored cluster has extension(s) not declared: ${EXTRA}(update deploy/postgres/required-extensions)"
    fi
    say "✓ pg_extension: all $(printf '%s\n' "$DECLARED" | wc -l | tr -d '[:blank:]') declared extension(s) present"
else
    # A missing file must not read as a pass — that is the whole shape this
    # repo keeps fixing.
    die "$EXT_FILE is unreadable; the extension assertion cannot run (#2661)"
fi

record tenants "$TENANTS"
record users "$USERS"
record migrations "$MIGRATIONS"
record tenant_isolation_policies "$POLICIES"
echo "── RESTORE DRILL PASSED ──"
say "restored $(basename "$DUMP") into a clean cluster: ${MIGRATIONS} migrations, ${POLICIES} policies, ${GRANTS} grants, ${TENANTS} tenants"
