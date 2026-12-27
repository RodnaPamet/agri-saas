/** What follows for a field, over records and tasks made as the forms make them (#4041). */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { createFarmTask } from '@/app-layer/usecases/farm-task';
import { fieldConclusionsFor } from '@/app-layer/usecases/field-conclusions';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `fc-${randomUUID().slice(0, 8)}`;
const NUMBER = String(80000 + Math.floor(Math.random() * 9000));
const farm = { tenantId: '', userId: '', unit: '', block: '', register: '' };
const ctx = (tenantId = farm.tenantId) => makeRequestContext('OWNER', { userId: farm.userId, tenantId, tenantSlug: TAG });
const parcel = async () => (await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId: farm.block, name: `Нива ${randomUUID().slice(0, 6)}`, areaHa: 4, cropType: 'Wheat' } })).id;
const spray = async (parcelIds: string[], day: string, quarantinePeriodDays: number, doseValue = 20) => {
    const item = await prisma.item.create({ data: { tenantId: farm.tenantId, name: `Препарат ${randomUUID().slice(0, 6)}`, category: 'PESTICIDE', defaultUnitId: farm.unit, pppRegistrationNo: `${NUMBER}-ПРЗ`, quarantinePeriodDays } });
    await recordDiaryTreatment(ctx(), { kind: 'SPRAY', occurredOn: day, parcelIds, productItemId: item.id, doseValue, doseUnitId: await catalogUnitId(prisma, 'ml-per-dca'), title: 'Пръскане', quarantinePeriodDays }, randomUUID());
};
const codes = async (parcelIds: string[], day: string) => (await fieldConclusionsFor(ctx(), { parcelIds }, day)).conclusions.map((c) => c.code);

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    farm.userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    farm.tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({ data: { tenantId: farm.tenantId, userId: farm.userId, role: Role.OWNER, status: MembershipStatus.ACTIVE } });
    farm.unit = await catalogUnitId(prisma, 'l');
    farm.block = (await prisma.location.create({ data: { tenantId: farm.tenantId, name: 'Юг' } })).id;
    const at = new Date('2098-06-01T10:00:00Z');
    farm.register = (await prisma.pppRegisterImport.create({ data: { importedById: farm.userId, sourceName: TAG, entryCount: 1, importedAt: at, completedAt: at, cropsKnown: true, entries: { create: [
        { crop: 'Пшеница', crops: ['пшеница'], productName: 'ПРОБА', pppRegistrationNo: `${NUMBER}-ПРЗ-1/01.01.2020`, doseMin: 10, doseMax: 50, doseUnit: 'мл/дка', quarantinePeriodDays: 14 },
    ] } } })).id;
});
afterAll(async () => {
    if (DB_AVAILABLE) await prisma.pppRegisterImport.deleteMany({ where: { id: farm.register } });
    await prisma.$disconnect();
});

describeFn('what follows for a field', () => {
    it('a planned harvest inside the period names the task and the diary record', async () => {
        const [here, there] = [await parcel(), await parcel()];
        await spray([here], '2026-06-01', 21);
        const task = await createFarmTask(ctx(), { title: 'Жътва на пшеницата', farmTaskType: 'HARVESTING', dueAt: '2026-06-15T09:00:00.000Z', parcelIds: [here, there] });
        const { conclusions, registerOf } = await fieldConclusionsFor(ctx(), { parcelIds: [here] }, '2026-06-05');
        expect(registerOf).toBe('2098-06-01');
        expect(conclusions).toMatchObject([
            { code: 'HARVEST_WAITS', from: '2026-06-22' },
            { code: 'PLAN_TOO_EARLY', planned: '2026-06-15', from: '2026-06-22', because: [{ kind: 'TASK', taskId: task.id, title: 'Жътва на пшеницата' }, { kind: 'SPRAY', day: '2026-06-01' }] },
        ]);
        const entryId = (conclusions[0]!.because[0] as { entryId: string }).entryId;
        expect(await prisma.logEntry.count({ where: { id: entryId, tenantId: farm.tenantId } })).toBe(1);
        expect(await codes([there], '2026-06-05')).toEqual([]);
        // Moved past the period, it follows no more.
        await prisma.task.update({ where: { id: task.id }, data: { dueAt: new Date('2026-06-25T09:00:00Z') } });
        expect(await codes([here], '2026-06-05')).toEqual(['HARVEST_WAITS']);
    });

    it('a task on the whole block is on its fields, and other work or a finished task is not', async () => {
        const block = (await prisma.location.create({ data: { tenantId: farm.tenantId, name: `Блок ${TAG}` } })).id;
        const { id } = await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId: block, name: 'В блока', areaHa: 1, cropType: 'Wheat' } });
        await spray([id], '2026-06-01', 21);
        const due = { dueAt: '2026-06-10T09:00:00.000Z', locationIds: [block] };
        await createFarmTask(ctx(), { title: 'Оран', farmTaskType: 'TILLAGE', ...due });
        expect(await codes([id], '2026-06-02')).toEqual(['HARVEST_WAITS']);
        const harvest = await createFarmTask(ctx(), { title: 'Жътва', farmTaskType: 'HARVESTING', ...due });
        expect(await codes([id], '2026-06-02')).toEqual(['HARVEST_WAITS', 'PLAN_TOO_EARLY']);
        await prisma.task.update({ where: { id: harvest.id }, data: { status: 'CLOSED' } });
        expect(await codes([id], '2026-06-02')).toEqual(['HARVEST_WAITS']);
    });

    it('a recent spraying is compared with the register, an old one is not', async () => {
        const id = await parcel();
        await spray([id], '2026-06-01', 14, 90);
        const { conclusions } = await fieldConclusionsFor(ctx(), { parcelIds: [id] }, '2026-07-01');
        expect(conclusions).toMatchObject([{ code: 'NOT_IN_REGISTER', findings: [{ code: 'DOSE_ABOVE', limit: 50 }] }]);
        expect(await codes([id], '2026-12-01')).toEqual([]);
    });

    it('another farm sees nothing of it', async () => {
        const id = await parcel();
        await spray([id], '2026-06-01', 21);
        const other = await prisma.tenant.create({ data: { name: `${TAG}-2`, slug: `${TAG}-2` } });
        expect((await fieldConclusionsFor(ctx(other.id), { parcelIds: [id] }, '2026-06-02')).conclusions).toEqual([]);
    });
});
