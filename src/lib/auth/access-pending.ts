/**
 * Whether an account still owes an access key (#3463, owner 2026-12-08).
 *
 * Held only when BOTH are true: nothing has let it in (`accessGrantedAt` is
 * null — no key spent, no invitation accepted, not here before keys), and it
 * belongs to no farm.
 *
 * The second half is the owner's "invitees are not asked", applied to every
 * way somebody joins a farm rather than only the emailed invitation: SCIM and
 * SSO provisioning, the platform bootstrap, a farm the seed or a test fixture
 * made with an owner. Each of those is an organisation letting the person in,
 * and none of them passes through `finalizeInviteRedemption`. A held account
 * cannot make a farm of its own — `POST /api/me/farms` is behind the hold —
 * so a membership always means somebody else let it in.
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
        where: { userId, status: 'ACTIVE' },
        select: { id: true },
    });
    return membership == null;
}
