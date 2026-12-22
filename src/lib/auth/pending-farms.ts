/**
 * Which farms does this CREDENTIAL still owe a second factor — asked live.
 *
 * `mfa-requirement.ts` answers from the database; this adds the two things a
 * credential brings: its claims (who, and which farms) and the direction to
 * fall when the database cannot answer.
 */
import { NO_FACTORS, resolveMfaRequirementsForTenants, type SessionFactors } from '@/lib/auth/mfa-requirement';
import { logger } from '@/lib/observability/logger';

/** The claims `pendingFarmsForClaims` reads, from a cookie or a bearer. */
interface MfaClaims {
    userId?: string;
    sub?: string;
    mfaPendingTenantIds?: string[];
    mfaFailClosed?: boolean;
}

/**
 * The farms a credential must still present a factor for, or `'refuse'` when
 * the check could not complete for a farm that asked to fail CLOSED.
 *
 * Asked LIVE by everything that turns one credential into another
 * (`/api/auth/token`, `native/complete`) and on every bearer request, because
 * the claim is computed at sign-in for the primary farm alone and cannot know
 * about a farm that turned MFA on since.
 *
 * `'unknown'` factors are not "none": the session's row could not be READ. That
 * is a check that did not complete, so it falls the same way as one.
 */
export async function pendingFarmsForClaims(
    claims: MfaClaims,
    factors: SessionFactors | 'unknown',
): Promise<string[] | 'refuse'> {
    const userId = claims.userId ?? claims.sub;
    if (!userId) return [];

    // Which farms comes from the database, not the claim (#3798).
    const verdict = await resolveMfaRequirementsForTenants({
        userId,
        factors: factors === 'unknown' ? NO_FACTORS : factors,
    });
    if (verdict.dependencyFailure || factors === 'unknown') {
        // Fail closed only where a farm asked for it; otherwise keep the claim
        // as minted, exactly as the cookie path does — refusing by default
        // would sign every phone out whenever the settings read hiccups.
        logger.warn('auth.mfa_check_failed', { component: 'auth' });
        return verdict.failClosed || claims.mfaFailClosed === true
            ? 'refuse'
            : (claims.mfaPendingTenantIds ?? []);
    }
    return verdict.pendingTenantIds;
}
