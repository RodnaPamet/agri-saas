/**
 * What a farm expects a crop to yield (#4085): one number for all its land with
 * the crop, in the calculator at once.
 */
import { randomUUID } from 'crypto';
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

import { setExpectedYield } from '@/app-layer/usecases/expected-yield';
import { getGrainNetWorth } from '@/app-layer/usecases/grain-net-worth';
import { currentHarvestYear } from '@/lib/grain/harvest-year';
import { hashForLookup } from '@/lib/security/encryption';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const YEAR = currentHarvestYear();

async function farm() {
    const slug = `yield-${randomUUID().slice(0, 8)}`;
    const email = `${slug}@example.test`;
    const userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    const tenantId = (await prisma.tenant.create({ data: { name: slug, slug } })).id;
    await prisma.tenantMembership.create({ data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    const locationId = (await prisma.location.create({ data: { tenantId, name: 'Юг' } })).id;
    const ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: slug });
    const parcel = async (cropType: string, areaHa: number) =>
        (await prisma.parcel.create({ data: { tenantId, locationId, name: `П ${randomUUID().slice(0, 4)}`, areaHa, cropType } })).id;
    /** A wheat planting on a parcel, in a season of this harvest or of another. */
    const planting = async (parcelId: string, areaHa: number, plannedYieldKgPerHa: number | null, year = YEAR) => {
        const cropType = await prisma.cropType.create({ data: { tenantId, name: `Пшеница ${randomUUID().slice(0, 4)}`, commodityCanonical: 'wheat' } });
        const season = await prisma.season.create({
            data: { tenantId, name: `${year}-${randomUUID().slice(0, 4)}`, year, startDate: new Date(Date.UTC(year - 1, 9, 1)), endDate: new Date(Date.UTC(year, 7, 31)) },
        });
        const plan = await prisma.cropPlan.create({ data: { tenantId, seasonId: season.id, cropTypeId: cropType.id, name: 'План', firstSowDate: season.startDate } });
        await prisma.planting.create({ data: { tenantId, cropPlanId: plan.id, parcelId, successionNumber: 1, method: 'DIRECT_SOW', areaM2: areaHa * 10_000, plannedYieldKgPerHa } });
    };
    const rows = async () => (await getGrainNetWorth(ctx)).rows;
    const wheat = async () => (await rows()).find((row) => row.commodity === 'wheat')!;
    return { ctx, tenantId, parcel, planting, rows, wheat };
}

afterAll(() => prisma.$disconnect());

describeFn('the expected yield of a crop', () => {
    it('gives every field of the crop a harvest, is changed, and is cleared', async () => {
        const { ctx, parcel, rows, wheat } = await farm();
        await parcel('Wheat', 32.478);
        await parcel('Wheat', 10);
        await parcel('Barley', 5);
        expect(await wheat()).toMatchObject({ farmYieldKgPerDca: null, standingCropExpectedKg: 0, occupiedAreaHa: 42.478 });

        expect(await setExpectedYield(ctx, { commodity: 'Пшеница', kgPerDca: 550 })).toEqual({ commodity: 'wheat', harvestYear: YEAR, kgPerDca: 550 });
        expect(await wheat()).toMatchObject({ farmYieldKgPerDca: 550, standingCropExpectedKg: 233_629, standingCropAreaHa: 42.478 });
        expect((await wheat()).perArea).toMatchObject({ areaDca: 424.78 });
        expect((await rows()).find((r) => r.commodity === 'barley')).toMatchObject({ farmYieldKgPerDca: null, standingCropExpectedKg: 0 });

        await setExpectedYield(ctx, { commodity: 'wheat', kgPerDca: 500 });
        expect((await wheat()).standingCropExpectedKg).toBe(212_390);
        await setExpectedYield(ctx, { commodity: 'wheat', kgPerDca: null });
        expect(await wheat()).toMatchObject({ farmYieldKgPerDca: null, standingCropExpectedKg: 0, standingCropAreaHa: 0 });
    });

    it('a planting keeps its own yield, takes the farm’s when it has none, and last year’s takes neither', async () => {
        const { ctx, parcel, planting, wheat } = await farm();
        await planting(await parcel('Wheat', 10), 10, 7_000);
        await planting(await parcel('Wheat', 10), 10, null);
        await planting(await parcel('Wheat', 10), 10, null, YEAR - 1);
        await setExpectedYield(ctx, { commodity: 'wheat', kgPerDca: 500 });
        expect(await wheat()).toMatchObject({ standingCropExpectedKg: 70_000 + 50_000, standingCropAreaHa: 20 });
    });

    it('another farm’s number and another year’s are not read, a reader sets none, and no such crop is refused', async () => {
        const [a, b] = [await farm(), await farm()];
        await b.parcel('Wheat', 10);
        await setExpectedYield(a.ctx, { commodity: 'wheat', kgPerDca: 500 });
        await prisma.cropYieldForecast.create({ data: { tenantId: b.tenantId, commodityCanonical: 'wheat', harvestYear: YEAR - 1, yieldKgPerHa: 9_000 } });
        expect(await b.wheat()).toMatchObject({ farmYieldKgPerDca: null, standingCropExpectedKg: 0 });
        await expect(setExpectedYield(makeRequestContext('READER', { userId: b.ctx.userId, tenantId: b.tenantId }), { commodity: 'wheat', kgPerDca: 500 })).rejects.toMatchObject({ status: 403 });
        await expect(setExpectedYield(b.ctx, { commodity: 'ананас', kgPerDca: 500 })).rejects.toMatchObject({ code: 'EXPECTED_YIELD_UNKNOWN_CROP' });
    });
});
