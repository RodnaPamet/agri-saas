/**
 * How long a nightly database dump is kept, in days — the number the privacy
 * notice states (`privacy.backupsBody`).
 *
 * The value is enforced OUTSIDE this repository's runtime: it is the 30-day
 * lifecycle rule on the dump bucket, described in `deploy/backup/agrent-db-backup`
 * and `docs/backup-restore.md`. Nothing in the application deletes a dump, so
 * this constant cannot enforce anything; it exists so the notice renders the
 * number from one place, and `privacy-notice-discloses-social` pins it to the
 * backup script's own statement of the lifecycle. Change the bucket rule and
 * this constant in the same diff.
 */
export const BACKUP_DUMP_RETENTION_DAYS = 30;
