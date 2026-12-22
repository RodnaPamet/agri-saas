/**
 * Does this membership owe a second factor — ONE producer for that answer.
 *
 * ## Why it is its own module
 *
 * The answer was computed inline in the NextAuth `jwt` callback and nowhere
 * else, which meant every other way a session can be minted silently decided
 * "no". `buildSessionClaims` — the function the native exchange, the Apple
 * route and every token refresh all go through, and whose own comment calls
 * it "the single producer" of claims — set `termsPending` and never
 * `mfaPending`. Both gates that read it (`middleware.ts` §4 and the tenant
 * context) test `=== true`, so an ABSENT claim passes. One producer for the
 * requirement, consulted by every mint path, is the shape that cannot drift
 * like that again.
 *
 * ## What it deliberately does NOT decide
 *
 * Whether a given token has SATISFIED the requirement. That is a different
 * question with a different answer per mint path, and conflating the two is
 * how a fix here turns into a lockout:
 *
 *   * `resolveMfaRequirement` says what the policy asks for, and nothing about
 *     what was presented. Sign-in paths use it before a session exists.
 *   * `resolveMfaRequirementsForTenants` also takes the SESSION's own record
 *     of the factors it presented (`UserSession.mfaEnrollmentIds` /
 *     `mfaByPasskey`, as `SessionFactors`) and answers which farms are still
 *     owed.
 *
 * The record is per session because the alternatives both answered about the
 * wrong thing. `UserMfaEnrollment.lastChallengeAt` is one value per person and
 * farm, so it says somebody presented the factor, not that this session did.
 * And a token's `iat` is not its sign-in time: NextAuth stamps a new one every
 * time it re-encodes a cookie, exactly as a refresh does for a bearer. The row
 * is the one thing a cookie, its re-mints, every refresh and the webview adopt
 * share. `lastChallengeAt` is still written, as history.
 */
import { prisma } from '@/lib/prisma';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';

/** The second factors ONE session has presented, read from its row. */
export interface SessionFactors {
    /** `UserMfaEnrollment` ids whose code this session accepted. */
    enrollmentIds: readonly string[];
    /** Signed in with a passkey, which covers every farm (#3478). */
    byPasskey: boolean;
}

/** A session with no row to read: nothing is recorded, so nothing is satisfied. */
export const NO_FACTORS: SessionFactors = { enrollmentIds: [], byPasskey: false };

export interface MfaRequirement {
    /** The tenant's policy obliges this user to present a second factor. */
    required: boolean;
    /** The tenant wants an unavailable MFA check to DENY rather than allow. */
    failClosed: boolean;
    /**
     * The check could not complete. With `failClosed` the caller must treat
     * the requirement as present; without it, as absent. Surfaced rather than
     * folded into `required` so a caller can log the difference between "this
     * user owes a code" and "we could not find out".
     */
    dependencyFailure: boolean;
    /**
     * The user has a VERIFIED authenticator for this tenant.
     *
     * Separate from `required` because the two combine into three states, not
     * two, and the third needs its own answer: a tenant on REQUIRED whose
     * user has never enrolled owes a factor that CANNOT be collected — there
     * is no shared secret to verify against. A challenge screen there would
     * ask for a code from an authenticator the person has not set up.
     *
     * The remedy is enrolment on the web, which is a different sentence from
     * "use another provider", so it needs a different code
     * (`MFA_ENROLLMENT_REQUIRED` rather than `MFA_REQUIRED`). Raised by
     * agrent-ios, who would otherwise have had to show the wrong one.
     */
    enrolled: boolean;
}

/** No tenant, no membership-scoped policy — MFA is enrolled per tenant. */
const NONE: MfaRequirement = {
    required: false,
    failClosed: false,
    dependencyFailure: false,
    enrolled: false,
};

/**
 * Resolve the requirement for one user in one tenant.
 *
 * Mirrors the sign-in path's rule exactly: REQUIRED always obliges a factor;
 * OPTIONAL obliges one only once the user has a VERIFIED enrollment, so
 * turning the policy on does not lock out people who have not set up an
 * authenticator yet.
 */
export async function resolveMfaRequirement(input: {
    userId: string;
    tenantId: string | null;
}): Promise<MfaRequirement> {
    if (!input.tenantId) return NONE;

    try {
        const settings = await prisma.tenantSecuritySettings.findUnique({
            where: { tenantId: input.tenantId },
            select: { mfaPolicy: true, mfaFailClosed: true },
        });
        const failClosed = settings?.mfaFailClosed ?? false;
        const policy = settings?.mfaPolicy ?? 'DISABLED';

        if (policy === 'DISABLED') {
            // No enrolment read: nothing downstream can act on it, and this
            // is the common path for every farm that has not turned MFA on.
            return { required: false, failClosed, dependencyFailure: false, enrolled: false };
        }

        const enrollment = await prisma.userMfaEnrollment.findUnique({
            where: {
                userId_tenantId_type: {
                    userId: input.userId,
                    tenantId: input.tenantId,
                    type: 'TOTP',
                },
            },
            select: { isVerified: true },
        });
        const enrolled = enrollment?.isVerified === true;

        // REQUIRED always obliges a factor, enrolled or not — the caller
        // decides whether that means "present a code" or "go and enrol".
        // OPTIONAL obliges one only once a verified authenticator exists, so
        // turning the policy on does not lock out people who have not set one
        // up yet.
        return {
            required: policy === 'REQUIRED' || enrolled,
            failClosed,
            dependencyFailure: false,
            enrolled,
        };
    } catch {
        // The caller decides. `failClosed` is unknown here because reading it
        // is what failed, so report the failure and let the caller apply its
        // own default — the sign-in path holds the session, and a route that
        // cannot verify refuses.
        return { required: false, failClosed: false, dependencyFailure: true, enrolled: false };
    }
}

