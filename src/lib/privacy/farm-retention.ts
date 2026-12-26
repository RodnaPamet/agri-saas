/**
 * How long a deleted farm's records are kept before they are erased for good
 * (owner decision 2026-12-23): 30 days after `Tenant.deletedAt`, the window in
 * which a deletion made by mistake can still be put right.
 *
 * Its own module with no imports, because the privacy notice and the
 * farm-removal dialog (a client component) state the number and must not
 * restate it. The database holds the same 30 days as a FLOOR in
 * `farm_erasure_permits`; raising this constant needs nothing there, lowering
 * it needs a migration, and `farm-erasure-registry-complete` says so.
 */
export const FARM_RETENTION_DAYS = 30;

/**
 * How long the plant-protection diary outlives the farm, counted from the day
 * it was deleted (owner decision 2026-12-24), and how far back from that day it
 * reaches. The only one of the farm's own records that is kept; what is also
 * somebody else's is in `farm-erasure-registry.ts`.
 */
export const FARM_DIARY_RETENTION_YEARS = 3;

/**
 * The longest a copy can survive in the backups after the erasure. The nightly
 * dump lives 30 days and is recoverable for 7 more (37); the WAL archive
 * reaches back at most 14 days and its bucket keeps deleted objects for 30
 * more (44). The longer of the two is the true answer. Measured, not set, by
 * this repository: see docs/backup-restore.md.
 */
export const BACKUP_COPY_MAX_DAYS = 44;
