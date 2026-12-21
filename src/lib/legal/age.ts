/**
 * The minimum age, and whether a session still owes the declaration (OD33).
 *
 * Owner ruling 2026-12-21: the minimum age is 18, superseding OD20's 16+. The
 * mechanism is a DECLARATION — «Потвърждавам, че съм навършил 18 години» —
 * recorded with a timestamp on `User.ageConfirmedAt`. No date of birth is
 * collected: a birth date is personal data we would then hold for the life of
 * the account to answer a question the declaration already answers.
 *
 * ── two populations, two rules ──
 *
 * A NEW account always declares, whatever any flag says. Both ways in carry
 * the control: `POST /api/auth/register/start` refuses without it, and a
 * provider sign-in (Google, Apple, Entra) is held at `/accept-terms` by the
 * terms gate — whose route now refuses without it too. So no account created
 * after this shipped can reach the product undeclared.
 *
 * An EXISTING account (made before this shipped, so `ageConfirmedAt` NULL) is
 * asked ONCE, at `/confirm-age`, only while `auth.age-confirmation` is on for
 * that person. The flag is the owner's lever for when to start asking, and it
 * is resolved PER USER — so enabled with no cohorts asks everybody, enabled
 * with a cohort asks that cohort.
 *
 * ── fails OPEN on the flag, deliberately ──
 *
 * The terms and access holds fail closed on a read error, because a failure
 * there lets somebody in with no record. Here the population is accounts that
 * already accepted the terms and were let in; holding every one of them at a
 * declaration page because Redis or the flag table hiccupped at sign-in would
 * be an outage, not a control. A missed ask is asked again at the next sign-in.
 */
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';

export const MINIMUM_AGE = 18;

/** The flag gating the hold for EXISTING accounts. */
export const AGE_CONFIRMATION_FLAG = 'auth.age-confirmation';

/**
 * Whether this session must be held at `/confirm-age`.
 *
 * Zero work for a declared account: returns before any read. Only an
 * undeclared one resolves the flag — at sign-in and while pending, never on an
 * ordinary request (the `jwt` callback's steady state reads nothing).
 */
export async function isAgeConfirmationPending(
    userId: string,
    ageConfirmedAt: Date | null | undefined,
): Promise<boolean> {
    if (ageConfirmedAt != null) return false;
    try {
        return await isFeatureEnabled(AGE_CONFIRMATION_FLAG, userId);
    } catch (err) {
        logger.warn('age-confirmation.flag_unreadable', {
            component: 'auth',
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}
