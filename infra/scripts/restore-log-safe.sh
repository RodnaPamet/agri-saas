#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  What a restore drill may print about a failure. Sourced by BOTH drills.
#
#  The drills restore PRODUCTION data in a workflow whose log is public. When a
#  restore fails, Postgres explains itself by quoting the row: `DETAIL: Key
#  (…)=(…)`, `CONTEXT: COPY …, line …, column …: "…"`, and some ERROR lines too
#  (`invalid input syntax for type …: "…"`).
#
#  So a failing drill prints what went wrong and where, never what the row said:
#    - only lines that START as a severity line are kept. DETAIL, CONTEXT,
#      STATEMENT, HINT and every continuation line are dropped;
#    - inside those, a quoted name is kept only after a word that says it names
#      a database object. From the first other quote the line is cut.
#  Both rules fail towards printing less. An operator who needs the full text
#  runs the drill by hand, where the log is their own terminal.
# ─────────────────────────────────────────────────────────────────────────────

# stdin → stdout: the printable part of a pg_restore / psql / postmaster log.
safe_restore_log() {
    # shell-check-ok: grep exits 1 when no line qualifies, and "nothing
    # printable" is an answer here. The caller has already decided the verdict.
    { grep -E '^(pg_restore: (error|warning|while|from)|(psql:[^ ]* )?(ERROR|FATAL|PANIC):|[0-9]{4}-[0-9]{2}-[0-9]{2} [^"]*(LOG|WARNING|ERROR|FATAL|PANIC): |[0-9]{4}-[0-9]{2}-[0-9]{2} [^"]*P[0-9]{2} +(INFO|WARN|ERROR):)' || true; } \
        | sed -E \
            -e 's/(relation|role|table|index|constraint|schema|extension|function|type|enum|column|database|policy|trigger|sequence|language|parameter|file) "([A-Za-z0-9_.\/-]*)"/\1 \x01\2\x02/g' \
            -e 's/".*$/<withheld>/' \
            -e 's/\x01/"/g; s/\x02/"/g'
}
