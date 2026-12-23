/**
 * The gate check reads every Entra provider row of the farms in question.
 *
 * A provider is unique by (farm, NAME), not by type, so one farm may hold two.
 * A read bounded by the number of farms could then return one farm's rows
 * twice and another farm's not at all, which lets a held member in.
 */
import { randomUUID } from 'node:crypto';

import { DB_AVAILABLE } from './db-helper';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const run = randomUUID().slice(0, 8);

async function gatedFarm(providers: number): Promise<string> {
    const { id } = await prisma.tenant.create({
        data: { name: 'Synthetic', slug: `eg2-${randomUUID().slice(0, 8)}` },
        select: { id: true },
    });
    for (let i = 0; i < providers; i += 1) {
        await prisma.tenantIdentityProvider.create({
            data: {
                tenantId: id,
                type: 'ENTRA_ID',
                name: `Entra ${run} ${i}`,
                isEnabled: true,
                configJson: {
                    aadTenantId: randomUUID(),
                    clientId: randomUUID(),
                    groupClaimMode: 'securityGroup',
                    enforceGroupGate: true,
                    allowedDomains: [],
                },
            },
        });
    }
    await prisma.tenantEntraGroupMapping.create({
        data: { tenantId: id, aadGroupId: randomUUID(), role: 'READER' },
    });
    return id;
}

describeFn('farmsHeldByEntraGate with two provider rows on one farm', () => {
    it('still holds the other farm', async () => {
        const [a, b] = [await gatedFarm(2), await gatedFarm(1)];
        const row = (tenantId: string) => ({ tenantId, role: 'EDITOR' as const, entraGateDeniedAt: new Date() });
        expect(await farmsHeldByEntraGate([row(a), row(b)])).toEqual(new Set([a, b]));
        // The control: a member with no stored refusal is held nowhere.
        expect(await farmsHeldByEntraGate([{ ...row(b), entraGateDeniedAt: null }])).toEqual(new Set());
    });
});
