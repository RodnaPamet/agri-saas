/**
 * How long copies of the database exist, in days. These are the numbers the
 * privacy notice states (`privacy.backupsBody`, `privacy.backupsErasure`).
 *
 * NOTHING IN THIS REPOSITORY CAN ENFORCE THESE. Every value is a GCS bucket
 * setting (lifecycle, soft-delete) or pgBackRest configuration, described in
 * `docs/backup-restore.md`; the bucket settings were last read from GCP on
 * 2026-12-22. If a bucket setting changes, this file and the notice are wrong
 * until somebody changes them. Nothing in the application deletes a backup,
 * so these constants enforce nothing: they
 * exist so the notice renders each number from one place, and
 * `privacy-notice-discloses-social` pins each one to the file that states it.
 * Change the configuration and the constant in the same diff.
 */

/** Nightly dump: the 30-day lifecycle rule on the dump bucket (`deploy/backup/agrent-db-backup`). */
export const BACKUP_DUMP_RETENTION_DAYS = 30;

/**
 * Dump bucket soft-delete: a dump the lifecycle rule deletes stays recoverable
 * for a further 7 days (604800 s, read from `gs://agrent-db-backups-hazel` on
 * 2026-12-22, effective 2026-10-25).
 */
export const BACKUP_DUMP_SOFT_DELETE_DAYS = 7;

/**
 * WAL archive: `repo1-retention-full=2` with a weekly full keeps two fulls and
 * the WAL to replay from the older, so the oldest archived data is up to 14
 * days old before pgBackRest expires it (`deploy/postgres/pgbackrest.conf`).
 */
export const BACKUP_PITR_WINDOW_MAX_DAYS = 14;

/**
 * WAL bucket soft-delete: an object pgBackRest expires stays recoverable for a
 * further 30 days (`deploy/postgres/pgbackrest.conf`). Deliberate: it is what
 * stops a compromised VM destroying the history.
 */
export const BACKUP_WAL_SOFT_DELETE_DAYS = 30;

/**
 * The longest any copy of a row can exist after it was deleted from the live
 * database: the longer of the two backup paths, each its retention plus its
 * bucket's soft-delete. Today the archive (14 + 30 = 44) is longer than the
 * dump (30 + 7 = 37).
 */
export const BACKUP_LONGEST_COPY_DAYS = Math.max(
    BACKUP_PITR_WINDOW_MAX_DAYS + BACKUP_WAL_SOFT_DELETE_DAYS,
    BACKUP_DUMP_RETENTION_DAYS + BACKUP_DUMP_SOFT_DELETE_DAYS,
);
