/**
 * Is a member held out of a farm by its Entra group gate?
 *
 * The groups are known only at a Microsoft sign-in, so `entra-group-sync.ts`
 * stores the verdict on the membership and this reads it back. That is what
 * makes the gate cover every farm the person belongs to and every way they
 * sign in, phone included, without costing them their other farms.
 *
 * Readers: `resolveTenantContext` (every farm request), `applyMembershipClaims`
 * (what a token may name, so the Edge refuses the page), `verifyApiKey` (a key's
 * creator), and, through `withoutHeldFarms`, every organization read that lists
 * or aggregates farms.
 *
 * The verdict counts only while the farm still has the gate on with at least
 * one mapping, so switching the gate off lets everybody back in at once. OWNER
 * is never held: a wrong mapping must not lock a farm out of itself.
 */
import type { Prisma, Role } from '@prisma/client';

import prisma from '@/lib/prisma';
import { parseEntraConfig } from '@/app-layer/schemas/entra-provider.schemas';

export interface GateVerdictRow {
    tenantId: string;
    role: Role;
    entraGateDeniedAt: Date | null;
}

/**
 * The farms, of the memberships given, whose gate holds that member out.
 *
 * `db` is the caller's transaction when it has one, so a check made under a
 * lock reads on that connection rather than taking a second (#1191).
 */
export async function farmsHeldByEntraGate(
    rows: readonly GateVerdictRow[],
    db: Pick<Prisma.TransactionClient, 'tenantIdentityProvider'> = prisma,
): Promise<Set<string>> {
    const denied = rows.filter((r) => r.entraGateDeniedAt && r.role !== 'OWNER').map((r) => r.tenantId);
    // Nearly every request ends here, with no query.
    if (denied.length === 0) return new Set();

    const gated = await db.tenantIdentityProvider.findMany({
        where: {
            tenantId: { in: denied },
            type: 'ENTRA_ID',
            tenant: { entraGroupMappings: { some: {} } },
        },
        select: { tenantId: true, configJson: true },
    });
    return new Set(
        gated.filter((p) => parseEntraConfig(p.configJson)?.enforceGroupGate).map((p) => p.tenantId),
    );
}

/** The `select` that lets `withoutHeldFarms` answer for one person. */
export const gateVerdictOf = (userId: string) => ({
    where: { userId },
    select: { role: true, entraGateDeniedAt: true },
});

/**
 * An organization's farms, minus those whose gate holds this person out.
 *
 * Organization reads go through the org role rather than a farm request, so
 * nothing else asks the gate there. A farm the person has no membership of has
 * no verdict and stays: the org role is what grants it.
 */
export async function withoutHeldFarms<
    T extends { id: string; memberships: Omit<GateVerdictRow, 'tenantId'>[] },
>(
    farms: readonly T[],
    db?: Pick<Prisma.TransactionClient, 'tenantIdentityProvider'>,
): Promise<Omit<T, 'memberships'>[]> {
    const held = await farmsHeldByEntraGate(
        farms.flatMap((f) => f.memberships.map((m) => ({ ...m, tenantId: f.id }))),
        db,
    );
    return farms
        .filter((f) => !held.has(f.id))
        .map(({ memberships: _memberships, ...farm }) => farm);
}
