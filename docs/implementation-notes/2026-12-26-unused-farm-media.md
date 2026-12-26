# 2026-12-26 — Deleting public-page images nothing uses

**Commit:** `feat(farm-page): delete public-page images nothing uses, 30 days on` (Refs #3806)

## Design

Owner ruling 2026-12-26: an image no farm page uses is kept 30 days, then
deleted for good. Nothing listed or deleted such a file before.

```
farm-media-retention, daily 04:45 UTC
  1. used again?            unusedSince = NULL
     unused and undated?    unusedSince = now          (dry run too)
  2. count                  farm-media-retention.dry_run / .applied
  3. flag on only:
       per image, one transaction under the farm's storage lock:
         still unused, still past 30 days, not held?  status = DELETED + audit row
       then, outside any transaction:  bytes, then the row
```

"Used" is the farm's own `FarmBrand` (by the image's hash or its original's),
any published `PublicFarmProfile`, or any row naming the file by id. "Held" is
a page removed by a moderator or in an undecided notice, and a farm being
erased.

## Files

| File | Role |
|---|---|
| `src/app-layer/jobs/farm-media-retention.ts` | the job |
| `prisma/schema/files.prisma`, migration `20261226120000_…` | `FileRecord.unusedSince` |
| `src/app-layer/usecases/farm-brand-media.ts` | a save takes the lock and clears the date |
| `src/lib/public-profile/farm-media.ts` | `FARM_MEDIA_UNUSED_DAYS` |
| `src/lib/feature-flag-keys.ts` | `farms.unused-media-deletion` |

## Decisions

- **A column, not a date worked out from the audit trail.** The trail records
  that a brand changed, not which image left. No backfill: existing unused
  images get 30 days from the first run, the safe direction.
- **A dry run writes the date.** Otherwise the count the owner approves on
  would always be zero. It deletes nothing.
- **No bytes are ever shared.** Every upload has its own storage key, also for
  the same picture, so a row's bytes are its own. What IS shared is the hash:
  the public route serves the first copy it finds in any farm, so a copy whose
  hash is on any published page stays.
- **One lock for the save and the delete.** Without it a save could check an
  image, the job delete it, and the page then name a file that is gone. The lock
  is the storage quota's own, already "everything that decides about one farm's
  bytes".
- **Rows marked first, bytes after the commit, the row last.** A byte delete
  that fails leaves the row with the path, tried again the next night behind the
  others. The other order would leave bytes nobody can find. The 90-day purge of
  soft-deleted rows skips this domain, or it would delete such a row first.
- **An undecided notice holds the farm's images.** The moderator's copy stores
  the address of an image, not the image.

## Turning it on

1. The first count of due images can come 30 days after the first run. Read it:
   `sudo docker logs --since 26h agrent-worker 2>&1 | grep farm-media-retention.dry_run`
   (`due`, `dueBytes`, `dueFarms`, `held`, and `unused` for what is waiting).
2. The owner approves. `PUT /api/admin/feature-flags` with
   `{"key":"farms.unused-media-deletion","enabled":true,"cohorts":[]}`.
3. Remove the key from `DELIBERATELY_ROWLESS_FLAG_KEYS`.

At most 200 images go per night. Turning the flag off stops it at once; files
already marked stay marked and go when it is on again. Deleted images are in no
backup.
