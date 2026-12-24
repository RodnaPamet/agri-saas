import { randomUUID } from 'crypto';

import type { PrismaClient } from '@prisma/client';

import { hashForLookup } from '@/lib/security/encryption';

/**
 * Give a test farm an ACTIVE OWNER who can answer for its public page, as
 * every real farm has (#3807). A person of their own, so a test's acting user
 * keeps whatever role that test gives them.
 */
export async function giveFarmAnOwner(
    db: Pick<PrismaClient, 'user' | 'tenantMembership'>,
    tenantId: string,
): Promise<string> {
    const id = `owner-${randomUUID()}`;
    const email = `${id}@example.test`;
    await db.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
    await db.tenantMembership.create({ data: { tenantId, userId: id, role: 'OWNER', status: 'ACTIVE' } });
    return id;
}
