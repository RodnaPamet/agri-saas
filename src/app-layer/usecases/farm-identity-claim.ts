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
 * the same answer, and corrects it while it is still waiting. Nothing here writes `FarmProfile.eik` or `.urn`: that stays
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
import { noteRegisteredCompanyOnClaim } from '@/app-layer/usecases/company-register';
import { tellSubmitterUrnReceived } from '@/app-layer/usecases/farm-claim-notices';
import { assertUsableEik } from '@/lib/farm-identity/eik-input';
import { usableUrn } from '@/lib/farm-identity/urn-input';
import { hashForLookup } from '@/lib/security/encryption';

type Farm = { tenantId: string; userId: string };

/**
 * File the farm's claim about one kind of number, or correct the one that is
 * still waiting. The caller holds that number's farm lock.
 *
 * Correcting is allowed because a wrong digit is only found when staff compare
 * the number, and they can neither read nor change what was submitted. Once
 * they have decided, the claim is theirs; `closed` says so, and it stays closed
 * until they reopen it.
 */
async function fileClaim(
    db: PrismaTx,
    { tenantId, userId }: Farm,
    kind: 'EIK' | 'URN',
    number: string,
): Promise<'filed' | 'unchanged' | 'closed'> {
    const eikHash = hashForLookup(number, kind === 'URN' ? 'urn' : 'eik');
    const held = await db.farmIdentityClaim.findFirst({
        where: { tenantId, kind },
        select: { id: true, status: true, eikHash: true },
    });
    if (!held) {
        await db.farmIdentityClaim.create({
            data: { tenantId, kind, eikHash, status: 'PENDING', claimedByUserId: userId },
        });
        return 'filed';
    }
    if (held.status !== 'PENDING') return 'closed';
    if (held.eikHash === eikHash) return 'unchanged';
    // Conditional: staff may decide it while this runs, and not every decision
    // takes the farm lock.
    const { count } = await db.farmIdentityClaim.updateMany({
        where: { id: held.id, tenantId, status: 'PENDING' },
        data: { eikHash, claimedByUserId: userId },
    });
    return count > 0 ? 'filed' : 'closed';
}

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
        const profile = await db.farmProfile.findUnique({ where: { tenantId: ctx.tenantId }, select: { eik: true } });
        // A stored or decided number is changed by staff, whatever state its
        // claim is in: one code for all of them, because the state itself is on
        // the farm profile.
        if (profile?.eik || (await fileClaim(db, ctx, 'EIK', eik)) === 'closed') {
            throw codedConflict(
                'FARM_EIK_ALREADY_SUBMITTED',
                'This farm has already submitted its ЕИК.',
            );
        }
        afterCommit('farm-eik.registered-name', () => noteRegisteredCompanyOnClaim({ tenantId: ctx.tenantId, eik }));
    });
    return { identityVerification: 'pending_review' };
}

/**
 * Everything that writes `FarmProfile.urn` or a УРН claim's number takes this
 * lock first: the submission, the profile form, the staff check and its
 * withdrawal. Without it a save already past its own check could overwrite the
 * number staff verified a moment ago.
 */
export async function lockFarmUrn(db: Pick<PrismaTx, '$executeRaw'>, tenantId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farm-urn:${tenantId}`}))`;
}

/**
 * File the farm's УРН claim, and ask its submitter for a document. The email
 * goes out after the commit, and not for the same number submitted twice.
 */
export async function fileUrnClaim(db: PrismaTx, farm: Farm, urn: string): Promise<'filed' | 'unchanged' | 'closed'> {
    await lockFarmUrn(db, farm.tenantId);
    const outcome = await fileClaim(db, farm, 'URN', urn);
    if (outcome === 'filed') afterCommit('farm-urn.received-email', () => tellSubmitterUrnReceived(farm));
    return outcome;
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
