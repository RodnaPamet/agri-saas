/**
 * Whether an account still owes an access key (#3463, owner 2026-12-08).
 *
 * Held only when BOTH are true: nothing has let it in (`accessGrantedAt` is
 * null — no key spent, no mechanisator invitation accepted, not here before
 * keys), and it is a MECHANISATOR on no farm.
 *
 * Owner ruling, 2026-12-08: a farm may invite any role, but only a
 * МЕХАНИЗАТОР gets in without a key — whoever else joins (an owner, an
 * admin, an editor…) brings a key of their own. The same holds however the
 * person joined, so SCIM, SSO and an admin adding someone all follow it.
 * The membership read covers those, which never pass through
 * `finalizeInviteRedemption`.
 *
 * ACTIVE only: a deactivated mechanisator lets nobody in.
 *
 * One read in the common case is NONE: a granted account returns before the
 * query. The membership read happens only for an ungranted one.
 *
 * P11.8 adds a third way in: `auth.open-registration`, below.
 */
import type { PrismaClient } from '@prisma/client';

type Reader = Pick<PrismaClient, 'tenantMembership' | 'user'>;

/**
 * P11.8 (#1202) — the national launch's registration switch.
 *
 * While `auth.open-registration` is ON, nobody is held: a new account is let in
 * AND `accessGrantedAt` is stamped, exactly as spending a key would. The stamp
 * is the owner's ruling (2026-12-21): a rollback closes the door to NEW
 * arrivals and must not re-lock anybody who joined while it was open. Without
 * it, a person who signed up an hour before a trip would be sent to
 * `/access-key` on their next token refresh, holding no key and having done
 * nothing wrong.
 *
 * Read with a NULL user on purpose: the flag is a statement about the
 * deployment, not about a person, and the person being asked about has not
 * been let in yet. A cohort on this row therefore answers OFF for everybody,
 * which is why the launch sets it with no cohorts.
 */
export const OPEN_REGISTRATION_FLAG = 'auth.open-registration';

export async function isAccessPending(
    db: Reader,
    userId: string,
    accessGrantedAt: Date | null | undefined,
): Promise<boolean> {
    if (accessGrantedAt != null) return false;
    const membership = await db.tenantMembership.findFirst({
        where: { userId, status: 'ACTIVE', role: 'MECHANISATOR' },
        select: { id: true },
    });
    if (membership != null) return false;

    // LAZY: `@/lib/feature-flags` pulls Redis and the Prisma singleton into the
    // graph, and `src/auth.ts` is imported by suites that mock those partially.
    // Only an ungranted, non-mechanisator account reaches this line.
    const { isFeatureEnabled } = await import('@/lib/feature-flags');
    if (!(await isFeatureEnabled(OPEN_REGISTRATION_FLAG, null))) return true;

    // Only a NULL column is stamped, so a concurrent key spend keeps its own
    // timestamp. A failed stamp still lets the person in for this token — the
    // next refresh asks again while the flag is on.
    try {
        await db.user.updateMany({
            where: { id: userId, accessGrantedAt: null },
            data: { accessGrantedAt: new Date() },
        });
    } catch {
        // see above
    }
    return false;
}
