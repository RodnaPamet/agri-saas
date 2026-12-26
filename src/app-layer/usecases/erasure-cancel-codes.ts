/**
 * The farms whose code a SUSPENDED person must present before
 * `/suspended` can stop their own erasure.
 *
 * `DELETE /api/account/deletion` admits a suspended caller, but not one
 * whose session still owes a farm's second factor: the Edge and
 * `getUserCtx` refuse with `MFA_REQUIRED`. The farm's code page cannot help,
 * because the tenant layout sends a suspended person to `/suspended` first.
 * So `/suspended` asks for the code itself, through the farm's existing
 * `challenge/verify` (which resolves the session with a bare `auth()` and so
 * admits a suspended person). The cancel is NOT exempted from the factor.
 *
 * `canPresent` is false where the farm requires a code and the person never
 * set one up: enrolling needs a farm context a suspended person cannot get,
 * so the page names a contact instead of offering a field that cannot work.
 *
 * Reads the SESSION ROW's factors, as the gate does, so a code already
 * presented in this session is not asked for again.
 */
import prisma from '@/lib/prisma';
import { owedForSession } from '@/lib/auth/mfa-requirement';

export interface FarmOwingCode {
    readonly tenantId: string;
    readonly slug: string;
    readonly name: string;
    readonly canPresent: boolean;
}

export async function listFarmsOwingCodeToCancel(input: {
    userId: string;
    userSessionId: string | undefined;
}): Promise<FarmOwingCode[]> {
    const owed = await owedForSession(input);
    const tenantIds = owed.pendingTenantIds;
    if (tenantIds.length === 0) return [];

    const [tenants, enrolments] = await Promise.all([
        prisma.tenant.findMany({
            where: { id: { in: [...tenantIds] } },
            select: { id: true, slug: true, name: true },
            take: tenantIds.length,
        }),
        prisma.userMfaEnrollment.findMany({
            where: { userId: input.userId, tenantId: { in: [...tenantIds] }, type: 'TOTP', isVerified: true },
            select: { tenantId: true },
            take: tenantIds.length,
        }),
    ]);
    const enrolled = new Set(enrolments.map((e) => e.tenantId));
    const byId = new Map(tenants.map((t) => [t.id, t]));

    // In the gate's order, so "one after another" follows the farm the Edge
    // names first.
    return tenantIds.flatMap((id) => {
        const t = byId.get(id);
        return t ? [{ tenantId: t.id, slug: t.slug, name: t.name, canPresent: enrolled.has(id) }] : [];
    });
}
