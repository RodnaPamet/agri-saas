/**
 * The `Organization` row as the meeting point of two writes that must not miss
 * each other (#3924): a farm being created under an organisation, and a change
 * of who its ORG_ADMINs are. Each one places people in farms from a list the
 * other is changing.
 *
 * Creating the farm already takes a KEY SHARE lock on the row, through
 * `Tenant.organizationId`. So a role change that takes it FOR UPDATE waits for
 * a farm being created and then sees it, and a farm begun meanwhile waits for
 * the role change and then sees the new admins.
 *
 * **After `User`, never before** (`user-row-lock.ts`): the account erasure
 * holds the person first, and its entry in the organisation's log then takes
 * KEY SHARE here.
 */
import type { Prisma } from '@prisma/client';

type RawTx = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** For the side that changes the organisation's admins. */
export async function lockOrgRow(tx: RawTx, organizationId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
}

/** For the side that reads them: waits for a change under way, blocks no reader. */
export async function shareLockOrgRow(tx: RawTx, organizationId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR KEY SHARE`;
}
