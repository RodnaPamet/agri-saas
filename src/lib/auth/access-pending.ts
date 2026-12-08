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
 */
import type { PrismaClient } from '@prisma/client';

type Reader = Pick<PrismaClient, 'tenantMembership'>;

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
    return membership == null;
}
