#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  The social tables' row counts — sourced by BOTH restore drills (P11.3).
#
#  `restore-test-dump.sh` (the nightly pg_dump) and `restore-test-pitr.sh`
#  (the WAL archive) each restore a cluster and then call
#  `assert_social_tables <query-function>`. The list lives here ONCE, so the
#  two drills cannot drift apart on what "the social data came back" means.
#
#  WHY THESE SEVEN. They are the tables P8-P10 added for the national launch
#  (#1202): messages and their conversations, channel posts and memberships,
#  and the three records a regulator or a farmer would ask after an incident
#  (an Art 16 notice, the Art 17 statement that answered it, a referral lead).
#  The core battery already covers Tenant / User / _prisma_migrations, which
#  says nothing about whether the newer half of the schema survived.
#
#  WHAT "ASSERTS ROW COUNTS" MEANS HERE, stated so nobody reads more into it:
#  each table must EXIST in the restored cluster and answer `count(*)` with an
#  integer. A table that did not come back fails the drill by name. The counts
#  themselves are PRINTED, not compared against a floor: before launch several
#  are legitimately zero, and a floor that a quiet week can breach would turn
#  the monthly drill red for no defect, which is how a drill learns to be
#  ignored. `tests/guards/restore-drill-social-tables.test.ts` holds the list
#  against the Prisma schema, so a renamed model fails CI on the PR that renames
#  it rather than this drill a month later.
# ─────────────────────────────────────────────────────────────────────────────

SOCIAL_TABLES=(
    DirectMessage
    Conversation
    ChannelPost
    ChannelMembership
    ContentReport
    StatementOfReasons
    ReferralLead
)

# $1: a function taking one SQL string and printing the single result.
# Uses the caller's `say` and `die`.
assert_social_tables() {
    local query="$1" table exists n summary=""
    for table in "${SOCIAL_TABLES[@]}"; do
        exists="$("$query" "SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = 'public' AND c.relname = '${table}' AND c.relkind IN ('r','p')")"
        [ "$exists" = "1" ] || die "social table \"${table}\" is MISSING from the restored cluster"
        n="$("$query" "SELECT count(*) FROM \"${table}\"")"
        [[ "$n" =~ ^[0-9]+$ ]] || die "social table \"${table}\" did not answer count(*) with an integer (got: ${n:-nothing})"
        summary="${summary} ${table}=${n}"
    done
    say "✓ social tables: all ${#SOCIAL_TABLES[@]} present and countable —${summary}"
    # Counts, never rows. `record` is the caller's, when it has one.
    if declare -F record >/dev/null; then record social_tables "${summary# }"; fi
}
