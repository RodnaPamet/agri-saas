# Redacting older audit rows

Audit rows written since 2026-12-22 are redacted by field name: a protected
field is named and its value is left out. They can still quote an email address
somebody typed into a name or a title. Older rows can hold protected values too.
This command applies the same redaction to them and removes email addresses from
every row, in the three columns that are **not** part of the hash chain:
`details`, `diffJson` and `metadataJson`. It is safe to repeat.

## Run it

On the `agrent` VM, in `/opt/agrent`, once the image carrying the command is
running:

```bash
# 1. Count. Changes nothing.
sudo docker compose -f docker-compose.vm.yml exec -T app node dist/redact-audit-log.mjs

# 2. Rewrite, then verify the chain of every farm it touched.
sudo docker compose -f docker-compose.vm.yml exec -T app node dist/redact-audit-log.mjs --apply

# 3. Count again. `rowsToClean` is 0 or a few: rows written since step 2 can
#    quote an email from a name or a title. Repeat step 2 to clean those too.
sudo docker compose -f docker-compose.vm.yml exec -T app node dist/redact-audit-log.mjs
```

`--tenant <tenantId>` limits any of the three to one farm. Trying one small
farm first is a good idea.

If it stops half-way, run it again: each batch of 500 rows commits on its own
and a cleaned row no longer matches.

## Reading the report

It holds counts, entity and action names and tenant ids, never a value.

| field | meaning |
|---|---|
| `rowsToClean` | rows with something to redact; under `--apply`, rows rewritten |
| `hashedRowsStillHolding` | rows whose `detailsJson` holds a value. It is inside the hash, so it stays; no screen or export of the audit log selects that column |
| `sentencesNotDecided` | sentences in `details` no rule covers, by action. Most are fixed text such as "Task updated" |
| `chainsBrokenBefore` | touched farms whose chain already had breaks before this run |
| `chainsChanged` | must be empty. Otherwise the command exits 1: stop and investigate |

In `details`, three things are decided by rule: the JSON copy of the metadata
(the writers' own redaction), email addresses (by shape), and the fixed
sentences that once carried a comment or a lessor's name.

## How it passes the append-only trigger

The trigger stays in place. Each batch sets `session_replication_role` with
`SET LOCAL`, which holds for that one transaction and connection and needs a
superuser, so the command uses `DIRECT_DATABASE_URL`. Every other connection is
refused as before, also while it runs. Once `DIRECT_DATABASE_URL` is removed
from the serving process (`docs/runbooks/db-runtime-role.md`), pass the owner
URL to this command explicitly; the application's role is refused before it
writes anything.

## What it does not reach

Backups and the WAL archive keep the earlier rows until they age out: 30 days
for the nightly dump, up to 14 for the archive. After a restore, run the
command again. There is no undo, by design.