/**
 * The same question for MANY tenants, in two queries rather than 2N.
 *
 * The policy is per farm, but `mfaPending` was one boolean computed against
 * the session's PRIMARY tenant — so a member of farm A (MFA off, primary) and
 * farm B (REQUIRED) carried "nothing owed" and reached B without B's factor.
 * Answering per tenant is what closes that, and answering it per tenant
 * one-at-a-time would put a query per membership on every claim mint.
 *
 * Returns the tenant IDs that owe a factor this SESSION has not presented. A
 * farm is satisfied by its own verified enrolment being on the session's list,
 * so an enrolment that was removed and set up again is owed again.
 *
 * WHICH farms is read from the database (#3798), not from the credential's
 * `memberships` claim: that list stops at `MAX_JWT_MEMBERSHIPS`, and it still
 * names a farm the person has since left. The membership test is a filter on
 * the settings read, so it costs no extra statement; a person whose farms have
 * no settings row, or MFA off, pays exactly that one read.
 *
 * `owingSlug` is the slug of the first farm owed, for the code page a person
 * path is sent to. It is read only while something is owed.
 */
export async function resolveMfaRequirementsForTenants(input: {
    userId: string;
    factors: SessionFactors;
}): Promise<{
    pendingTenantIds: string[];
    owingSlug: string | null;
    failClosed: boolean;
    dependencyFailure: boolean;
}> {
    if (input.factors.byPasskey) {
        return { pendingTenantIds: [], owingSlug: null, failClosed: false, dependencyFailure: false };
    }

    try {
        const settings = await prisma.tenantSecuritySettings.findMany({
            where: {
                tenant: {
                    deletedAt: null,
                    memberships: { some: { userId: input.userId, status: 'ACTIVE' } },
                },
            },
            select: { tenantId: true, mfaPolicy: true, mfaFailClosed: true },
            orderBy: { tenantId: 'asc' },
        });

        // Only these can oblige anything, so only these need an enrolment read.
        // Every farm with MFA off — the common case — costs nothing here.
        const governed = settings.filter(
            (s) => s.mfaPolicy === 'REQUIRED' || s.mfaPolicy === 'OPTIONAL',
        );
        const failClosed = settings.some((s) => s.mfaFailClosed);
        if (governed.length === 0) {
            return { pendingTenantIds: [], owingSlug: null, failClosed, dependencyFailure: false };
        }

        const enrollments = await prisma.userMfaEnrollment.findMany({
            where: {
                userId: input.userId,
                tenantId: { in: governed.map((s) => s.tenantId) },
                type: 'TOTP',
            },
            select: { id: true, tenantId: true, isVerified: true },
        });
        const byTenant = new Map(enrollments.map((e) => [e.tenantId, e]));

        const owed: string[] = [];
        for (const s of governed) {
            const enrollment = byTenant.get(s.tenantId);
            const enrolled = enrollment?.isVerified === true;
            // REQUIRED obliges a factor enrolled or not — an un-enrolled member
            // of a REQUIRED farm is held, and the enrolment page is on
            // `isMfaAllowedPath` so they can get out. OPTIONAL obliges one only
            // once a verified authenticator exists, so turning the policy on
            // does not lock out people who have not set one up.
            const required = s.mfaPolicy === 'REQUIRED' || enrolled;
            if (!required) continue;

            const satisfied =
                enrollment !== undefined &&
                enrolled &&
                input.factors.enrollmentIds.includes(enrollment.id);

            if (!satisfied) owed.push(s.tenantId);
        }
        if (owed.length === 0) {
            return { pendingTenantIds: [], owingSlug: null, failClosed, dependencyFailure: false };
        }

        // A farm the Entra group gate holds this person out of is refused on
        // every request already, and its code page is one they cannot reach.
        // Owing a code there would only hold them off their own account
        // pages, so it is left off. The list is rebuilt every pass, so a gate
        // switched off counts again on the next one.
        const denied = await prisma.tenantMembership.findMany({
            where: { userId: input.userId, tenantId: { in: owed }, entraGateDeniedAt: { not: null } },
            select: { tenantId: true, role: true, entraGateDeniedAt: true },
        });
        const held = denied.length > 0 ? await farmsHeldByEntraGate(denied) : new Set<string>();
        const pendingTenantIds = owed.filter((id) => !held.has(id));

        const owing = pendingTenantIds.length > 0
            ? await prisma.tenant.findUnique({ where: { id: pendingTenantIds[0] }, select: { slug: true } })
            : null;

        return { pendingTenantIds, owingSlug: owing?.slug ?? null, failClosed, dependencyFailure: false };
    } catch {
        // The caller decides which way this falls, exactly as the single-tenant
        // resolver does: a settings read that fails is "we could not find out",
        // not "nothing is owed".
        return { pendingTenantIds: [], owingSlug: null, failClosed: false, dependencyFailure: true };
    }
}
