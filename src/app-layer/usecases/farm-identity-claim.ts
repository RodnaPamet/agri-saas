/**
 * A farm that has no ЕИК submits one (#3844).
 *
 * The wizard promises it: «Можете да добавите ЕИК в настройките по всяко
 * време.» Until now a claim could only be made while the farm was created, so a
 * farm that skipped the number, or whose claim could not be written then, could
 * never be verified.
 *
 * It files the same PENDING claim as creation does, with the same refusals and
 * the same answer. Nothing here writes `FarmProfile.eik`: that stays the staff
 * review's act (`farm-identity-review.ts`).
 *
 * The answer is `pending_review` whoever else may hold the number. No other
 * farm's claim is read, so there is nothing to disclose; a collision is found
 * at review.
 */
import type { RequestContext } from '@/app-layer/types';
import { assertCanAdmin } from '@/app-layer/policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { codedConflict } from '@/lib/errors/types';
import { assertUsableEik } from '@/lib/farm-identity/eik-input';
import { hashForLookup } from '@/lib/security/encryption';

export async function submitFarmEik(
    ctx: RequestContext,
    input: { eik: string },
): Promise<{ identityVerification: 'pending_review' }> {
    assertCanAdmin(ctx);
    const eik = input.eik.trim();
    assertUsableEik(eik);

    await runInTenantContext(ctx, async (db) => {
        // Two admins, or one double tap: without the lock both would see no
        // claim, and one farm would stand in the review queue twice.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farm-eik:${ctx.tenantId}`}))`;
        const [claims, profile] = await Promise.all([
            db.farmIdentityClaim.count({ where: { tenantId: ctx.tenantId } }),
            db.farmProfile.findUnique({ where: { tenantId: ctx.tenantId }, select: { eik: true } }),
        ]);
        // Only for a farm that has none. A submitted or stored number is
        // changed by staff, whatever state its claim is in: one code for all of
        // them, because the state itself is on the farm profile.
        if (claims > 0 || profile?.eik) {
            throw codedConflict(
                'FARM_EIK_ALREADY_SUBMITTED',
                'This farm has already submitted its ЕИК.',
            );
        }
        await db.farmIdentityClaim.create({
            data: {
                tenantId: ctx.tenantId,
                eikHash: hashForLookup(eik, 'eik'),
                status: 'PENDING',
                claimedByUserId: ctx.userId,
            },
        });
    });
    return { identityVerification: 'pending_review' };
}
