/**
 * Retention periods for personal data that is not a farm record (owner
 * rulings 2026-12-22). The ONE place these numbers live: the
 * `personal-data-retention` sweep reads them, `docs/compliance/records-of-
 * processing.md` and ADR 0002 record them, and the privacy notice will
 * interpolate them rather than restate them.
 *
 * Pure constants with no imports, so a server page can render them without
 * pulling in a job.
 */

/**
 * A sign-in session row (IP address, user agent, last activity) is deleted
 * this many days after the session ENDED — revoked, or expired. A live
 * session is never deleted, whatever its age, and neither is an unrevoked one
 * while a phone still receives notifications through it.
 *
 * It must stay LONGER than the longest token or session window (30 days: the
 * native refresh token and the tenant's session cap). The per-request session
 * check accepts a token whose row is missing, so deleting a row while a token
 * naming it could still be presented would make that token valid again.
 * `tests/unit/personal-data-retention-periods.test.ts` holds the bound.
 */
export const SESSION_RETENTION_DAYS = 90;

/**
 * A copy of an outbound e-mail (`NotificationOutbox`: address, subject, body)
 * is deleted this many days after it was sent or finally failed. A row still
 * waiting to be sent is never deleted.
 */
export const EMAIL_COPY_RETENTION_DAYS = 90;

/**
 * An AI usage record (`AiUsageEvent`) loses the person's id this many months
 * after it was written. The token and cost totals stay, for the farm's AI
 * budget history.
 */
export const AI_USAGE_PERSON_LINK_MONTHS = 12;
