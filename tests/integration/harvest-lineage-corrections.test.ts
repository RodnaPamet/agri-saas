/**
 * The lineage a harvest carries stays right when the records around it are not
 * tidy: several loads, dates typed as days, work recorded late, a corrected
 * date, a reopened line, a withdrawn or planned harvest, a purged task.
 *
 * What a food-safety recall reads is `LotLink`, which is append-only: a change
 * can add a missing link and label an old one, never remove it. Real Postgres,
 * through the product's own write paths (`./harvest-farm`).
 */
import { randomUUID } from 'crypto';
import { runInTenantContext } from '@/lib/db-context';
import { createLogEntry, deleteLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';
import {
    adjustStock,
    getLot,
    receiveStock,
    reconcileStockLedger,
    recordHarvestLot,
    traceLot,
    withdrawHarvestLot,
} from '@/app-layer/usecases/inventory';
import { bulkDeleteTask, deleteTask } from '@/app-layer/usecases/task';
import { recordFarmActivity } from '@/app-layer/usecases/farm-activity';
import { deleteDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { purgeSoftDeletedOlderThan } from '@/app-layer/jobs/data-lifecycle';
import { logEvent } from '@/app-layer/events/audit';
import { lockStockLedger } from '@/lib/inventory/stock-ledger';
import { makeRequestContext } from '../helpers/make-context';
import {
    TAG,
    activityOn,
    cleanUpFarms,
    consumeOn,
    ctxOf,
    describeFn,
    makeFarm,
    makeInputLot,
    makeParcel,
    onHand,
    parentsOf,
    planOn,
    prisma,
    recordHarvest,
    sellFrom,
    type Farm,
} from './harvest-farm';

afterAll(cleanUpFarms);

/** What the trace says about the link from `inputLotId` into `harvestLotId`. */
async function stepInto(f: Farm, harvestLotId: string, inputLotId: string) {
    const trace = await traceLot(ctxOf(f), harvestLotId);
    return trace.ancestors.find((a) => a.id === inputLotId)?.witness?.steps[0];
}
const seasonOf = async (f: Farm, h: string, i: string) => (await stepInto(f, h, i))?.seasonState;

describeFn('loads of one harvest share its inputs (owner decision 2026-12-24)', () => {
    test('three loads over two days all list the seed, and the next season does not', async () => {
        const farm = await makeFarm('loads');
        const field = await makeParcel(farm, `L-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        const next = await makeInputLot(farm, 'NEXT');
        await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');

        for (const [at, code] of [
            ['2025-07-20T10:00:00Z', 'A'],
            ['2025-07-20T15:00:00Z', 'B'],
            ['2025-07-21T09:00:00Z', 'C'],
        ]) {
            const { lotId } = await recordHarvest(farm, at, code, { parcelId: field });
            expect(await parentsOf(farm, lotId)).toEqual([seed.lotId]);
        }

        await consumeOn(farm, field, next.itemId, '2026-04-01T08:00:00Z');
        const later = await recordHarvest(farm, '2026-07-20T10:00:00Z', 'D', { parcelId: field });
        expect(await parentsOf(farm, later.lotId)).toEqual([next.lotId]);
        // …and its season began at the LAST load of the harvest before it.
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: later.lotId } });
        expect(lot.attributesJson).toMatchObject({
            derivationWindow: { previousHarvestAt: '2025-07-21T09:00:00.000Z' },
        });
    });

    test('a crop picked again after a spray keeps its seed; the 30 days run from the previous load', async () => {
        const farm = await makeFarm('picks');
        const field = await makeParcel(farm, `P-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        const spray = await makeInputLot(farm, 'SPRAY');
        const late = await makeInputLot(farm, 'LATE');
        await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');
        await recordHarvest(farm, '2025-06-01T00:00:00Z', 'P1', { parcelId: field });
        await consumeOn(farm, field, spray.itemId, '2025-06-10T08:00:00Z');

        // 25 days after the first pick, then 30 after the second (55 after the first).
        const p2 = await recordHarvest(farm, '2025-06-26T00:00:00Z', 'P2', { parcelId: field });
        const p3 = await recordHarvest(farm, '2025-07-26T00:00:00Z', 'P3', { parcelId: field });
        expect(await parentsOf(farm, p2.lotId)).toEqual([seed.lotId, spray.lotId].sort());
        expect(await parentsOf(farm, p3.lotId)).toEqual([seed.lotId, spray.lotId].sort());

        // 31 days after the last one is another harvest.
        await consumeOn(farm, field, late.itemId, '2025-08-01T08:00:00Z');
        const p4 = await recordHarvest(farm, '2025-08-26T00:00:00Z', 'P4', { parcelId: field });
        expect(await parentsOf(farm, p4.lotId)).toEqual([late.lotId]);
    });
});

describeFn('work is placed by the farm day it happened on', () => {
    test('field work on the day of a harvest typed as a date is that harvest’s', async () => {
        const farm = await makeFarm('day');
        const field = await makeParcel(farm, `D-${TAG}`);
        const input = await makeInputLot(farm, 'MORN');
        await consumeOn(farm, field, input.itemId, '2025-08-01T06:00:00Z');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
    });

    test('work recorded after the harvest, with its own earlier date, is linked to it', async () => {
        const farm = await makeFarm('late');
        const field = await makeParcel(farm, `T-${TAG}`);
        const input = await makeInputLot(farm, 'JULY');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([]);

        await consumeOn(farm, field, input.itemId, '2025-07-10T08:00:00Z');
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        expect(await prisma.auditLog.count({
            where: { tenantId: farm.tenantId, action: 'HARVEST_LINEAGE_UPDATED' },
        })).toBe(1);

        // Work dated after it is not.
        const after = await makeInputLot(farm, 'SEPT');
        await consumeOn(farm, field, after.itemId, '2025-09-10T08:00:00Z');
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
    });

    test('stock taken with the journal off still belongs to its field and its harvest', async () => {
        const farm = await makeFarm('nojournal');
        const field = await makeParcel(farm, `N-${TAG}`);
        const input = await makeInputLot(farm, 'NOJ');
        await prisma.tenantModuleSettings.create({
            data: { tenantId: farm.tenantId, enabledModules: ['INVENTORY'] },
        });
        await consumeOn(farm, field, input.itemId, '2025-06-01T08:00:00Z');
        const movement = await prisma.stockTransaction.findFirstOrThrow({
            where: { tenantId: farm.tenantId, type: 'CONSUMPTION' },
        });
        expect(movement.logEntryId).toBeNull();

        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        const trace = await traceLot(ctxOf(farm), input.lotId);
        expect(trace.root.fields.map((f) => f.id)).toEqual([field]);
    });
});

describeFn('what ends a season', () => {
    test('a harvest recorded as a farm activity does; until one is on record the trace says so', async () => {
        const farm = await makeFarm('activity');
        const field = await makeParcel(farm, `A-${TAG}`);
        const s1 = await makeInputLot(farm, 'S1');
        const s2 = await makeInputLot(farm, 'S2');
        await consumeOn(farm, field, s1.itemId, '2025-04-01T08:00:00Z');
        // Season 1 was harvested, but the record names no field.
        await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H1');
        await consumeOn(farm, field, s2.itemId, '2026-04-01T08:00:00Z');
        const h2 = await recordHarvest(farm, '2026-08-01T00:00:00Z', 'H2', { parcelId: field });
        expect(await parentsOf(farm, h2.lotId)).toEqual([s1.lotId, s2.lotId].sort());
        expect(await stepInto(farm, h2.lotId, s1.lotId)).toMatchObject({
            seasonBounded: true,
            seasonState: 'NO_EARLIER_HARVEST',
        });

        // The activity is recorded afterwards: season 2 now begins at it, and
        // season 1's input is labelled where it stands.
        const act = await activityOn(farm, field, 'HARVEST', '2025-08-01T00:00:00Z');
        expect(await seasonOf(farm, h2.lotId, s1.lotId)).toBe('OUTSIDE_SEASON');
        expect(await seasonOf(farm, h2.lotId, s2.lotId)).toBe('BOUNDED');

        // Taken back, it ends nothing again.
        await markOperationParcel(ctxOf(farm), act.taskId, act.lineId, 'PENDING');
        expect(await seasonOf(farm, h2.lotId, s1.lotId)).toBe('NO_EARLIER_HARVEST');

        // Done again on another day: one entry, on the new day.
        await markOperationParcel(ctxOf(farm), act.taskId, act.lineId, 'DONE', null, undefined, {
            occurredAt: new Date('2025-08-05T00:00:00Z'),
        });
        const entries = await prisma.logEntry.findMany({ where: { operationParcelId: act.lineId } });
        expect(entries.map((e) => e.occurredAt.toISOString())).toEqual(['2025-08-05T00:00:00.000Z']);
    });

    test('an activity within the gap is another record of the same harvest, not the end of it', async () => {
        const farm = await makeFarm('samecut');
        const field = await makeParcel(farm, `S-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');
        await activityOn(farm, field, 'HARVEST', '2025-07-30T00:00:00Z');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([seed.lotId]);
    });

    test.each(['deleteTask', 'bulkDeleteTask'] as const)(
        'a harvest job marked done by mistake ends nothing once its task is deleted (%s)',
        async (how) => {
            const farm = await makeFarm(how.toLowerCase());
            const ctx = ctxOf(farm);
            const field = await makeParcel(farm, `W-${TAG}`);
            const seed = await makeInputLot(farm, 'SEED');
            const spray = await makeInputLot(farm, 'SPRAY');
            await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');
            const sprayed = await consumeOn(farm, field, spray.itemId, '2025-04-10T08:00:00Z');
            const mistake = await activityOn(farm, field, 'HARVEST', '2025-05-01T08:00:00Z');
            const real = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'REAL', { parcelId: field });
            expect(await parentsOf(farm, real.lotId)).toEqual([]);

            if (how === 'deleteTask') {
                await deleteTask(ctx, mistake.taskId);
                expect(await parentsOf(farm, real.lotId)).toEqual([seed.lotId, spray.lotId].sort());
            } else {
                // The spray goes in the same call: given back, so not an input.
                await bulkDeleteTask(ctx, [sprayed.taskId, mistake.taskId]);
                expect(await onHand(spray.lotId)).toBe(1000);
                expect(await parentsOf(farm, real.lotId)).toEqual([seed.lotId]);
            }
            const next = await recordHarvest(farm, '2025-08-02T00:00:00Z', 'NEXT', { parcelId: field });
            expect(await parentsOf(farm, next.lotId)).toContain(seed.lotId);
            const trace = await traceLot(ctx, seed.lotId);
            expect(trace.descendants.map((d) => d.id).sort()).toEqual([real.lotId, next.lotId].sort());
        },
    );

    test('a planned harvest records no stock, and one stored before that rule ends nothing', async () => {
        const farm = await makeFarm('planned');
        const field = await makeParcel(farm, `Q-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');

        await expect(
            createLogEntry(ctxOf(farm), {
                type: 'HARVEST',
                status: 'PLANNED',
                title: 'Planned',
                occurredAt: '2025-08-01T00:00:00Z',
                harvest: { itemId: farm.produceItemId, quantity: 5, parcelId: field, recordYield: true },
            }),
        ).rejects.toMatchObject({ code: 'HARVEST_OUTPUT_NEEDS_DONE', status: 400 });
        expect(await prisma.logEntry.count({ where: { tenantId: farm.tenantId, type: 'HARVEST' } })).toBe(0);
        expect(await prisma.inventoryLot.count({ where: { tenantId: farm.tenantId, itemId: farm.produceItemId } })).toBe(0);
        expect(await prisma.yieldRecord.count({ where: { tenantId: farm.tenantId } })).toBe(0);

        // One the old code let through.
        const old = await recordHarvest(farm, '2025-06-01T00:00:00Z', 'OLD', { parcelId: field });
        await prisma.logEntry.update({ where: { id: old.entryId }, data: { status: 'PLANNED' } });
        const real = await recordHarvest(farm, '2025-08-05T00:00:00Z', 'REAL', { parcelId: field });
        expect(await parentsOf(farm, real.lotId)).toEqual([seed.lotId]);
    });

    test('a harvest reads its season only once it holds the farm’s stock', async () => {
        // Today a journal create happens to be serialised earlier, by the audit
        // row it writes first; the season must not depend on that. So the two
        // entries exist already, and only the lots are recorded at once.
        const farm = await makeFarm('race');
        const field = await makeParcel(farm, `R-${TAG}`);
        const s1 = await makeInputLot(farm, 'S1');
        await consumeOn(farm, field, s1.itemId, '2025-04-01T08:00:00Z');
        const ctx = ctxOf(farm);
        const entryAt = (at: string) =>
            createLogEntry(ctx, { type: 'HARVEST', title: at, occurredAt: at }).then((e) => ({ id: e.id, at: new Date(at) }));
        const e25 = await entryAt('2025-08-01T00:00:00Z');
        const e26 = await entryAt('2026-08-01T00:00:00Z');
        const mint = (db: Parameters<typeof recordHarvestLot>[0], entry: { id: string; at: Date }) =>
            recordHarvestLot(db, ctx, {
                logEntryId: entry.id, itemId: farm.produceItemId, quantity: 1, parcelId: field, harvestedAt: entry.at,
            });

        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const first = runInTenantContext(ctx, async (db) => {
            await mint(db, e25);
            held();
            await released;
        });
        await holding;
        const second = runInTenantContext(ctx, (db) => mint(db, e26));
        await new Promise((resolve) => setTimeout(resolve, 400));
        release();
        await first;
        const { lotId } = await second;

        expect(await parentsOf(farm, lotId!)).toEqual([]);
        const lot = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId! } });
        expect(lot.attributesJson).toMatchObject({
            derivationWindow: { previousHarvestAt: '2025-08-01T00:00:00.000Z' },
        });
    });
});

describeFn('corrections re-read the season', () => {
    test('a harvest whose date is corrected gains its real season and labels the old links', async () => {
        const farm = await makeFarm('redate');
        const field = await makeParcel(farm, `C-${TAG}`);
        const y25 = await makeInputLot(farm, 'Y25');
        const y26 = await makeInputLot(farm, 'Y26');
        const named = await makeInputLot(farm, 'NAMED');
        await consumeOn(farm, field, y25.itemId, '2025-04-01T08:00:00Z');
        await recordHarvest(farm, '2025-07-01T00:00:00Z', 'H25', { parcelId: field });
        await consumeOn(farm, field, y26.itemId, '2026-04-01T08:00:00Z');
        const h = await recordHarvest(farm, '2025-07-20T00:00:00Z', 'TYPO', {
            parcelId: field, sourceLotIds: [named.lotId],
        });
        expect(await parentsOf(farm, h.lotId)).toEqual([y25.lotId, named.lotId].sort());

        await updateLogEntry(ctxOf(farm), h.entryId, { occurredAt: '2026-08-01T00:00:00Z' });
        expect(await parentsOf(farm, h.lotId)).toEqual([y25.lotId, y26.lotId, named.lotId].sort());
        expect(await stepInto(farm, h.lotId, y26.lotId)).toMatchObject({ seasonBounded: true, seasonState: 'BOUNDED' });
        expect(await stepInto(farm, h.lotId, y25.lotId)).toMatchObject({
            seasonBounded: false,
            seasonState: 'OUTSIDE_SEASON',
        });
        // A source a person named is nobody's season to judge.
        expect(await stepInto(farm, h.lotId, named.lotId)).toMatchObject({ seasonBounded: true, seasonState: 'CHOSEN' });
        // From the input's side the same link reads the same.
        const down = await traceLot(ctxOf(farm), y25.lotId);
        expect(down.descendants.find((d) => d.id === h.lotId)!.witness!.steps[0].seasonState).toBe('OUTSIDE_SEASON');
    });

    test('an application moved into a season is linked, and moved out of it is labelled', async () => {
        const farm = await makeFarm('move');
        const field = await makeParcel(farm, `M-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const { lineId } = await consumeOn(farm, field, input.itemId, '2025-09-01T08:00:00Z');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([]);
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });

        await updateLogEntry(ctxOf(farm), entry.id, { occurredAt: '2025-06-01T08:00:00Z' });
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        await updateLogEntry(ctxOf(farm), entry.id, { occurredAt: '2025-10-01T08:00:00Z' });
        expect(await seasonOf(farm, h.lotId, input.lotId)).toBe('OUTSIDE_SEASON');
    });

    test('an earlier harvest typed in later labels what the later one had claimed', async () => {
        const farm = await makeFarm('order');
        const field = await makeParcel(farm, `O-${TAG}`);
        const s1 = await makeInputLot(farm, 'S1');
        await consumeOn(farm, field, s1.itemId, '2025-04-01T08:00:00Z');
        const h2 = await recordHarvest(farm, '2026-08-01T00:00:00Z', 'H2', { parcelId: field });
        expect(await seasonOf(farm, h2.lotId, s1.lotId)).toBe('NO_EARLIER_HARVEST');
        const h1 = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H1', { parcelId: field });
        expect(await parentsOf(farm, h1.lotId)).toEqual([s1.lotId]);
        expect(await seasonOf(farm, h2.lotId, s1.lotId)).toBe('OUTSIDE_SEASON');
    });

    test('a line reopened stops counting, and completed again it counts on its new day', async () => {
        const farm = await makeFarm('reopen');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `E-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const { taskId, lineId } = await consumeOn(farm, field, input.itemId, '2025-07-01T08:00:00Z');
        const before = await recordHarvest(farm, '2025-07-10T00:00:00Z', 'H0', { parcelId: field });
        expect(await seasonOf(farm, before.lotId, input.lotId)).toBe('NO_EARLIER_HARVEST');

        await markOperationParcel(ctx, taskId, lineId, 'PENDING');
        expect(await seasonOf(farm, before.lotId, input.lotId)).toBe('OUTSIDE_SEASON');
        const h1 = await recordHarvest(farm, '2025-07-15T00:00:00Z', 'H1', { parcelId: field });
        expect(await parentsOf(farm, h1.lotId)).toEqual([]);

        await markOperationParcel(ctx, taskId, lineId, 'DONE', null, undefined, {
            occurredAt: new Date('2025-09-01T08:00:00Z'),
        });
        const entries = await prisma.logEntry.findMany({ where: { operationParcelId: lineId } });
        expect(entries.map((e) => e.occurredAt.toISOString())).toEqual(['2025-09-01T08:00:00.000Z']);
        // Given back when the line was reopened and taken again now: once, never twice.
        expect(await onHand(input.lotId)).toBe(998);
        const updates = await prisma.auditLog.findMany({
            where: { tenantId: farm.tenantId, entityId: entries[0].id, action: 'UPDATE' },
        });
        expect(updates.map((u) => u.detailsJson)).toContainEqual(
            expect.objectContaining({
                before: { occurredAt: '2025-07-01T08:00:00.000Z' },
                after: { occurredAt: '2025-09-01T08:00:00.000Z' },
            }),
        );

        const h2 = await recordHarvest(farm, '2026-07-15T00:00:00Z', 'H2', { parcelId: field });
        expect(await parentsOf(farm, h2.lotId)).toEqual([input.lotId]);
        expect((await traceLot(ctx, input.lotId)).root.fields.map((f) => f.id)).toEqual([field]);
        // Not done after all: the product is back in the store, so the lot was
        // used on no field, and the link that cannot be deleted says so.
        await markOperationParcel(ctx, taskId, lineId, 'SKIPPED');
        expect(await onHand(input.lotId)).toBe(1000);
        expect((await traceLot(ctx, input.lotId)).root.fields).toEqual([]);
        expect(await seasonOf(farm, h2.lotId, input.lotId)).toBe('OUTSIDE_SEASON');
    });
});

describeFn('withdrawing a harvest recorded by mistake', () => {
    test('writes off the stock, frees the season for the real harvest, and is safe to repeat', async () => {
        const farm = await makeFarm('withdraw');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `W-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        await consumeOn(farm, field, seed.itemId, '2025-04-01T08:00:00Z');
        const mistake = await recordHarvest(farm, '2025-06-01T00:00:00Z', 'WRONG', { parcelId: field, recordYield: true });
        await adjustStock(ctx, mistake.lotId, -40, 'moved');
        // Recorded BEFORE the mistake is noticed: it lost the seed to it.
        const real = await recordHarvest(farm, '2025-08-10T00:00:00Z', 'REAL', { parcelId: field });
        expect(await parentsOf(farm, real.lotId)).toEqual([]);

        const res = await withdrawHarvestLot(ctx, mistake.lotId, 'друго поле');
        expect(res).toMatchObject({ writtenOff: 60, quantityOnHand: 0, alreadyWithdrawn: false });
        expect(res.yieldRecordId).toEqual(expect.any(String));
        expect(await parentsOf(farm, real.lotId)).toEqual([seed.lotId]);

        const lot = await getLot(ctx, mistake.lotId);
        expect(lot).toMatchObject({ quantityOnHand: 0, isHarvest: true, withdrawnAt: res.withdrawnAt });
        expect(lot.ledger.find((l) => l.quantityDelta === -60)).toMatchObject({ type: 'ADJUSTMENT', reason: 'друго поле' });
        const down = await traceLot(ctx, seed.lotId);
        expect(down.descendants.map((d) => [d.id, d.withdrawnAt])).toEqual(
            expect.arrayContaining([[mistake.lotId, res.withdrawnAt], [real.lotId, null]]),
        );
        const audit = await prisma.auditLog.findMany({
            where: { tenantId: farm.tenantId, action: 'HARVEST_LOT_WITHDRAWN' },
        });
        expect(audit).toHaveLength(1);
        expect(audit[0].detailsJson).toMatchObject({ data: { writtenOff: 60, parcelId: field } });

        const again = await withdrawHarvestLot(ctx, mistake.lotId, 'пак');
        expect(again).toMatchObject({ writtenOff: 0, alreadyWithdrawn: true, withdrawnAt: res.withdrawnAt });
        expect(await prisma.stockTransaction.count({ where: { lotId: mistake.lotId } })).toBe(3);

        for (const write of [() => receiveStock(ctx, mistake.lotId, 5), () => adjustStock(ctx, mistake.lotId, 5, 'x')]) {
            await expect(write()).rejects.toMatchObject({ code: 'LOT_WITHDRAWN', status: 409 });
        }
    });

    test('refuses what is not a harvest, an empty reason, a reader and another farm', async () => {
        const farm = await makeFarm('wrefuse');
        const other = await makeFarm('wother');
        const input = await makeInputLot(farm, 'IN');
        const h = await recordHarvest(farm, '2025-06-01T00:00:00Z', 'H');
        await expect(withdrawHarvestLot(ctxOf(farm), input.lotId, 'x')).rejects.toMatchObject({ code: 'LOT_NOT_A_HARVEST' });
        await expect(withdrawHarvestLot(ctxOf(farm), h.lotId, '  ')).rejects.toMatchObject({ code: 'WITHDRAW_REASON_REQUIRED' });
        await expect(withdrawHarvestLot(ctxOf(other), h.lotId, 'x')).rejects.toMatchObject({ code: 'LOT_NOT_FOUND' });
        const reader = makeRequestContext('READER', { userId: farm.ownerId, tenantId: farm.tenantId, tenantSlug: farm.slug });
        await expect(withdrawHarvestLot(reader, h.lotId, 'x')).rejects.toMatchObject({ status: 403 });
        expect((await getLot(ctxOf(farm), h.lotId)).withdrawnAt).toBeNull();
    });
});

describeFn('deleting an entry', () => {
    test('of a withdrawn harvest: goes when nothing had left its lot, and stays when something had', async () => {
        const farm = await makeFarm('wdelete');
        const ctx = ctxOf(farm);
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H');
        await sellFrom(farm, h.lotId, 30);
        await withdrawHarvestLot(ctx, h.lotId, 'wrong field');
        // Says it is withdrawn already, not to withdraw it.
        await expect(deleteLogEntry(ctx, h.entryId)).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_WITHDRAWN', status: 409, details: { lotId: h.lotId },
        });
        expect(await prisma.logEntry.count({ where: { id: h.entryId } })).toBe(1);

        const untouched = await recordHarvest(farm, '2025-08-02T00:00:00Z', 'U');
        await withdrawHarvestLot(ctx, untouched.lotId, 'typed twice');
        await deleteLogEntry(ctx, untouched.entryId);
        // Written off by the withdrawal, and not a second time by the deletion.
        expect(await onHand(untouched.lotId)).toBe(0);
        await expect(getLot(ctx, untouched.lotId)).rejects.toMatchObject({ code: 'LOT_NOT_FOUND' });
        expect((await reconcileStockLedger(ctx)).balances.drift).toEqual([]);
    });

    // Changed 2026-12-25: every entry that moved stock used to be refused. What
    // was used now goes back with the entry (#3918); a harvest is refused only
    // once its lot has given something out.
    test('used stock comes back once, a harvest goes with its stock, and both seasons are read again', async () => {
        const farm = await makeFarm('delete');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `X-${TAG}`);
        const seed = await makeInputLot(farm, 'SEED');
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, seed.itemId, '2025-03-01T08:00:00Z');
        const { lineId } = await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const spray = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });
        // Typed by mistake: it cut the real harvest off from the spring's work.
        const wrong = await recordHarvest(farm, '2025-05-01T00:00:00Z', 'WRONG', { parcelId: field });
        const real = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'REAL', { parcelId: field });
        expect(await parentsOf(farm, real.lotId)).toEqual([]);

        await adjustStock(ctx, wrong.lotId, 25, 'weighed again');
        await deleteLogEntry(ctx, wrong.entryId);
        expect(await onHand(wrong.lotId)).toBe(0);
        expect(await parentsOf(farm, real.lotId)).toEqual([seed.lotId, input.lotId].sort());

        await deleteLogEntry(ctx, spray.id);
        expect(await onHand(input.lotId)).toBe(1000);
        expect(await onHand(seed.lotId)).toBe(998);
        expect(await seasonOf(farm, real.lotId, input.lotId)).toBe('OUTSIDE_SEASON');
        expect(await seasonOf(farm, real.lotId, seed.lotId)).toBe('NO_EARLIER_HARVEST');
        expect((await traceLot(ctx, input.lotId)).root.fields).toEqual([]);

        await sellFrom(farm, real.lotId, 40);
        await expect(deleteLogEntry(ctx, real.entryId)).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_HAS_LOT', status: 409, details: { lotId: real.lotId },
        });
        expect(await onHand(real.lotId)).toBe(60);
        const ledger = await reconcileStockLedger(ctx);
        expect(ledger).toMatchObject({ valid: true, balances: { healthy: true, drift: [], negative: [] } });
    });

    test('a harvest the farm has counted since stays: the count vouches for what is on the shelf', async () => {
        const farm = await makeFarm('counted');
        const ctx = ctxOf(farm);
        const countFrom = (days: number) => prisma.tenant.update({
            where: { id: farm.tenantId }, data: { stockUseFrom: new Date(Date.now() + days * 86_400_000) },
        });
        const { itemId } = await makeInputLot(farm, 'OWNSEED');
        const seed = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'SEED', { itemId });
        const wheat = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'WHEAT');
        await countFrom(2);
        await expect(deleteLogEntry(ctx, seed.entryId)).rejects.toMatchObject({ code: 'JOURNAL_HARVEST_HAS_LOT' });
        expect(await onHand(seed.lotId)).toBe(100);
        // Harvested produce is in no count, so nothing vouches for it.
        await deleteLogEntry(ctx, wheat.entryId);
        expect(await onHand(wheat.lotId)).toBe(0);
        // Typed after the count, whatever day it says: the count never saw it.
        await countFrom(-2);
        await deleteLogEntry(ctx, seed.entryId);
        expect(await onHand(seed.lotId)).toBe(0);
    });

    test('a harvest with inventory off mints no lot; its yield goes with the entry', async () => {
        const farm = await makeFarm('yieldonly');
        const ctx = ctxOf(farm);
        await prisma.tenantModuleSettings.create({
            data: { tenantId: farm.tenantId, enabledModules: ['JOURNAL', 'GRAIN'] },
        });
        const entry = await createLogEntry(ctx, {
            type: 'HARVEST', title: 'Yield only', occurredAt: '2025-08-02T00:00:00Z',
            harvest: { itemId: farm.produceItemId, quantity: 1000, recordYield: true },
        });
        const yielded = await prisma.yieldRecord.findFirstOrThrow({ where: { logEntryId: entry.id } });
        await expect(deleteLogEntry(ctx, entry.id)).resolves.toEqual({ success: true });
        const left = await prisma.yieldRecord.findUniqueOrThrow({ where: { id: yielded.id } });
        expect(left).toMatchObject({ tenantId: farm.tenantId, deletedAt: expect.any(Date) });
    });
});

describeFn('a deleted task keeps telling a recall where its stock went', () => {
    test('the purge leaves a task whose use stands and takes one that moved none or gave it back', async () => {
        const farm = await makeFarm('purge');
        const field = await makeParcel(farm, `G-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const used = await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const idle = await planOn(farm, field, input.itemId);
        // Deleted by the farmer, who got the product back; `used` is a task
        // deleted before deletion did that.
        const returned = await consumeOn(farm, field, input.itemId, '2025-04-02T08:00:00Z');
        await deleteTask(ctxOf(farm), returned.taskId);
        expect(await onHand(input.lotId)).toBe(998);
        const all = [used.taskId, idle.taskId, returned.taskId];
        await prisma.task.updateMany({
            where: { id: { in: all } },
            data: { deletedAt: new Date(Date.now() - 100 * 86_400_000) },
        });

        const results = await purgeSoftDeletedOlderThan({ tenantId: farm.tenantId });
        expect(results.find((r) => r.model === 'Task')).toMatchObject({ scanned: 3, purged: 2, stillReferenced: 1 });
        expect(await prisma.task.findMany({ where: { id: { in: all } }, select: { id: true } })).toEqual([{ id: used.taskId }]);

        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        const trace = await traceLot(ctxOf(farm), input.lotId);
        expect(trace.root.fields.map((f) => f.id)).toEqual([field]);
    });
});

describeFn('a mark dated by the phone that made it', () => {
    const day = 86_400_000;
    /** Mark a line of a job made ten days ago, with the phone's clock at `claimedAt`. */
    async function mark(suffix: string, claimedAt: Date) {
        const farm = await makeFarm(suffix);
        const field = await makeParcel(farm, `C-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const { taskId, lineId } = await planOn(farm, field, input.itemId);
        await prisma.task.update({ where: { id: taskId }, data: { createdAt: new Date(Date.now() - 10 * day) } });
        await markOperationParcel(ctxOf(farm), taskId, lineId, 'DONE', null, undefined, { claimedAt });
        const line = await prisma.operationParcel.findUniqueOrThrow({ where: { id: lineId } });
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });
        const audit = await prisma.auditLog.findFirstOrThrow({
            where: { tenantId: farm.tenantId, action: 'OPERATION_PARCEL_MARKED', entityId: lineId },
        });
        return { line, entry, audit };
    }

    test('keeps the time it was pressed, days before it arrived', async () => {
        const pressed = new Date(Date.now() - 3 * day);
        const { line, entry } = await mark('clockok', pressed);
        expect(line.completedAt).toEqual(pressed);
        expect(entry.occurredAt).toEqual(pressed);
    });

    test.each([
        ['set to last year', 'clockold', -365 * day],
        ['running ahead', 'clocknew', 30 * day],
    ])('a clock %s dates the work now, and the audit keeps what it said', async (_what, suffix, offset) => {
        const before = Date.now();
        const claimed = new Date(before + offset);
        const { line, entry, audit } = await mark(suffix, claimed);
        for (const at of [line.completedAt!, entry.occurredAt]) {
            expect(at.getTime()).toBeGreaterThanOrEqual(before);
            expect(at.getTime()).toBeLessThanOrEqual(Date.now());
        }
        expect(audit.detailsJson).toMatchObject({
            claimedAtIso: claimed.toISOString(),
            after: { completedAt: line.completedAt!.toISOString() },
        });
    });
});

describeFn('writes on one farm at the same moment do not deadlock', () => {
    /** Until some transaction of this database waits for a lock. */
    async function somebodyWaits() {
        for (let i = 0; i < 100; i++) {
            const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (n > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('the second write never waited, so the two did not overlap');
    }

    test.each(['correct a date', 'withdraw a harvest', 'delete a harvest activity', 'adjust stock'] as const)(
        'an audited stock write and one to %s both land, with their audit rows',
        async (what) => {
            const farm = await makeFarm(`lock${what.replace(/ /g, '')}`);
            const ctx = ctxOf(farm);
            const field = await makeParcel(farm, `K-${TAG}`);
            const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
            const handle = `${farm.slug}-act`;
            await recordFarmActivity(ctx, { kind: 'HARVEST', occurredOn: '2025-07-01', parcelIds: [field] }, handle);
            const second = {
                'correct a date': () => updateLogEntry(ctx, h.entryId, { occurredAt: '2025-08-02T00:00:00Z' }),
                'withdraw a harvest': () => withdrawHarvestLot(ctx, h.lotId, 'wrong field'),
                'delete a harvest activity': () => deleteDiaryTreatment(ctx, handle),
                'adjust stock': () => adjustStock(ctx, h.lotId, -1, 'count'),
            }[what];
            const written = { 'correct a date': 'UPDATE', 'withdraw a harvest': 'HARVEST_LOT_WITHDRAWN',
                'delete a harvest activity': 'ENTITY_DELETED', 'adjust stock': 'STOCK_ADJUSTED' }[what];
            const rows = () => prisma.auditLog.count({ where: { tenantId: farm.tenantId, action: written } });
            const rowsBefore = await rows();

            // A write that has the farm's stock and has not yet written its audit
            // row. A second one that took the audit lock first would wait here for
            // the stock while this waits for the audit lock.
            let held!: () => void;
            const holding = new Promise<void>((resolve) => (held = resolve));
            const first = runInTenantContext(ctx, async (db) => {
                await lockStockLedger(db, ctx);
                held();
                await somebodyWaits();
                await logEvent(db, ctx, {
                    action: 'OPERATION_PARCEL_MARKED', entityType: 'OperationParcel', entityId: 'x',
                    detailsJson: { category: 'status_change', entityName: 'OperationParcel', toStatus: 'DONE' },
                });
            });
            await holding;
            const results = await Promise.allSettled([first, second()]);
            expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
            expect(await rows()).toBeGreaterThan(rowsBefore);
        },
    );

    // Why the stock lock comes BEFORE the audit lock: most writes change a row and
    // then audit it. A stock write that held the audit lock while it waited for
    // that row would never get it.
    test('a lot whose row is being changed, and a stock write on it, both land', async () => {
        const farm = await makeFarm('lotrow');
        const ctx = ctxOf(farm);
        const input = await makeInputLot(farm, 'IN');
        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        const first = runInTenantContext(ctx, async (db) => {
            await db.inventoryLot.updateMany({ where: { id: input.lotId, tenantId: farm.tenantId }, data: { unitCostAmount: 3 } });
            held();
            await somebodyWaits();
            await logEvent(db, ctx, {
                action: 'UPDATE', entityType: 'InventoryLot', entityId: input.lotId,
                detailsJson: { category: 'entity_lifecycle', entityName: 'InventoryLot', operation: 'updated' },
            });
        });
        await holding;
        const results = await Promise.allSettled([first, adjustStock(ctx, input.lotId, -1, 'count')]);
        expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
        expect(await onHand(input.lotId)).toBe(999);
    });

    test('an entry re-dated by hand while its line is completed again: both land', async () => {
        const farm = await makeFarm('redatelock');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `D-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        for (let i = 0; i < 6; i++) {
            const { taskId, lineId } = await consumeOn(farm, field, input.itemId, '2025-05-01T08:00:00Z');
            const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });
            await markOperationParcel(ctx, taskId, lineId, 'PENDING');
            const results = await Promise.allSettled([
                markOperationParcel(ctx, taskId, lineId, 'DONE', null, undefined, { occurredAt: new Date('2025-05-20T08:00:00Z') }),
                updateLogEntry(ctx, entry.id, { occurredAt: '2025-05-10T08:00:00Z' }),
            ]);
            expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
        }
        expect(await onHand(input.lotId)).toBe(1000 - 6 * 2);
    });

    test('lines marked done while dates are corrected: every one succeeds', async () => {
        const farm = await makeFarm('storm');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `S-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const N = 12;
        const done = [];
        const planned = [];
        for (let i = 0; i < N; i++) {
            const { lineId } = await consumeOn(farm, field, input.itemId, '2025-05-01T08:00:00Z');
            done.push(await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } }));
            planned.push(await planOn(farm, field, input.itemId));
        }
        for (let i = 0; i < N; i += 4) {
            const results = await Promise.allSettled([
                ...planned.slice(i, i + 4).map((l) => markOperationParcel(ctx, l.taskId, l.lineId, 'DONE')),
                ...done.slice(i, i + 4).map((e) => updateLogEntry(ctx, e.id, { occurredAt: '2025-06-01T08:00:00Z' })),
            ]);
            expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
        }
    }, 60_000);

    test('moving the date of a plain note does not wait for the farm’s stock', async () => {
        const farm = await makeFarm('note');
        const ctx = ctxOf(farm);
        const note = await createLogEntry(ctx, { type: 'OBSERVATION', title: 'Rust', occurredAt: '2025-05-01T00:00:00Z' });
        await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stock:${farm.tenantId}`}))`;
            const moved = await Promise.race([
                updateLogEntry(ctx, note.id, { occurredAt: '2025-05-02T00:00:00Z' }).then(() => 'saved'),
                new Promise((resolve) => setTimeout(() => resolve('waited'), 2_500)),
            ]);
            expect(moved).toBe('saved');
        });
    });
});

describeFn('a cut is said, never silent', () => {
    /** Bulk rows straight into the ledger: the product would take minutes to write them. */
    const rawConsumption = (columns: string, from: string, params: unknown[]) =>
        prisma.$executeRawUnsafe(
            `INSERT INTO "StockTransaction" ("id","tenantId","lotId","type","quantityDelta","unitId","occurredAt","logEntryId","entryHash")
             SELECT ${columns} ${from}`,
            ...params,
        );

    test('a lot used 600 times on one field still lists the field it was used on once, earlier', async () => {
        const farm = await makeFarm('fields');
        const a = await makeParcel(farm, `FA-${TAG}`);
        const b = await makeParcel(farm, `FB-${TAG}`);
        const input = await makeInputLot(farm, 'BULK');
        await consumeOn(farm, b, input.itemId, '2024-04-01T08:00:00Z');
        const { lineId } = await consumeOn(farm, a, input.itemId, '2025-04-01T08:00:00Z');
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });
        await rawConsumption(
            `'${randomUUID()}-' || n, $1, $2, 'CONSUMPTION', -1, $3, now() + interval '1 day', $4, 'h'`,
            'FROM generate_series(1, 600) n',
            [farm.tenantId, input.lotId, farm.unitLId, entry.id],
        );
        const trace = await traceLot(ctxOf(farm), input.lotId);
        expect(trace.root.fields.map((f) => f.id).sort()).toEqual([a, b].sort());
        expect(trace.fieldsTruncated).toBe(false);
    });

    test('more than 5,000 (lot, field) pairs is reported', async () => {
        const farm = await makeFarm('pairs');
        const field = await makeParcel(farm, `PP-${TAG}`);
        const input = await makeInputLot(farm, 'WIDE');
        const { taskId } = await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const p = `pp-${randomUUID().slice(0, 8)}-`;
        await prisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","updatedAt")
             SELECT $1 || n, $2, $3, 'P' || n, now() FROM generate_series(1, 5000) n`,
            p, farm.tenantId, farm.locationId,
        );
        await prisma.$executeRawUnsafe(
            `INSERT INTO "OperationParcel" ("id","tenantId","taskId","parcelId","status","updatedAt")
             SELECT $1 || n, $2, $3, $1 || n, 'DONE', now() FROM generate_series(1, 5000) n`,
            p, farm.tenantId, taskId,
        );
        await prisma.$executeRawUnsafe(
            `INSERT INTO "StockTransaction" ("id","tenantId","lotId","type","quantityDelta","unitId","occurredAt","entryHash","idempotencyKey")
             SELECT $1 || n, $2, $3, 'CONSUMPTION', -1, $4, now(), 'h', 'spray:' || $1 || n FROM generate_series(1, 5000) n`,
            p, farm.tenantId, input.lotId, farm.unitLId,
        );
        // 5,000 rows in one insert are planned as if there were a handful, and on
        // a busy machine the read then passes the 5 s transaction. Autovacuum
        // corrects that in a database that is not three seconds old.
        await prisma.$executeRawUnsafe('ANALYZE "StockTransaction", "OperationParcel", "Parcel"');
        const trace = await traceLot(ctxOf(farm), input.lotId);
        expect(trace.fieldsTruncated).toBe(true);
        expect(trace.root.fields).toHaveLength(5000);
        // The statement about LOTS is unaffected.
        expect(trace.completeness.downstream.status).toBe('COMPLETE');
    });

    test('a harvest with more input lots than it links is not traced as complete', async () => {
        const farm = await makeFarm('cut');
        const field = await makeParcel(farm, `CU-${TAG}`);
        const input = await makeInputLot(farm, 'ONE');
        const { lineId } = await consumeOn(farm, field, input.itemId, '2025-04-01T08:00:00Z');
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: lineId } });
        const l = `cut-${randomUUID().slice(0, 8)}-`;
        await prisma.$executeRawUnsafe(
            `INSERT INTO "InventoryLot" ("id","tenantId","itemId","lotCode","unitId","updatedAt")
             SELECT $1 || n, $2, $3, $1 || n, $4, now() FROM generate_series(1, 500) n`,
            l, farm.tenantId, input.itemId, farm.unitLId,
        );
        await rawConsumption(
            `$5 || n, $1, $5 || n, 'CONSUMPTION', -1, $3, now(), $4, $2`,
            'FROM generate_series(1, 500) n',
            [farm.tenantId, 'h', farm.unitLId, entry.id, l],
        );
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toHaveLength(500);
        const trace = await traceLot(ctxOf(farm), h.lotId);
        expect(trace.completeness).toEqual({
            upstream: { status: 'TRUNCATED', reasons: ['DERIVATION'] },
            downstream: { status: 'COMPLETE', reasons: [] },
        });
    });
});
