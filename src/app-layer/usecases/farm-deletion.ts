import { ExchangeListingStatus, type Prisma } from '@prisma/client';

import { withdrawFarmPublicationOnTx } from './public-farm-profile';

/**
 * Deletes a farm, on the caller's transaction, and answers how many listings
 * left the market. One definition, because a deletion re-applied after a
 * restore (#4075) must leave what the first one did.
 *
 * ONE transaction with the farm's public page (owner ruling 2026-12-21):
 * `/f/{handle}` reads only the projection, which carries no tenant id and so
 * cannot know its farm was deleted. Withdrawn here, a deleted farm stops being
 * public at COMMIT; left alone, its page would outlive it. `unpublish: true`,
 * so a restored farm does not silently reappear: its owner publishes again
 * deliberately.
 *
 * The farm's ACTIVE listings leave the market the same way and for the same
 * reason: nobody is left to answer a buyer. WITHDRAWN, as a seller's own
 * withdrawal writes, and not `suppressedForDeletionAt`: that column belongs to
 * a PERSON leaving, and cancelling their deletion clears it.
 */
export async function deleteFarmOnTx(tx: Prisma.TransactionClient, tenantId: string, at: Date): Promise<number> {
    await tx.tenant.update({ where: { id: tenantId }, data: { deletedAt: at } });
    await withdrawFarmPublicationOnTx(tx, tenantId, { unpublish: true });
    const { count } = await tx.exchangeListing.updateMany({
        where: { sellerTenantId: tenantId, status: ExchangeListingStatus.ACTIVE },
        data: { status: ExchangeListingStatus.WITHDRAWN },
    });
    return count;
}
