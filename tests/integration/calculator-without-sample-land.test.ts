/**
 * The sample farm is not added to a real one (#4082). A farm that tried the
 * sample data and then drew its own field read the sample harvest as the net
 * worth of its own wheat.
 */
import { randomUUID } from 'crypto';
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

import { getGrainNetWorth } from '@/app-layer/usecases/grain-net-worth';
import { loadSampleData } from '@/app-layer/usecases/sample-data';
import { getStockUseCost } from '@/app-layer/usecases/stock-use-cost';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { runInTenantContext } from '@/lib/db-context';
import { hashForLookup } from '@/lib/security/encryption';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

async function farm() {
    const slug = `calc-sample-${randomUUID().slice(0, 8)}`;
    const email = `${slug}@example.test`;
    const userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    const tenantId = (await prisma.tenant.create({ data: { name: slug, slug } })).id;
    await prisma.tenantMembership.create({ data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    const ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: slug });
    await loadSampleData(ctx);
    const wheat = async () => (await getGrainNetWorth(ctx)).rows.find((row) => row.commodity === 'wheat')!;
    return { ctx, tenantId, userId, wheat };
}

afterAll(() => prisma.$disconnect());

describeFn('the calculator and the sample farm', () => {
    it('shows the sample while there is nothing else, and only the own land after', async () => {
        const { tenantId, wheat } = await farm();
        const sample = await wheat();
        expect(sample.standingCropExpectedKg).toBeGreaterThan(15_000);
        expect(sample.occupiedAreaHa).toBeCloseTo(sample.standingCropAreaHa, 1);

        const block = await prisma.location.create({ data: { tenantId, name: 'Мой блок' } });
        await prisma.parcel.create({ data: { tenantId, locationId: block.id, name: 'Мое поле', areaHa: 32, cropType: 'Wheat' } });
        expect(await wheat()).toMatchObject({ occupiedAreaHa: 32, standingCropAreaHa: 0, standingCropExpectedKg: 0, grainOnHandTonnes: 0 });
    });

    it('leaves out what was used on a sample field, also once it is cleared', async () => {
        const { ctx, tenantId, userId } = await farm();
        const field = await prisma.parcel.findFirstOrThrow({ where: { tenantId, isSampleData: true, cropType: 'Wheat' } });
        const unitId = await catalogUnitId(prisma, 'l');
        const item = await prisma.item.create({ data: { tenantId, name: 'Препарат А', category: 'PESTICIDE', defaultUnitId: unitId } });
        const lot = await prisma.inventoryLot.create({ data: { tenantId, itemId: item.id, lotCode: 'A-1', unitId, unitCostAmount: 10, unitCostCurrency: 'EUR' } });
        const task = await prisma.task.create({ data: { tenantId, title: 'Пръскане', createdByUserId: userId } });
        const line = await prisma.operationParcel.create({ data: { tenantId, taskId: task.id, parcelId: field.id } });
        const entry = await prisma.logEntry.create({
            data: { tenantId, type: 'INPUT_APPLICATION', status: 'DONE', occurredAt: new Date(), title: 'Пръскане', createdByUserId: userId, operationParcelId: line.id },
        });
        await runInTenantContext(ctx, async (db) => {
            await appendStockTransaction(db, ctx, { lotId: lot.id, type: 'RECEIPT', quantityDelta: 100, unitId });
            await appendStockTransaction(db, ctx, { lotId: lot.id, type: 'CONSUMPTION', quantityDelta: -5, unitId, logEntryId: entry.id });
        });
        const used = async (withoutSampleLand: boolean) => (await getStockUseCost(ctx, { withoutSampleLand })).shares.length;
        expect([await used(false), await used(true)]).toEqual([1, 0]);
        await prisma.parcel.update({ where: { id: field.id }, data: { deletedAt: new Date() } });
        expect([await used(false), await used(true)]).toEqual([1, 0]);
    });
});
