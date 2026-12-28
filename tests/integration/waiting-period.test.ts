/** Which sprays stand in the way of a harvest, over treatments made as the form makes them (#4036). */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { mayHarvest } from '@/app-layer/ai/assistant/waiting';
import { correctDiaryTreatment, deleteDiaryTreatment, recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { waitingPeriods } from '@/app-layer/usecases/waiting-period';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `wait-${randomUUID().slice(0, 8)}`;
const farm = { tenantId: '', userId: '', unit: '', block: '' };
const ctx = (over: { tenantId?: string } = {}) =>
    makeRequestContext('OWNER', { userId: farm.userId, tenantId: farm.tenantId, tenantSlug: TAG, ...over });

const parcel = async () => {
    const name = `Нива ${randomUUID().slice(0, 6)}`;
    const { id } = await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId: farm.block, name, areaHa: 4, cropType: 'Wheat' } });
    return { id, name };
};
const product = async (quarantinePeriodDays: number | null, category: 'PESTICIDE' | 'FERTILIZER' = 'PESTICIDE') => (await prisma.item.create({ data: {
    tenantId: farm.tenantId, name: `Препарат ${randomUUID().slice(0, 6)}`, category, defaultUnitId: farm.unit,
    pppRegistrationNo: '0000-ПРЗ', quarantinePeriodDays,
} })).id;
async function spray(parcelIds: string[], day: string, itemId: string, over: { kind?: 'SPRAY' | 'FERTILIZE'; quarantinePeriodDays?: number } = {}) {
    const handle = randomUUID();
    await recordDiaryTreatment(ctx(), {
        kind: 'SPRAY', occurredOn: day, parcelIds, doseValue: 20,
        ...(over.kind === 'FERTILIZE' ? { fertilizerItemId: itemId } : { productItemId: itemId }),
        doseUnitId: await catalogUnitId(prisma, 'ml-per-dca'), title: 'Пръскане', ...over,
    }, handle);
    return handle;
}
const on = async (parcelIds: string[], day: string) => {
    const { waiting, unknown, harvestFrom } = await waitingPeriods(ctx(), { parcelIds }, day);
    return { waiting: waiting.length, unknown: unknown.length, harvestFrom };
};

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    farm.userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    farm.tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({ data: { tenantId: farm.tenantId, userId: farm.userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    farm.unit = await catalogUnitId(prisma, 'l');
    farm.block = (await prisma.location.create({ data: { tenantId: farm.tenantId, name: 'Юг' } })).id;
});
afterAll(() => prisma.$disconnect());

describeFn('the waiting period of what was sprayed', () => {
    it('is the one captured with the treatment, on its own field and until its own day', async () => {
        const [here, there] = [await parcel(), await parcel()];
        const item = await product(14);
        await spray([here.id], '2026-06-01', item, { quarantinePeriodDays: 21 });
        // The label changed afterwards; what was on the crop did not.
        await prisma.item.update({ where: { id: item }, data: { quarantinePeriodDays: 3 } });
        expect(await on([here.id], '2026-06-21')).toEqual({ waiting: 1, unknown: 0, harvestFrom: '2026-06-22' });
        expect(await on([here.id], '2026-06-22')).toEqual({ waiting: 0, unknown: 0, harvestFrom: null });
        expect(await on([there.id], '2026-06-10')).toEqual({ waiting: 0, unknown: 0, harvestFrom: null });
    });

    it('is found by the block as well, and follows a correction and a deletion', async () => {
        const block = (await prisma.location.create({ data: { tenantId: farm.tenantId, name: `Блок ${TAG}` } })).id;
        const { id } = await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId: block, name: 'В блока', areaHa: 1 } });
        const handle = await spray([id], '2026-06-01', await product(14), { quarantinePeriodDays: 14 });
        const byBlock = async (day: string) => (await waitingPeriods(ctx(), { locationIds: [block] }, day)).harvestFrom;
        expect(await byBlock('2026-06-10')).toBe('2026-06-15');
        await correctDiaryTreatment(ctx(), handle, { occurredOn: '2026-06-05' });
        expect(await byBlock('2026-06-10')).toBe('2026-06-19');
        await deleteDiaryTreatment(ctx(), handle);
        expect(await byBlock('2026-06-10')).toBeNull();
    });

    it('a fertiliser has none, and another farm sees nothing', async () => {
        const { id } = await parcel();
        await spray([id], '2026-06-01', await product(null, 'FERTILIZER'), { kind: 'FERTILIZE' });
        expect(await on([id], '2026-06-02')).toEqual({ waiting: 0, unknown: 0, harvestFrom: null });
        await spray([id], '2026-06-01', await product(30), { quarantinePeriodDays: 30 });
        expect((await on([id], '2026-06-02')).waiting).toBe(1);
        const other = await prisma.tenant.create({ data: { name: `${TAG}-2`, slug: `${TAG}-2` } });
        expect((await waitingPeriods(ctx({ tenantId: other.id }), { parcelIds: [id] }, '2026-06-02')).waiting).toEqual([]);
    });

    it('one period known and one not recorded: no day is given as allowed (#4060)', async () => {
        const field = await parcel();
        await spray([field.id], '2026-06-01', await product(21), { quarantinePeriodDays: 21 });
        await spray([field.id], '2026-06-03', await product(7), { quarantinePeriodDays: 7 });
        // As an older record is: nothing on the treatment and nothing on the product.
        const line = await prisma.operationParcel.findFirstOrThrow({ where: { parcelId: field.id, quarantinePeriodDays: 7 } });
        await prisma.operationParcel.update({ where: { id: line.id }, data: { quarantinePeriodDays: null } });
        await prisma.item.update({ where: { id: line.productItemId! }, data: { quarantinePeriodDays: null } });
        expect(await on([field.id], '2026-06-10')).toEqual({ waiting: 1, unknown: 1, harvestFrom: null });
        expect(await mayHarvest(ctx(), { parcels: [field.name], day: '2026-06-10' })).toMatchObject({
            answer: 'WAIT', harvestFrom: null, notBefore: '2026-06-22', periodNotRecorded: [{ sprayedOn: '2026-06-03', periodDays: null }],
        });
    });

    it('the assistant gets the answer worked out, and is told when the field is not known', async () => {
        const [sprayed, clean] = [await parcel(), await parcel()];
        await spray([sprayed.id], '2026-06-01', await product(14), { quarantinePeriodDays: 14 });
        expect(await mayHarvest(ctx(), { parcels: [sprayed.name], day: '2026-06-10' })).toMatchObject({
            answer: 'WAIT', harvestFrom: '2026-06-15', because: [{ sprayedOn: '2026-06-01', periodDays: 14, parcels: [sprayed.name] }],
        });
        expect(await mayHarvest(ctx(), { parcels: [clean.name], day: '2026-06-10' })).toMatchObject({ answer: 'NOTHING_RECORDED', because: [] });
        expect(await mayHarvest(ctx(), { parcels: ['Няма такава'] })).toMatchObject({ answer: 'WHICH_FIELD' });
    });
});
