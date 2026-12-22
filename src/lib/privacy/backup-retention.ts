/**
 * How long copies of the database exist, in days. These are the numbers the
 * privacy notice states (`privacy.backupsBody`, `privacy.backupsErasure`).
 *
 * Every value is enforced OUTSIDE this repository's runtime, by bucket and
 * pgBackRest configuration described in `docs/backup-restore.md`. Nothing in
 * the application deletes a backup, so these constants enforce nothing: they
 * exist so the notice renders each number from one place, and
 * `privacy-notice-discloses-social` pins each one to the file that states it.
 * Change the configuration and the constant in the same diff.
 */

/** Nightly dump: the 30-day lifecycle rule on the dump bucket (`deploy/backup/agrent-db-backup`). */
export const BACKUP_DUMP_RETENTION_DAYS = 30;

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
 * database: the WAL archive window plus its soft-delete. The nightly dump
 * (30 days) is shorter UNLESS its bucket also has a soft-delete of more than
 * 14 days. That bucket's soft-delete is not recorded in this repository; if it
 * is ever measured, add it here and take the larger of the two.
 */
export const BACKUP_LONGEST_COPY_DAYS = Math.max(
    BACKUP_PITR_WINDOW_MAX_DAYS + BACKUP_WAL_SOFT_DELETE_DAYS,
    BACKUP_DUMP_RETENTION_DAYS,
);
