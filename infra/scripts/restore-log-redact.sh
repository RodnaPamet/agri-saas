# shellcheck shell=bash
#  What a restore drill may PRINT about a failure — sourced by both drills.
#
#  A drill's log is not private. Cloud Build keeps it in a `global` log bucket,
#  and before the drill moved to Cloud Build it was a PUBLIC GitHub Actions
#  log. Postgres and pg_restore failure output can carry ROW VALUES: a
#  constraint violation's DETAIL line names the conflicting key, a CONTEXT
#  line quotes the COPY row it was loading. So failure output never reaches
#  the log raw:
#    - stderr goes to a file in $WORK, never to the terminal;
#    - on failure only ERROR / FATAL / PANIC lines are printed — never
#      DETAIL, CONTEXT, HINT, STATEMENT or LOCATION;
#    - in what is printed, every quoted or parenthesised value is masked.
#  Reading the kept logs of the past failed runs (2026-12-22) found no row data
#  ever printed; this keeps it that way rather than relying on luck.

# Read a stream, print only its error lines with values masked.
#   $1  how many lines at most (default 20)
redact_errors() {
    local limit="${1:-20}"
    grep -E '(ERROR|FATAL|PANIC|error):' \
        | grep -vE '(^|[[:space:]:])(DETAIL|CONTEXT|HINT|STATEMENT|LOCATION):' \
        | sed -E "s/'[^']*'/'…'/g; s/\"[^\"]*\"/\"…\"/g; s/\([^)]*\)/(…)/g" \
        | tail -n "$limit" || true
}

# The same, for a file that may not exist.
redact_errors_file() {
    [ -s "$1" ] || return 0
    redact_errors "${2:-20}" < "$1"
}
