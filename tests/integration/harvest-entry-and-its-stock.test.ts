/**
 * A harvest entry and the stock it made say the same thing, whichever of the two
 * is written, and in whichever order.
 *
 * Each case here once left them apart: a harvest saved without the quantity it
 * was sent with, a lot in stock from a harvest the diary no longer had, a yield
 * on the old date, and season labels worked out from a date that had moved.
 */
import { randomUUID } from 'crypto';
import { recordFarmActivity } from '@/app-layer/usecases/farm-activity';
import { correctFarmActivity } from '@/app-layer/usecases/farm-activity-correction';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';
import { relinkFieldHarvests } from '@/app-layer/usecases/harvest-lineage';
import { traceLot, withdrawHarvestLot } from '@/app-layer/usecases/inventory';
import { createLogEntry, getLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import { updateYieldRecord } from '@/app-layer/usecases/yield-record';
import { runInTenantContext } from '@/lib/db-context';
import {
    activityOn, cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, onHand, prisma,
    recordHarvest, type Farm,
} from './harvest-farm';

afterAll(cleanUpFarms);

const seasonOf = async (f: Farm, harvestLotId: string, inputLotId: string) =>
    (await traceLot(ctxOf(f), harvestLotId)).ancestors.find((a) => a.id === inputLotId)?.witness?.steps[0].seasonState;

describeFn('a harvest of a product the farm does not have', () => {
    let farm: Farm;
    const save = (itemId: string) =>
        createLogEntry(
            ctxOf(farm),
            { type: 'HARVEST', status: 'DONE', title: 'No such product', harvest: { itemId, quantity: 100 } },
            `mutation-${itemId}`,
        );
    const saved = () => prisma.logEntry.count({ where: { tenantId: farm.tenantId, title: 'No such product' } });
    beforeAll(async () => {
        farm = await makeFarm('noproduct');
    });

    it('is refused whole, so the quantity stays with whoever sent it', async () => {
        const gone = await makeInputLot(farm, 'gone');
        await prisma.item.update({ where: { id: gone.itemId }, data: { deletedAt: new Date() } });
        for (const itemId of ['no-such-item', gone.itemId]) {
            await expect(save(itemId)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND', status: 404 });
        }
        expect(await saved()).toBe(0);
    });

    it('is only a diary entry on a farm that keeps no stock', async () => {
        await prisma.tenantModuleSettings.create({ data: { tenantId: farm.tenantId, enabledModules: ['JOURNAL'] } });
        await expect(save('no-such-item')).resolves.toMatchObject({ type: 'HARVEST' });
        expect(await saved()).toBe(1);
    });
});

describeFn('an entry whose harvest is in stock stays a finished harvest', () => {
    let farm: Farm;
    let field: string;
    beforeAll(async () => {
        farm = await makeFarm('stands');
        field = await makeParcel(farm, 'Stands');
    });

    it.each([{ status: 'PLANNED' }, { type: 'OBSERVATION' }] as const)(
        'is not changed by %j until the harvest is withdrawn, and then it is',
        async (change) => {
            const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', `S${Object.keys(change)[0]}`, { parcelId: field });
            const { version, title } = await getLogEntry(ctxOf(farm), h.entryId);
            await expect(
                updateLogEntry(ctxOf(farm), h.entryId, { ...change, title: 'Not kept' }, version),
            ).rejects.toMatchObject({
                code: 'JOURNAL_HARVEST_LOT_STANDS',
                status: 409,
                details: { lotId: h.lotId, lotCode: expect.stringContaining('S'), currentVersion: version },
            });
            expect(await getLogEntry(ctxOf(farm), h.entryId)).toMatchObject({ title, type: 'HARVEST', status: 'DONE', version });
            expect(await onHand(h.lotId)).toBe(100);

            await withdrawHarvestLot(ctxOf(farm), h.lotId, 'Never harvested');
            await expect(updateLogEntry(ctxOf(farm), h.entryId, change, version)).resolves.toMatchObject(change);
        },
    );

    it('one that is already in that state can still have its title corrected', async () => {
        const h = await recordHarvest(farm, '2025-09-01T00:00:00Z', 'OLD', { parcelId: field });
        await prisma.logEntry.update({ where: { id: h.entryId }, data: { status: 'PLANNED' } });
        await expect(
            updateLogEntry(ctxOf(farm), h.entryId, { type: 'HARVEST', status: 'PLANNED', title: 'Corrected' }),
        ).resolves.toMatchObject({ title: 'Corrected' });
        await expect(updateLogEntry(ctxOf(farm), h.entryId, { status: 'DONE' })).resolves.toMatchObject({ status: 'DONE' });
    });

    it('a harvest that made no lot may be planned again', async () => {
        const e = await createLogEntry(ctxOf(farm), { type: 'HARVEST', title: 'No stock' });
        await expect(updateLogEntry(ctxOf(farm), e.id, { status: 'PLANNED' })).resolves.toMatchObject({ status: 'PLANNED' });
    });
});

describeFn('a farm that has switched stock off', () => {
    it('may change the entry: it could not withdraw the lot it would be sent to', async () => {
        const farm = await makeFarm('stockoff');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'OFF');
        await prisma.tenantModuleSettings.create({ data: { tenantId: farm.tenantId, enabledModules: ['JOURNAL'] } });
        await expect(updateLogEntry(ctxOf(farm), h.entryId, { status: 'PLANNED' })).resolves.toMatchObject({ status: 'PLANNED' });
        expect(await onHand(h.lotId)).toBe(100);
    });
});

describeFn('after a harvest is withdrawn, the entry can record the real one', () => {
    let farm: Farm;
    beforeAll(async () => {
        farm = await makeFarm('realone');
    });
    const real = (over: Record<string, unknown> = {}) => ({
        status: 'DONE' as const,
        harvest: { itemId: farm.produceItemId, quantity: 500, ...over },
    });
    const yields = (where: Record<string, unknown>) =>
        prisma.yieldRecord.findMany({ where: { tenantId: farm.tenantId, ...where }, orderBy: { createdAt: 'asc' } });

    it('also from Planned: one new lot in stock, once, and its yield in place of the withdrawn one', async () => {
        const wrong = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'R', { recordYield: true });
        const code = (await getLogEntry(ctxOf(farm), wrong.entryId)).harvestLot!.lotCode;
        await withdrawHarvestLot(ctxOf(farm), wrong.lotId, 'Not harvested yet');
        await updateLogEntry(ctxOf(farm), wrong.entryId, { status: 'PLANNED' });
        const [old] = await yields({ logEntryId: wrong.entryId });
        await updateYieldRecord(ctxOf(farm), old.id, { moisturePct: 18 });

        // The same number typed again is the usual case, and the withdrawn lot still has it.
        await updateLogEntry(ctxOf(farm), wrong.entryId, real({ lotCode: code, recordYield: true }));
        const { harvestLot } = await getLogEntry(ctxOf(farm), wrong.entryId);
        expect(harvestLot).toMatchObject({ lotCode: `${code}-2`, withdrawnAt: null });
        expect([await onHand(harvestLot!.id), await onHand(wrong.lotId)]).toEqual([500, 0]);

        const live = await yields({ deletedAt: null });
        expect(live).toHaveLength(1);
        expect(live[0]).toMatchObject({ logEntryId: wrong.entryId, moisturePct: null });
        expect(Number(live[0].grossTonnes)).toBe(0.5);
        expect(await yields({ id: old.id })).toMatchObject([{ logEntryId: null, deletedAt: expect.any(Date) }]);

        await expect(updateLogEntry(ctxOf(farm), wrong.entryId, real())).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_LOT_EXISTS',
            details: { lotId: harvestLot!.id },
        });
        await expect(updateLogEntry(ctxOf(farm), wrong.entryId, { status: 'PLANNED' })).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_LOT_STANDS',
            details: { lotId: harvestLot!.id },
        });
    });

    it('a yield nobody asked to replace stays, and a lot with no number of its own gets one', async () => {
        const e = await createLogEntry(ctxOf(farm), {
            type: 'HARVEST', title: 'Default code',
            harvest: { itemId: farm.produceItemId, quantity: 100, recordYield: true },
        });
        const first = (await getLogEntry(ctxOf(farm), e.id)).harvestLot!;
        const [kept] = await yields({ logEntryId: e.id });
        await withdrawHarvestLot(ctxOf(farm), first.id, 'Wrong amount');
        await updateLogEntry(ctxOf(farm), e.id, real());
        expect((await getLogEntry(ctxOf(farm), e.id)).harvestLot!.lotCode).toBe(`${first.lotCode}-2`);
        expect(await yields({ logEntryId: e.id, deletedAt: null })).toMatchObject([{ id: kept.id }]);
    });
});

