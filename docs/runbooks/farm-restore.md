# Runbook: restore a deleted farm, and the 30-day erasure

A deleted farm is kept for **30 days** (`FARM_RETENTION_DAYS`) and is then
erased for good by the daily job `farm-erasure-sweep` (04:50 UTC), once the
flag `farms.erasure-sweep` is on. Until then nothing is erased, and the job
only counts.

## Restore a farm deleted by mistake

Nothing in the application clears `Tenant.deletedAt`: there is no button and no
route. It is an operator step, done on the owner's word.

It works only while the erasure has not begun. Past that point part of the farm
is already gone, and the database refuses the restore
(`Tenant_erasure_requires_deletion`).

As the database owner role on the VM, look first, by id or by slug:

```sql
SELECT "id", "slug", "deletedAt", "erasureStartedAt", "erasedAt"
  FROM "Tenant" WHERE "slug" = '<slug>';
```

If `erasureStartedAt` is empty:

```sql
UPDATE "Tenant" SET "deletedAt" = NULL, "updatedAt" = now()
 WHERE "id" = '<id>' AND "erasureStartedAt" IS NULL;
```

Expect `UPDATE 1`. `UPDATE 0` means the erasure has begun or the id is wrong.

Then:

- **The members** see the farm again after they sign in anew. The list of farms
  is in their session, which was made while the farm was hidden.
- **The public page stays down.** Deleting the farm withdrew it. The farm's
  owner publishes it again from the public-profile screen.
- **The listings stay withdrawn.** Deleting the farm set every ACTIVE «Борса»
  listing to `WITHDRAWN`, which is final. The seller posts them again.
  Conversations need nothing: they take messages again at once.
- **The slug and the organisation** are unchanged, since deletion touches
  neither.
- Write down who asked and when. This step leaves no entry in the audit log.

If the 30 days are close, turn the flag off first. That stops the next run, not
one already going.

After the erasure the only way back is a database backup, restored somewhere
else and copied by hand. Copies last up to 44 days (`BACKUP_COPY_MAX_DAYS`),
but not the farm's files, which are in no backup.

## Turn the erasure on

1. **Read the dry run.** Each morning the worker logs one line with counts only:

   ```bash
   sudo docker logs --since 26h agrent-worker 2>&1 | grep farm-erasure-sweep.dry_run
   ```

   `due` is the number of farms deleted more than 30 days ago.
   `heldBySubscription` is how many of those would be held back.
2. **Name them.** The log does not. Check that each one is meant to go:

   ```sql
   SELECT "id", "slug", "deletedAt" FROM "Tenant"
    WHERE "deletedAt" <= (now() AT TIME ZONE 'UTC') - INTERVAL '30 days' AND "erasedAt" IS NULL
    ORDER BY "deletedAt";
   ```

   Farms deleted before this feature shipped are included: their 30 days
   have already passed, so they go in the first runs.
3. **Turn it on, with NO cohorts** (a job carries no user, so a cohort means off):

   ```
   api PUT /api/admin/feature-flags '{"key":"farms.erasure-sweep","enabled":true,"cohorts":[]}'
   ```

4. In the next change, delete the key from `DELIBERATELY_ROWLESS_FLAG_KEYS`.

At most five farms go per night. Each one leaves `farm-erasure-sweep.erased` in
the worker log and a `FARM_ERASED` entry in the platform audit chain, with the
id and counts.

## A farm that is not erased

The reason is on its row, and the job tries again the next night, after the
farms that have failed fewer times:

```sql
SELECT "id", "erasureAttempts", "erasureLastAttemptAt", "erasureBlockedReason"
  FROM "Tenant" WHERE "erasureBlockedReason" IS NOT NULL;
```

| reason | what to do |
|---|---|
| `ACTIVE_SUBSCRIPTION` | Cancel the subscription at Stripe. Its webhook updates the farm's billing row. Nothing has been erased yet |
| `STORAGE_DELETE_FAILED` | A stored file could not be deleted. Its row is kept so that it is found again. Check the storage volume |
| `ROWS_REMAIN` | Something was still writing for this farm. It usually passes by the next night |
| `UNEXPECTED_ERROR` | See `farm-erasure-sweep.blocked` in the worker log for the error's kind and code |
