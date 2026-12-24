# 2026-12-23 — Erasing a deleted farm after 30 days

## Design

Owner decision: a deleted farm's data is kept 30 days after `Tenant.deletedAt`,
then erased for good. No kind of record was named as an exception; on 2026-12-24
the owner named one, the plant-protection diary
(`2026-12-24-farm-diary-archive.md`).

`farm-erasure-sweep` runs daily. While `farms.erasure-sweep` is off (the
default, no row) it logs how many farms are due and writes nothing. While on, it
takes up to five farms, those with the fewest failures first, and for each:

1. **begin**: under the farm's row lock, re-check the date and the subscription,
   stamp `erasureStartedAt`. From here a CHECK refuses a restore.
2. **withdraw** the public page, found through the brand.
3. **release** rows that are also somebody else's (clear, strip, revoke).
4. **delete** the farm's rows, children first, 2,000 per transaction. A stored
   object goes before its `FileRecord`.
5. **sweep** the farm's storage prefix for objects no row names.
6. **finish**: re-check that no row is left, turn the farm's own row into a
   tombstone, destroy both keys, append `FARM_ERASED` to the platform chain.

## Files

| file | role |
|---|---|
| `src/lib/privacy/farm-retention.ts` | the two numbers the texts state |
| `src/lib/privacy/farm-erasure-registry.ts` | what happens to each farm-naming column, with reasons |
| `src/app-layer/usecases/farm-erasure.ts` | how |
| `src/app-layer/jobs/farm-erasure-sweep.ts` | the switch, the batch, the failures |
| `prisma/migrations/20261223120000_farm_erasure` | columns, CHECKs, the exception in four triggers |
| `tests/guards/farm-erasure-registry-complete.test.ts` | nothing is unclassified |
| `docs/runbooks/farm-restore.md` | restoring, switching on, blocked farms |

## Decisions

- **Many short transactions.** `eraseAccount` is one, because a half-erased
  account is still visible. A deleted farm has been unreachable for a month, and
  its telemetry and audit trail are too large for one. `erasedAt`, written last,
  is the only claim that a farm is gone.
- **Raw SQL.** A model write through the client is audited, which would add
  entries to the trail being removed.
- **The order comes from the database's foreign keys**, so a new reference
  cannot make a hand-written order wrong.
- **The farm's audit chain goes whole.** Each farm has its own chain, so no
  other one changes. Four trigger functions allow a DELETE only in a transaction
  that names the farm, for a farm deleted 30 days ago whose erasure has begun,
  never for the request role. UPDATE is still refused. The 30 days are written
  in the function too, so an error in the code cannot shorten them.
- **Conversations stay for the other side.** The marketplace rows lose this
  farm's name, contact and description, and are deleted once both farms are
  gone. The text of a message already received stays, the rule account erasure
  follows.
- **Sessions are cleared, not deleted.** A missing session row reads as not
  revoked, and refresh tokens cascade from it, so deleting one would sign a
  person out of their other farms. A session opened by the farm's own identity
  provider is revoked and its row kept.
- **Moderation records stay** under their own six years.
- **Invoices are at Stripe only.** A live subscription blocks the erasure before
  anything is deleted.
- **Caches are left to expire.** Everything written to Redis per farm has a
  lifetime: list results up to a day, briefings and field risk 6 hours, AI
  answers an hour. The longest is 30 days, for a list's version number and for
  the embedding vector of a text, stored under a hash. Finished jobs are kept
  by count, not time; their payloads hold ids.
- **Backups.** A copy can outlive the erasure by up to 44 days, not 37: the
  dump's longest life is 30 + 7, the WAL archive's is 14 + 30. The notice states
  the longer. Uploaded files are in no backup.
- **The texts say "due to be erased"**, because the job is off until the owner
  has read its count.