describeFn('the yield made from a harvest follows its corrected date', () => {
    let farm: Farm;
    beforeAll(async () => {
        farm = await makeFarm('yielddate');
    });
    const yieldOf = (logEntryId: string) =>
        prisma.yieldRecord.findFirstOrThrow({ where: { tenantId: farm.tenantId, logEntryId } });
    const dayOf = async (logEntryId: string) => (await yieldOf(logEntryId)).harvestedAt?.toISOString().slice(0, 10);

    it('until somebody types a date on the yield itself', async () => {
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'Y', { recordYield: true });
        await updateLogEntry(ctxOf(farm), h.entryId, { occurredAt: '2024-08-01T00:00:00Z' });
        expect(await dayOf(h.entryId)).toBe('2024-08-01');

        await updateYieldRecord(ctxOf(farm), (await yieldOf(h.entryId)).id, { harvestedAt: '2024-08-09T00:00:00Z' });
        await updateLogEntry(ctxOf(farm), h.entryId, { occurredAt: '2024-08-03T00:00:00Z' });
        expect(await dayOf(h.entryId)).toBe('2024-08-09');
    });

    it('also when the date is corrected on the activity, or its line is completed again', async () => {
        const field = await makeParcel(farm, 'Yield field');
        const stocked = async (operationParcelId: string) => {
            const { id } = await prisma.logEntry.findFirstOrThrow({ where: { tenantId: farm.tenantId, operationParcelId } });
            await updateLogEntry(ctxOf(farm), id, {
                harvest: { itemId: farm.produceItemId, quantity: 1000, recordYield: true },
            });
            return id;
        };
        const handle = randomUUID();
        await recordFarmActivity(ctxOf(farm), { kind: 'HARVEST', occurredOn: '2025-07-20', parcelIds: [field] }, handle);
        const line = await prisma.operationParcel.findFirstOrThrow({ where: { tenantId: farm.tenantId, parcelId: field } });
        const entryId = await stocked(line.id);
        const recorded = await dayOf(entryId);
        await correctFarmActivity(ctxOf(farm), handle, { occurredOn: '2025-07-10' });
        const entry = await getLogEntry(ctxOf(farm), entryId);
        expect(await dayOf(entryId)).toBe(entry.occurredAt.toISOString().slice(0, 10));
        expect(await dayOf(entryId)).not.toBe(recorded);

        const again = await activityOn(farm, field, 'HARVEST', '2025-08-20T09:00:00Z');
        const secondId = await stocked(again.lineId);
        await markOperationParcel(ctxOf(farm), again.taskId, again.lineId, 'PENDING');
        await markOperationParcel(ctxOf(farm), again.taskId, again.lineId, 'DONE', null, undefined, {
            occurredAt: new Date('2025-08-25T09:00:00Z'),
        });
        expect(await dayOf(secondId)).toBe('2025-08-25');
    });
});

