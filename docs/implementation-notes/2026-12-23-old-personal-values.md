# 2026-12-23 — Clearing personal values older rows still hold

## Design

New writes were already clean in both places; these two changes reach what was
written before.

**Provider tokens.** Migration `20261223090000_clear_account_provider_tokens`
sets the five token columns of `Account` to NULL. The row stays: it is the
sign-in link.

**Audit rows.** `scripts/audit/clean-stored-values.ts` runs the writers' own
redaction over `details`, `diffJson` and `metadataJson` of stored rows, one
farm at a time, then compares each chain's verification with the one taken
before. It ships as `dist/redact-audit-log.mjs`.

## Decisions

- **An operator command, not a migration or a job.** It rewrites an append-only
  table, so somebody should read the count first and choose to run it.
- **`SET LOCAL session_replication_role`, per batch.** One transaction on one
  connection. `DISABLE TRIGGER` opens the table to everybody and locks out
  audited writes; a condition in the trigger function would never go away.
  It needs a superuser, so a restricted application role cannot use it, and the
  command connects with `DIRECT_DATABASE_URL`.
- **`detailsJson` stays.** It is hashed. The command reports how many rows that
  leaves; nothing in the application returns that column.
- **Sentences are decided by rule or left alone.** The metadata copy, email
  addresses by shape, and three fixed sentences found in the history of every
  audit call. The rest are counted by action for a person to read.
- **An email address is removed from any of the three columns**, whatever key
  it sits under, because the writers' contract says a row never holds one.
