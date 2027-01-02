/** The year's sprayings as one file (#4141), from the farm's own lines. */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import { getSprayRecords, getTreatmentSprayRecords } from '@/app-layer/reports/spray-records';
import { deleteDiaryTreatment, recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('getSprayRecords', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tag = randomUUID().slice(0, 8);
    const [tenantId, otherId, userId] = [randomUUID(), randomUUID(), randomUUID()];
    const ctx = makeRequestContext('OWNER', { tenantId, tenantSlug: `sr-${tag}`, userId });
    const other = makeRequestContext('OWNER', { tenantId: otherId, tenantSlug: `so-${tag}`, userId });
    let unitId = '';
    let itemId = '';
    let mapped = '';
    let bare = '';
    let april = '';
    let fertilised = '';

    const spray = (occurredOn: string, parcelIds: string[], extra: object = {}) => recordDiaryTreatment(ctx, {
        kind: 'SPRAY', occurredOn, parcelIds, productItemId: itemId, doseValue: 150, doseUnitId: unitId, ...extra,
    });

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, name: 'Spray records', slug: `sr-${tag}` });
        await createTenant(prisma, { id: otherId, name: 'Another farm', slug: `so-${tag}` });
        await createUser(prisma, { id: userId, email: `sr-${tag}@example.test` });
        await prisma.tenantMembership.create({ data: { tenantId, userId, role: 'OWNER', status: 'ACTIVE' } });
        unitId = (await prisma.unit.create({ data: { key: `ml-dca-${tag}`, name: 'мл/дка', symbol: 'мл/дка', measure: 'RATE' } })).id;
        itemId = (await prisma.item.create({ data: { tenantId, name: `Препарат ${tag}`, category: 'PESTICIDE', defaultUnitId: unitId, pppRegistrationNo: '01234-ПРЗ-1' } })).id;
        const locationId = (await prisma.location.create({ data: { tenantId, name: 'Блок' } })).id;
        mapped = randomUUID();
        await prisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","cropType","cadastralId","ekatte","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'1','Wheat','99871.1.1','99871',10, ST_Multi(ST_MakeEnvelope(24.6,43.4,24.61,43.41,4326)), NOW(), NOW())`,
            mapped, tenantId, locationId,
        );
        bare = (await prisma.parcel.create({ data: { tenantId, locationId, name: '2' } })).id;
        // A spraying over two fields, one that closes the year, one of the year before, a withdrawn one and a fertilising.
        april = (await spray('2026-04-10', [mapped, bare], { phenophase: 'Братене (BBCH 21–29)', targetNote: 'Брашнеста мана', startTime: '07:30' })).treatmentGroupId;
        // Another on the same day is not in the first one's file.
        await spray('2026-12-31', [bare]);
        await spray('2026-12-31', [mapped]);
        await spray('2025-12-31', [mapped]);
        const withdrawn = await spray('2026-05-01', [mapped]);
        await deleteDiaryTreatment(ctx, withdrawn.treatmentGroupId);
        const fertilizer = await prisma.item.create({ data: { tenantId, name: `Тор ${tag}`, category: 'FERTILIZER', defaultUnitId: unitId } });
        fertilised = (await spray('2026-06-01', [mapped], { kind: 'FERTILIZE', productItemId: undefined, fertilizerItemId: fertilizer.id })).treatmentGroupId;
        // A field removed since was still sprayed.
        await prisma.parcel.update({ where: { id: mapped }, data: { deletedAt: new Date() } });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('has a row for every product and field of the calendar year, to its last day', async () => {
        const records = await getSprayRecords(ctx, 2026);
        expect(records.map((r) => [r.day, r.field]).sort()).toEqual([
            ['2026-04-10', 'Блок / 1'], ['2026-04-10', 'Блок / 2'], ['2026-12-31', 'Блок / 1'], ['2026-12-31', 'Блок / 2'],
        ]);
        const row = records.find((r) => r.day === '2026-04-10' && r.field === 'Блок / 1')!;
        expect(row).toMatchObject({
            startTime: '07:30', productName: `Препарат ${tag}`, registrationNo: '01234-ПРЗ-1', dosePerHa: { value: 1.5, unit: 'л/ха' }, treatedAreaHa: 10,
            cadastralId: '99871.1.1', ekatte: '99871', bbch: { from: 21, to: 29 }, target: 'Брашнеста мана',
        });
        expect(row.lat).toBeCloseTo(43.405, 2);
        expect(row.lon).toBeCloseTo(24.605, 2);
        expect(records.find((r) => r.field === 'Блок / 2')!.missing).toEqual(['area', 'place', 'crop']);
    });

    it('keeps the years and the farms apart', async () => {
        expect((await getSprayRecords(ctx, 2025)).map((r) => r.day)).toEqual(['2025-12-31']);
        expect(await getSprayRecords(ctx, 2024)).toEqual([]);
        expect(await getSprayRecords(other, 2026)).toEqual([]);
    });

    it('gives one spraying as it is in its year, and nothing else', async () => {
        const year = await getSprayRecords(ctx, 2026);
        const own = await getTreatmentSprayRecords(ctx, april);
        expect(own).toHaveLength(2);
        expect(own).toEqual(year.filter((r) => r.day === '2026-04-10'));
        for (const [who, handle] of [[ctx, fertilised], [ctx, 'none'], [other, april]] as const) {
            expect(await getTreatmentSprayRecords(who, handle)).toEqual([]);
        }
    });

    it('needs the export switch', async () => {
        await expect(getTreatmentSprayRecords(makeRequestContext('READER', { tenantId, userId }), april)).rejects.toThrow();
        await expect(getSprayRecords(makeRequestContext('READER', { tenantId, userId }), 2026)).rejects.toThrow();
    });
});