describeFn('the audit row of a lineage re-read', () => {
    const relink = (farm: Farm, parcelIds: string[]) =>
        runInTenantContext(ctxOf(farm), (db) =>
            relinkFieldHarvests(db, ctxOf(farm), { parcelIds, since: new Date('2025-01-01'), reason: 'test' }),
        );
    const lastRow = (farm: Farm) =>
        prisma.auditLog.findFirstOrThrow({
            where: { tenantId: farm.tenantId, action: 'HARVEST_LINEAGE_UPDATED' },
            orderBy: { createdAt: 'desc' },
        });

    it('names the lots that changed, not the ones that were only read', async () => {
        const farm = await makeFarm('auditlots');
        const [one, two] = [await makeParcel(farm, 'One'), await makeParcel(farm, 'Two')];
        await recordHarvest(farm, '2025-08-01T00:00:00Z', 'A', { parcelId: one });
        await recordHarvest(farm, '2025-08-02T00:00:00Z', 'B', { parcelId: one });
        const c = await recordHarvest(farm, '2025-08-03T00:00:00Z', 'C', { parcelId: two });
        await prisma.inventoryLot.update({
            where: { id: c.lotId },
            data: {
                attributesJson: {
                    harvestedFromParcelId: two,
                    derivationWindow: { version: 2, previousHarvestAt: '2020-01-01T00:00:00.000Z' },
                },
            },
        });
        expect(await relink(farm, [one, two])).toMatchObject({ lots: 1 });
        const row = await lastRow(farm);
        expect(row.entityId).toBe(c.lotId);
        const { data } = row.detailsJson as { data: Record<string, unknown> };
        expect(data).toMatchObject({ lotIds: [c.lotId], lotsChanged: 1 });
        expect(data).not.toHaveProperty('lotIdsTruncated');
    });

    it('says when it names only the first fifty', async () => {
        const farm = await makeFarm('auditmany');
        const field = await makeParcel(farm, 'Many');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'M', { parcelId: field });
        // Fifty more loads of the same entry, written straight into the ledger.
        await prisma.$executeRaw`
            INSERT INTO "InventoryLot" SELECT (jsonb_populate_record(l, jsonb_build_object(
                'id', l."id" || '-' || g, 'lotCode', l."lotCode" || '-' || g))).*
              FROM "InventoryLot" l, generate_series(1, 50) g WHERE l."id" = ${h.lotId}`;
        await prisma.$executeRaw`
            INSERT INTO "StockTransaction" SELECT (jsonb_populate_record(t, jsonb_build_object(
                'id', t."id" || '-' || g, 'lotId', t."lotId" || '-' || g))).*
              FROM "StockTransaction" t, generate_series(1, 50) g WHERE t."lotId" = ${h.lotId}`;
        await prisma.$executeRaw`
            UPDATE "InventoryLot" SET "attributesJson" =
                jsonb_set("attributesJson", '{derivationWindow,previousHarvestAt}', '"2020-01-01T00:00:00.000Z"')
             WHERE "tenantId" = ${farm.tenantId}`;
        expect(await relink(farm, [field])).toMatchObject({ lots: 51 });
        const { data } = (await lastRow(farm)).detailsJson as { data: { lotIds: string[] } };
        expect(data).toMatchObject({ lotsChanged: 51, lotIdsTruncated: true });
        expect(data.lotIds).toHaveLength(50);
    });
});

