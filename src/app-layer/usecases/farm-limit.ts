/**
 * How many farms one person may actively OWN.
 *
 * A person may hold several farms, so this is not a one-farm rule. It is a
 * ceiling, because several allowances are counted per FARM (AI tokens, stored
 * bytes, invites once) and creating a farm is free: without a bound on farms
 * those allowances have no bound per person either.
 *
 * Only farms owned NOW count: a farm that was removed, or one handed to another
 * owner, frees its place. Farms somebody else granted ownership of do count,
 * which can stop a person creating one more and never takes one away.
 *
 * The platform console (`/api/admin/tenants`) is deliberately not bound by it.
 * That is an operator creating a farm on somebody's behalf, and it is the way
 * past the ceiling for a real customer with more farms than this.
 */
import type { Prisma } from '@prisma/client';

import { env } from '@/env';
import { codedForbidden } from '@/lib/errors/types';

export const DEFAULT_MAX_FARMS_PER_PERSON = 10;

/** The ceiling in force, env override first. */
export function maxFarmsPerPerson(): number {
    const configured = env.MAX_FARMS_PER_PERSON;
    // The zod schema refuses a non-positive value, but only where it runs; an
    // unusable number must fall back to the bound rather than remove it.
    return typeof configured === 'number' && Number.isInteger(configured) && configured > 0
        ? configured
        : DEFAULT_MAX_FARMS_PER_PERSON;
}

/**
 * Refuse a creation that would take the person past the ceiling.
 *
 * Call it INSIDE the transaction that writes the OWNER membership, before that
 * write. The lock is per person and lasts until the transaction ends, so two
 * creations started together are counted one after the other instead of both
 * reading the same number.
 */
export async function assertFarmCapacityOnTx(
    tx: Prisma.TransactionClient,
    userId: string,
): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farm-owner:${userId}`}))`;
    const max = maxFarmsPerPerson();
    const owned = await tx.tenantMembership.count({
        where: { userId, role: 'OWNER', status: 'ACTIVE', tenant: { deletedAt: null } },
    });
    if (owned >= max) {
        throw codedForbidden(
            'FARM_LIMIT_REACHED',
            'You already own the maximum number of farms.',
            { max },
        );
    }
}
