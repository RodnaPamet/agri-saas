/**
 * How long a person has to change their mind after asking to be deleted.
 * Owner ruling: 30 days.
 *
 * Its own module, with no imports, because a CLIENT component needs it too
 * (`/login`'s notice bounds a date taken from the URL by it), and the erasure
 * usecase that owns the sweep imports Prisma. `account-erasure.ts` re-exports
 * it, so the sweep and every reader still share one number.
 */
export const DELETION_GRACE_DAYS = 30;
