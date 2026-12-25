/**
 * Putting an existing harvest entry in stock (agr-trace-2, gap2-agr-lineage-after-correct-6).
 *
 * The web has no form that CREATES a harvest: the planting board and the phone
 * make the entry, and the entry's edit form is where the farmer names the
 * product, the amount and the field. Those figures used to be dropped, and the
 * form said «saved».
 */
import { randomUUID } from 'crypto';
import { correctDiaryTreatment, deleteDiaryTreatment, recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { recordFarmActivity } from '@/app-layer/usecases/farm-activity';
import { correctFarmActivity } from '@/app-layer/usecases/farm-activity-correction';
import { traceLot, withdrawHarvestLot } from '@/app-layer/usecases/inventory';
import { createLogEntry, getLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import {
    activityOn, cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, onHand, parentsOf, prisma,
    sellFrom, type Farm,
} from './harvest-farm';

describeFn('a harvest entry gets its stock on an edit', () => {
    let farm: Farm;
    beforeAll(async () => {
        farm = await makeFarm('edit');
    });
    afterAll(cleanUpFarms);

    const lotsOf = (entryId: string) =>
        prisma.stockTransaction.findMany({
            where: { tenantId: farm.tenantId, logEntryId: entryId, type: 'HARVEST_IN' },
            select: { lotId: true, quantityDelta: true },
        });
    const entry = (over: Record<string, unknown> = {}) =>
        createLogEntry(ctxOf(farm), {
            type: 'HARVEST', status: 'DONE', title: 'Combined', occurredAt: '2026-07-20T09:00:00.000Z', ...over,
        });
    const output = (over: Record<string, unknown> = {}) => ({ itemId: farm.produceItemId, quantity: 400, ...over });

    it('makes one lot, linked to what the field was given, and the trace names the field', async () => {
        const field = await makeParcel(farm, 'Edited field');
        const seed = await makeInputLot(farm, 'seed-edit');
        await consumeOn(farm, field, seed.itemId, '2026-04-01T09:00:00.000Z');
        const e = await entry();
        expect((await getLogEntry(ctxOf(farm), e.id)).harvestLot).toBeNull();

        await updateLogEntry(ctxOf(farm), e.id, { harvest: output({ parcelId: field, recordYield: true }) });
        const [made, ...more] = await lotsOf(e.id);
        expect(more).toEqual([]);
        expect(Number(made.quantityDelta)).toBe(400);
        expect(await parentsOf(farm, made.lotId)).toEqual([seed.lotId]);
        expect(await prisma.yieldRecord.count({ where: { tenantId: farm.tenantId, logEntryId: e.id } })).toBe(1);
        const { root } = await traceLot(ctxOf(farm), made.lotId);
        expect(root).toMatchObject({ harvestFieldRecorded: true, fields: [{ id: field, name: 'Edited field' }] });
        expect((await getLogEntry(ctxOf(farm), e.id)).harvestLot).toMatchObject({ id: made.lotId, withdrawnAt: null });
    });

    it('never makes a second one: the repeat is refused, and so is the loser of a race', async () => {
        const e = await entry();
        const twice = await Promise.allSettled([1, 2].map(() => updateLogEntry(ctxOf(farm), e.id, { harvest: output() })));
        expect(twice.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        const [made, ...more] = await lotsOf(e.id);
        expect(more).toEqual([]);
        await expect(
            updateLogEntry(ctxOf(farm), e.id, { title: 'Not kept', harvest: output() }),
        ).rejects.toMatchObject({ code: 'JOURNAL_HARVEST_LOT_EXISTS', status: 409, details: { lotId: made.lotId, lotCode: expect.stringMatching(/^HARV-/), currentVersion: e.version } });
        expect((await getLogEntry(ctxOf(farm), e.id)).title).toBe('Combined');
        // Nothing recorded this harvest's field, and the trace can say so.
        expect((await traceLot(ctxOf(farm), made.lotId)).root.harvestFieldRecorded).toBe(false);
    });

    it('a re-sent phone edit answers with the first one', async () => {
        const e = await entry();
        const send = () => updateLogEntry(ctxOf(farm), e.id, { harvest: output() }, e.version, 'outbox-1');
        await send();
        await expect(send()).resolves.toMatchObject({ id: e.id });
        expect(await lotsOf(e.id)).toHaveLength(1);
    });

    it('is refused until the harvest is done, for another kind of entry, and for an unknown product', async () => {
        const planned = await entry({ status: 'PLANNED' });
        const needsDone = { code: 'HARVEST_OUTPUT_NEEDS_DONE', status: 400 };
        await expect(updateLogEntry(ctxOf(farm), planned.id, { harvest: output() })).rejects.toMatchObject(needsDone);
        const work = await entry({ type: 'ACTIVITY' });
        await expect(updateLogEntry(ctxOf(farm), work.id, { harvest: output() })).rejects.toMatchObject(needsDone);
        await expect(
            updateLogEntry(ctxOf(farm), planned.id, { status: 'DONE', harvest: output({ itemId: 'nope' }) }),
        ).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND', status: 404 });
        expect((await getLogEntry(ctxOf(farm), planned.id)).status).toBe('PLANNED');

        await updateLogEntry(ctxOf(farm), planned.id, { status: 'DONE', harvest: output() });
        expect(await lotsOf(planned.id)).toHaveLength(1);
    });

    it('a harvest done as a field activity needs no field picked: its operation has one', async () => {
        const field = await makeParcel(farm, 'Activity field');
        const { lineId } = await activityOn(farm, field, 'HARVEST', '2026-07-25T09:00:00.000Z');
        const e = await prisma.logEntry.findFirstOrThrow({
            where: { tenantId: farm.tenantId, operationParcelId: lineId },
            select: { id: true },
        });
        await updateLogEntry(ctxOf(farm), e.id, { harvest: output() });
        const [made] = await lotsOf(e.id);
        expect((await traceLot(ctxOf(farm), made.lotId)).root.fields).toEqual([{ id: field, name: 'Activity field' }]);
    });

    it('a planting-board harvest is stocked from the planting’s field, and two fields name neither', async () => {
        const [field, second] = [await makeParcel(farm, 'Planted field'), await makeParcel(farm, 'Second planted field')];
        const seed = await makeInputLot(farm, 'seed-planted');
        await consumeOn(farm, field, seed.itemId, '2026-04-01T09:00:00.000Z');
        const { tenantId } = farm;
        const season = await prisma.season.create({
            data: { tenantId, name: '2026', startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31') },
        });
        const crop = await prisma.cropType.create({ data: { tenantId, name: 'Wheat' } });
        const plan = await prisma.cropPlan.create({
            data: { tenantId, seasonId: season.id, cropTypeId: crop.id, name: 'Plan', firstSowDate: new Date('2026-03-01') },
        });
        const plantingOn = async (parcelId: string | null, successionNumber: number) =>
            (await prisma.planting.create({
                data: { tenantId, cropPlanId: plan.id, parcelId, successionNumber, method: 'DIRECT_SOW' },
            })).id;
        const [first, other, unplaced] = [await plantingOn(field, 1), await plantingOn(second, 2), await plantingOn(null, 3)];
        const harvestOf = (...ids: string[]) =>
            entry({ plantingLinks: ids.map((plantingId) => ({ plantingId, stage: 'HARVEST' })) });

        const one = await harvestOf(first);
        // The form offers the field the server would use.
        expect((await getLogEntry(ctxOf(farm), one.id)).harvestParcelId).toBe(field);
        await updateLogEntry(ctxOf(farm), one.id, { harvest: output() });
        const [made] = await lotsOf(one.id);
        expect((await traceLot(ctxOf(farm), made.lotId)).root).toMatchObject({
            harvestFieldRecorded: true, fields: [{ id: field, name: 'Planted field' }],
        });
        expect(await parentsOf(farm, made.lotId)).toEqual([seed.lotId]);
        expect((await getLogEntry(ctxOf(farm), one.id)).harvestParcelId).toBeNull();

        for (const ids of [[first, other], [unplaced]]) {
            expect((await getLogEntry(ctxOf(farm), (await harvestOf(...ids)).id)).harvestParcelId).toBeNull();
        }
    });

    it('refuses a field that is not this farm’s: it would silence «no field recorded»', async () => {
        const other = await makeFarm('edit-other');
        const gone = await makeParcel(farm, 'Deleted field');
        await prisma.parcel.update({ where: { id: gone }, data: { deletedAt: new Date() } });
        const e = await entry();
        for (const parcelId of ['nope', await makeParcel(other, 'Their field'), gone]) {
            await expect(
                updateLogEntry(ctxOf(farm), e.id, { harvest: output({ parcelId }) }),
            ).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND', status: 404 });
            await expect(entry({ harvest: output({ parcelId }) })).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
        }
        expect(await lotsOf(e.id)).toEqual([]);
    });
});

/**
 * The ledger points at the entry, so an activity with a stocked harvest cannot
 * be deleted or lose that field. Both used to answer the raw database error, a
 * 500 with no word on what to do.
 */
describeFn('an activity or treatment whose entry moved stock says why it stays', () => {
    let farm: Farm;
    let fields: string[];
    beforeAll(async () => {
        farm = await makeFarm('stays');
        fields = [await makeParcel(farm, 'Field 1'), await makeParcel(farm, 'Field 2')];
    });
    afterAll(cleanUpFarms);

    const entryOn = async (handle: string, parcelId: string) =>
        prisma.logEntry.findFirstOrThrow({
            where: { tenantId: farm.tenantId, treatmentGroupId: handle, operationParcel: { is: { parcelId } } },
            select: { id: true },
        });
    const linesOf = (handle: string) =>
        prisma.logEntry.count({ where: { tenantId: farm.tenantId, treatmentGroupId: handle } });

    it('a harvest activity whose lot gave stock out: refused while it stands, and once it is withdrawn', async () => {
        const handle = randomUUID();
        await recordFarmActivity(ctxOf(farm), { kind: 'HARVEST', occurredOn: '2026-07-20', parcelIds: fields }, handle);
        const { id } = await entryOn(handle, fields[0]);
        await updateLogEntry(ctxOf(farm), id, { harvest: { itemId: farm.produceItemId, quantity: 400 } });
        const { lotId } = await prisma.stockTransaction.findFirstOrThrow({
            where: { tenantId: farm.tenantId, logEntryId: id }, select: { lotId: true },
        });
        await sellFrom(farm, lotId, 150);
        const refusal = (code: string) => ({ code, status: 409, details: { lotId } });
        const drop = (parcelId: string) =>
            correctFarmActivity(ctxOf(farm), handle, { parcelIds: fields.filter((f) => f !== parcelId) });

        for (const attempt of [() => deleteDiaryTreatment(ctxOf(farm), handle), () => drop(fields[0])]) {
            await expect(attempt()).rejects.toMatchObject(refusal('JOURNAL_HARVEST_HAS_LOT'));
        }
        await withdrawHarvestLot(ctxOf(farm), lotId, 'Wrong field');
        for (const attempt of [() => deleteDiaryTreatment(ctxOf(farm), handle), () => drop(fields[0])]) {
            await expect(attempt()).rejects.toMatchObject(refusal('JOURNAL_HARVEST_WITHDRAWN'));
        }
        expect(await linesOf(handle)).toBe(2);

        // The other field moved nothing, so it can still be dropped.
        await drop(fields[1]);
        expect(await linesOf(handle)).toBe(1);
    });

    it('names the lot that can still be withdrawn, when another one already is', async () => {
        const handle = randomUUID();
        await recordFarmActivity(ctxOf(farm), { kind: 'HARVEST', occurredOn: '2026-07-21', parcelIds: fields }, handle);
        const lots: string[] = [];
        for (const f of fields) {
            const { id } = await entryOn(handle, f);
            await updateLogEntry(ctxOf(farm), id, { harvest: { itemId: farm.produceItemId, quantity: 10 } });
            lots.push((await prisma.stockTransaction.findFirstOrThrow({
                where: { tenantId: farm.tenantId, logEntryId: id }, select: { lotId: true },
            })).lotId);
        }
        await sellFrom(farm, lots[1], 5);
        await withdrawHarvestLot(ctxOf(farm), lots[0], 'Counted twice');
        await expect(deleteDiaryTreatment(ctxOf(farm), handle)).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_HAS_LOT', details: { lotId: lots[1] },
        });
    });

    // Changed 2026-12-25: this pinned a 409 for a treatment that deducted stock.
    // The owner's rule is that a deleted record gives it back (#3918).
    it('a treatment that deducted stock: a dropped field gives its share back, and the deletion the rest', async () => {
        const handle = randomUUID();
        const input = await makeInputLot(farm, 'spray-goes');
        await prisma.tenant.update({ where: { id: farm.tenantId }, data: { stockUseFrom: new Date('2026-05-01T00:00:00Z') } });
        await recordDiaryTreatment(ctxOf(farm), {
            kind: 'SPRAY', occurredOn: '2026-05-04', parcelIds: fields, productItemId: input.itemId,
            doseValue: 1, doseUnitId: farm.unitRateId, targetNote: 'Rust', applicationTechnique: 'boom-sprayer',
        }, handle);
        expect(await onHand(input.lotId)).toBe(996);
        await correctDiaryTreatment(ctxOf(farm), handle, { parcels: [{ parcelId: fields[1], treatedAreaHa: null }] });
        expect(await onHand(input.lotId)).toBe(998);
        await deleteDiaryTreatment(ctxOf(farm), handle);
        expect(await onHand(input.lotId)).toBe(1000);
        expect(await linesOf(handle)).toBe(0);
    });
});
