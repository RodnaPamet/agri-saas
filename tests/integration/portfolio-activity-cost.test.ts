/**
 * What an organisation is told its farms spent counts one bag once.
 *
 * Buying stock turns money into goods; using it is the cost. A delivery with a
 * price writes a priced RECEIPT, and the spraying that empties the lot a priced
 * CONSUMPTION, so a sum over every movement charged the farm twice.
 */
import { randomUUID } from 'node:crypto';
import { MembershipStatus, Role } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import type { OrgContext } from '@/app-layer/types';
import { getPortfolioGrainSummary } from '@/app-layer/usecases/portfolio-grain';
import { receiveDelivery } from '@/app-layer/usecases/stock-receipt';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const run = randomUUID().slice(0, 8);

describeFn('the activity cost of a farm in the organisation view', () => {
    it('is what was used, not what was bought and then used', async () => {
        const org = await prisma.organization.create({ data: { name: `Org ${run}`, slug: `pac-${run}` } });
        const tenant = await prisma.tenant.create({
            data: { name: `Farm ${run}`, slug: `pac-farm-${run}`, organizationId: org.id },
        });
        const user = await prisma.user.create({ data: { email: `pac-${run}@example.test` } });
        await prisma.tenantMembership.create({
            data: { tenantId: tenant.id, userId: user.id, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        const kg = await prisma.unit.upsert({
            where: { key: 'kg' }, update: {}, create: { key: 'kg', symbol: 'kg', name: 'Kilogram', measure: 'WEIGHT' },
        });
        const farm = makeRequestContext(Role.OWNER, { userId: user.id, tenantId: tenant.id, tenantSlug: tenant.slug });
        const orgCtx: OrgContext = {
            requestId: `req-${run}`,
            userId: user.id,
            organizationId: org.id,
            orgSlug: org.slug,
            orgRole: 'ORG_ADMIN',
            permissions: {
                canViewPortfolio: true, canDrillDown: true, canExportReports: true,
                canManageTenants: true, canManageMembers: true, canConfigureDashboard: true,
            },
        };
        const spent = async () => {
            const [row] = (await getPortfolioGrainSummary(orgCtx)).perTenant;
            return { cost: row.totalActivityCost, currencies: row.costCurrencies };
        };
        expect(await spent()).toEqual({ cost: 0, currencies: [] });

        const { lot } = await receiveDelivery(farm, {
            newItem: { name: `Синтетичен тор ${run}`, category: 'FERTILIZER', defaultUnitId: kg.id },
            quantity: 100, unitCostAmount: 1,
        });
        expect(await spent()).toEqual({ cost: 0, currencies: [] });

        await runInTenantContext(farm, (db) => appendStockTransaction(db, farm, {
            lotId: lot.id, type: 'CONSUMPTION', quantityDelta: -100, unitId: kg.id, costAmount: 100, costCurrency: 'EUR',
        }));
        expect(await spent()).toEqual({ cost: 100, currencies: ['EUR'] });

        // A price typed after the work reaches the work here as it does in
        // «Калкулатор»: both read the use at the lot's price of today.
        await prisma.inventoryLot.update({ where: { id: lot.id }, data: { unitCostAmount: 1.5 } });
        expect(await spent()).toEqual({ cost: 150, currencies: ['EUR'] });
    });
});
