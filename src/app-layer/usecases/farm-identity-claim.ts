/**
 * A farm that has no verified number submits one: its ЕИК (#3844) or its УРН
 * (OD76, #3862).
 *
 * The wizard promises it: «Можете да добавите ЕИК в настройките по всяко
 * време.» Until now a claim could only be made while the farm was created, so a
 * farm that skipped the number, or whose claim could not be written then, could
 * never be verified.
 *
 * It files the same PENDING claim as creation does, with the same refusals and
 * the same answer. Nothing here writes `FarmProfile.eik` or `.urn`: that stays
 * the staff review's act (`farm-identity-review.ts`).
 *
 * The two numbers are two claims that know nothing of each other. A farm whose
 * ЕИК waits or was disputed may still submit its УРН, and the other way round;
 * either one verified makes the farm verified.
 *
 * The answer is `pending_review` whoever else may hold the number. No other
 * farm's claim is read, so there is nothing to disclose; a collision is found
 * at review.
 */
import type { RequestContext } from '@/app-layer/types';
import { assertCanAdmin } from '@/app-layer/policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedConflict } from '@/lib/errors/types';
import { afterCommit } from '@/lib/db/after-commit';
import { tellSubmitterUrnReceived } from '@/app-layer/usecases/farm-claim-notices';
import { assertUsableEik } from '@/lib/farm-identity/eik-input';
import { usableUrn } from '@/lib/farm-identity/urn-input';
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
            db.farmIdentityClaim.count({ where: { tenantId: ctx.tenantId, kind: 'EIK' } }),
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

/**
 * Everything that writes `FarmProfile.urn` or a УРН claim takes this lock
 * first: the submission, the profile form and the staff check. Without it a
 * save already past its own check could overwrite the number staff verified a
 * moment ago.
 */
export async function lockFarmUrn(db: Pick<PrismaTx, '$executeRaw'>, tenantId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farm-urn:${tenantId}`}))`;
}

/**
 * File the farm's УРН claim, or correct the one that is still waiting.
 *
 * Correcting is allowed because there is no checksum: a wrong digit is only
 * found when staff compare it with the document, and they can neither read nor
 * change what was submitted. Once they have decided, the claim is theirs;
 * `closed` says so, and it stays closed until they reopen it.
 *
 * The email that asks for the document goes out after the commit, and not for
 * the same number submitted twice.
 */
export async function fileUrnClaim(
    db: PrismaTx,
    farm: { tenantId: string; userId: string },
    urn: string,
): Promise<'filed' | 'closed'> {
    const { tenantId, userId } = farm;
    await lockFarmUrn(db, tenantId);
    const eikHash = hashForLookup(urn, 'urn');
    const held = await db.farmIdentityClaim.findFirst({
        where: { tenantId, kind: 'URN' },
        select: { id: true, status: true, eikHash: true },
    });
    if (held && held.status !== 'PENDING') return 'closed';
    if (held?.eikHash === eikHash) return 'filed';
    if (held) {
        // Conditional: staff may dispute it while this runs, and a dispute
        // takes no farm lock.
        const { count } = await db.farmIdentityClaim.updateMany({
            where: { id: held.id, tenantId, status: 'PENDING' },
            data: { eikHash, claimedByUserId: userId },
        });
        if (count === 0) return 'closed';
    } else {
        await db.farmIdentityClaim.create({
            data: { tenantId, kind: 'URN', eikHash, status: 'PENDING', claimedByUserId: userId },
        });
    }
    afterCommit('farm-urn.received-email', () => tellSubmitterUrnReceived(farm));
    return 'filed';
}

export async function submitFarmUrn(
    ctx: RequestContext,
    input: { urn: string },
): Promise<{ identityVerification: 'pending_review' }> {
    assertCanAdmin(ctx);
    const urn = usableUrn(input.urn);

    const outcome = await runInTenantContext(ctx, (db) => fileUrnClaim(db, ctx, urn));
    if (outcome === 'closed') {
        // One code for verified and disputed, as for the ЕИК: which of the two
        // it is stands on the farm profile.
        throw codedConflict('FARM_URN_ALREADY_SUBMITTED', 'This farm has already submitted its УРН.');
    }
    return { identityVerification: 'pending_review' };
}