describeFn('two corrections of one harvest that overlap', () => {
    /** Until `n` transactions of this database wait for a lock. */
    async function waiting(n: number) {
        for (let i = 0; i < 150; i++) {
            const [row] = await prisma.$queryRaw<{ n: number }[]>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (row.n >= n) return;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`${n} writes never waited together, so they did not overlap`);
    }
    /** Both read the entry before either may change it; the first asked goes first. */
    async function overlapped(entryId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
        const both: Promise<unknown>[] = [];
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "LogEntry" WHERE "id" = ${entryId} FOR UPDATE`;
            both.push(first());
            await waiting(1);
            both.push(second());
            await waiting(2);
        }, { timeout: 15_000 });
        expect((await Promise.allSettled(both)).filter((r) => r.status === 'rejected')).toEqual([]);
    }

    it('leave the season labels of the date that stands', async () => {
        const farm = await makeFarm('overlap');
        const field = await makeParcel(farm, 'Overlap');
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const later = await recordHarvest(farm, '2026-08-01T00:00:00Z', 'H2', { parcelId: field });
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H1', { parcelId: field });

        // Moved past the later harvest and, by an edit that had already read it, back.
        await overlapped(
            h.entryId,
            () => updateLogEntry(ctxOf(farm), h.entryId, { occurredAt: '2027-01-01T00:00:00Z' }),
            () => updateLogEntry(ctxOf(farm), h.entryId, { occurredAt: '2025-08-01T00:00:00Z' }),
        );
        expect((await getLogEntry(ctxOf(farm), h.entryId)).occurredAt.toISOString()).toBe('2025-08-01T00:00:00.000Z');
        expect(await seasonOf(farm, h.lotId, input.lotId)).toBe('NO_EARLIER_HARVEST');
        expect(await seasonOf(farm, later.lotId, input.lotId)).toBe('OUTSIDE_SEASON');
    });

    it('also when the second one corrects the activity', async () => {
        const farm = await makeFarm('overlapact');
        const field = await makeParcel(farm, 'Overlap activity');
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const lot = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'L', { parcelId: field });
        const handle = randomUUID();
        await recordFarmActivity(ctxOf(farm), { kind: 'HARVEST', occurredOn: '2026-01-01', parcelIds: [field] }, handle);
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { tenantId: farm.tenantId, treatmentGroupId: handle } });

        // Moved before the lot's own harvest, which ends the input's season there,
        // and then after it again.
        await overlapped(
            entry.id,
            () => updateLogEntry(ctxOf(farm), entry.id, { occurredAt: '2025-06-01T00:00:00Z' }),
            () => correctFarmActivity(ctxOf(farm), handle, { occurredOn: '2026-02-01' }),
        );
        expect(await seasonOf(farm, lot.lotId, input.lotId)).toBe('NO_EARLIER_HARVEST');
    });
});
