/**
 * The lot trace follows every write that moves stock, not only the mark that
 * completes a line.
 *
 * A use can reach the ledger long after the work: a delivery typed late, the
 * farm's first count, a corrected product. Each of them may land in a season
 * already harvested, and the harvest's lot has to gain the input — or a recall
 * of that input misses the grain. The other way round, stock given back must
 * leave the trace, and a withdrawn harvest must neither take nor give stock.
 *
 * Real Postgres, through the product's own write paths (`./harvest-farm`).
 */
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransactions } from '@/lib/inventory/stock-ledger';
import { correctDiaryTreatment, deleteDiaryTreatment, recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import {
    adjustStock,
    createLot,
    getLot,
    receiveStock,
    reconcileStockLedger,
    traceLot,
    withdrawHarvestLot,
} from '@/app-layer/usecases/inventory';
import { deleteLogEntry } from '@/app-layer/usecases/journal';
import { getStockCount, recordStockCount } from '@/app-layer/usecases/stock-count';
import { deleteTask } from '@/app-layer/usecases/task';
import {
    TAG, cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, onHand, parentsOf, prisma,
    recordHarvest, type Farm,
} from './harvest-farm';

afterAll(cleanUpFarms);

const makeProduct = (f: Farm, name: string) =>
    prisma.item.create({
        data: { tenantId: f.tenantId, name: `${name} ${f.slug}`, category: 'FERTILIZER', defaultUnitId: f.unitLId },
        select: { id: true },
    }).then((i) => i.id);

const spray = (f: Farm, parcelIds: string[], productItemId: string, occurredOn: string, handle: string = randomUUID()) =>
    recordDiaryTreatment(ctxOf(f), {
        kind: 'SPRAY', occurredOn, parcelIds, productItemId, doseValue: 1, doseUnitId: f.unitRateId,
        targetNote: 'Rust', applicationTechnique: 'boom-sprayer',
    }, handle).then(() => handle);

/** What the trace of a harvest says about the link from an input lot. */
const seasonOf = async (f: Farm, harvestLotId: string, inputLotId: string) =>
    (await traceLot(ctxOf(f), harvestLotId)).ancestors.find((a) => a.id === inputLotId)?.witness?.steps[0].seasonState;

const healthy = async (f: Farm) =>
    expect(await reconcileStockLedger(ctxOf(f))).toMatchObject({ valid: true, balances: { drift: [], negative: [] } });

describeFn('stock that is posted late still reaches the harvest it belongs to', () => {
    test('work completed before its delivery was typed', async () => {
        const farm = await makeFarm('late');
        const field = await makeParcel(farm, `L-${TAG}`);
        const itemId = await makeProduct(farm, 'UREA');
        await consumeOn(farm, field, itemId, '2025-04-01T08:00:00Z');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([]);

        const lot = await createLot(ctxOf(farm), { itemId, lotCode: `D-${farm.slug}`, initialQuantity: 50 });
        expect(await onHand(lot.id)).toBe(48);
        expect(await parentsOf(farm, h.lotId)).toEqual([lot.id]);
        expect((await traceLot(ctxOf(farm), lot.id)).descendants.map((d) => d.id)).toEqual([h.lotId]);
        await healthy(farm);
    });

    test('a treatment the diary did not deduct until the farm counted its stock', async () => {
        const farm = await makeFarm('count');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `C-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const today = dayKeyInTz(new Date(), FARM_TIME_ZONE);
        await spray(farm, [field], input.itemId, today);
        const h = await recordHarvest(farm, new Date().toISOString(), 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([]);

        await recordStockCount(ctx, { from: today, lines: [{ itemId: input.itemId, quantity: 1000 }] });
        expect(await onHand(input.lotId)).toBe(998);
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        await healthy(farm);
    });

    test('a product corrected after the harvest: the new one is linked, the old one labelled, the stock right', async () => {
        const farm = await makeFarm('product');
        const field = await makeParcel(farm, `P-${TAG}`);
        const typed = await makeInputLot(farm, 'TYPED');
        const real = await makeInputLot(farm, 'REAL');
        await prisma.tenant.update({ where: { id: farm.tenantId }, data: { stockUseFrom: new Date('2025-01-01T00:00:00Z') } });
        const handle = await spray(farm, [field], typed.itemId, '2025-05-04');
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([typed.lotId]);

        await correctDiaryTreatment(ctxOf(farm), handle, { productItemId: real.itemId });
        expect([await onHand(typed.lotId), await onHand(real.lotId)]).toEqual([1000, 998]);
        expect(await seasonOf(farm, h.lotId, real.lotId)).toBe('NO_EARLIER_HARVEST');
        expect(await seasonOf(farm, h.lotId, typed.lotId)).toBe('OUTSIDE_SEASON');

        // Another dose takes the use back and posts it again; the link stands.
        await correctDiaryTreatment(ctxOf(farm), handle, { doseValue: 3 });
        expect(await onHand(real.lotId)).toBe(994);
        expect(await seasonOf(farm, h.lotId, real.lotId)).toBe('NO_EARLIER_HARVEST');

        // Moved to a day after the harvest, it is the next season's.
        await correctDiaryTreatment(ctxOf(farm), handle, { occurredOn: '2025-10-01' });
        expect(await seasonOf(farm, h.lotId, real.lotId)).toBe('OUTSIDE_SEASON');
        const next = await recordHarvest(farm, '2026-08-01T00:00:00Z', 'H2', { parcelId: field });
        expect(await parentsOf(farm, next.lotId)).toEqual([real.lotId]);
        expect(await onHand(real.lotId)).toBe(994);
        await healthy(farm);
    });
});

/**
 * `n` fields as a farm has them when a delivery is typed late: each had
 * `sprays` uses of one product last spring, an earlier harvest, one use still
 * waiting for `itemId`, and two loads of a harvest already in store. Written in bulk, the
 * movements through the ledger's own writer.
 */
async function waitingFields(farm: Farm, n: number, itemId: string, sprays: number, day: { work: Date; harvest: Date }) {
    const ctx = ctxOf(farm);
    const { tenantId } = farm;
    const history = await makeInputLot(farm, `OLD${n}`);
    const id = (kind: string, i: number, k = 0) => `${kind}-${farm.slug}-${n}-${i}-${k}`;
    const each = <T>(row: (i: number) => T) => Array.from({ length: n }, (_, i) => row(i));
    const uses = each((i) => Array.from({ length: sprays }, (_, k) => ({ i, k }))).flat();
    const lines = [
        ...uses.map(({ i, k }) => ({ i, k, itemId: history.itemId, at: new Date(Date.UTC(2025, 2, 1 + k)), waiting: false })),
        ...each((i) => ({ i, k: sprays, itemId, at: day.work, waiting: true })),
    ];
    const harvests = each((i) => [
        { i, k: 0, at: new Date('2024-08-01T00:00:00Z') },
        { i, k: 1, at: day.harvest },
        { i, k: 2, at: day.harvest },
    ]).flat();
    await prisma.parcel.createMany({
        data: each((i) => ({ id: id('p', i), tenantId, locationId: farm.locationId, name: id('p', i), areaHa: 2 })),
    });
    // One job a round: a job holds a field and a product once.
    await prisma.task.createMany({
        data: Array.from({ length: sprays + 1 }, (_, k) => ({
            id: id('t', k), tenantId, type: 'FIELD_OPERATION' as const, title: 'Spring', createdByUserId: farm.ownerId,
        })),
    });
    await prisma.operationParcel.createMany({
        data: lines.map((l) => ({
            id: id('l', l.i, l.k), tenantId, taskId: id('t', l.k), parcelId: id('p', l.i), productItemId: l.itemId,
            doseValue: 1, doseUnitId: farm.unitRateId, status: 'DONE' as const, completedAt: l.at,
            stockNote: l.waiting ? 'NO_STOCK' : null,
        })),
    });
    await prisma.logEntry.createMany({
        data: [
            ...lines.map((l) => ({
                id: id('e', l.i, l.k), tenantId, type: 'INPUT_APPLICATION' as const, title: 'Spray', occurredAt: l.at,
                operationParcelId: id('l', l.i, l.k),
            })),
            ...harvests.map((h) => ({
                id: id('h', h.i, h.k), tenantId, type: 'HARVEST' as const, title: 'Harvest', occurredAt: h.at,
            })),
        ],
    });
    await prisma.inventoryLot.createMany({
        data: harvests.map((h) => ({
            id: id('g', h.i, h.k), tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode: id('g', h.i, h.k),
            quantityOnHand: 0,
            attributesJson: {
                harvestedFromParcelId: id('p', h.i),
                derivationWindow: { version: 2, previousHarvestAt: null, harvestedAt: h.at.toISOString() },
            },
        })),
    });
    await runInTenantContext(ctx, (db) => appendStockTransactions(db, ctx, [
        ...harvests.map((h) => ({
            lotId: id('g', h.i, h.k), type: 'HARVEST_IN' as const, quantityDelta: 100, unitId: farm.unitKgId,
            occurredAt: h.at, logEntryId: id('h', h.i, h.k),
        })),
        ...uses.map(({ i, k }) => ({
            lotId: history.lotId, type: 'CONSUMPTION' as const, quantityDelta: -0.01, unitId: farm.unitLId,
            logEntryId: id('e', i, k), idempotencyKey: `spray:${id('l', i, k)}`,
        })),
    ]), { timeout: 60_000 });
    return { historyLotId: history.lotId, harvestLotIds: each((i) => [id('g', i, 1), id('g', i, 2)]).flat() };
}

describeFn('one write that settles a whole farm', () => {
    /** The statements about the farm's records the `pg` driver sends while `fn` runs. */
    async function statementsOf<T>(fn: () => Promise<T>): Promise<{ n: number; result: T }> {
        const spy = jest.spyOn(Client.prototype, 'query');
        try {
            const result = await fn();
            // The audit stream looks at the farm's settings on a timer of its own.
            const about = /"(OperationParcel|LogEntry|StockTransaction|InventoryLot|LotLink|AuditLog)"/;
            const sent = spy.mock.calls.map(([q]) => (typeof q === 'string' ? q : (q as unknown as { text: string }).text));
            return { n: sent.filter((text) => about.test(text)).length, result };
        } finally {
            spy.mockRestore();
        }
    }

    // What is held is the NUMBER of statements: one per field is what made a
    // delivery on a farm of 300 fields impossible to record (2026-12-25).
    test.each(['a delivery', 'the first count'] as const)(
        '%s that settles 300 harvested fields does not send a statement for each',
        async (how) => {
            // A count settles what was used from its own first day on.
            const now = new Date();
            const day = how === 'the first count'
                ? { work: now, harvest: now }
                : { work: new Date('2025-04-20T08:00:00Z'), harvest: new Date('2025-08-01T00:00:00Z') };
            const from = dayKeyInTz(now, FARM_TIME_ZONE);
            const run = async (n: number) => {
                const farm = await makeFarm(`whole${how.length}-${n}`);
                const itemId = await makeProduct(farm, 'UREA');
                const fields = await waitingFields(farm, n, itemId, 10, day);
                const { n: sent } = await statementsOf(async () => {
                    if (how === 'a delivery') {
                        await createLot(ctxOf(farm), { itemId, lotCode: `D-${farm.slug}`, initialQuantity: 5000 });
                    } else {
                        await recordStockCount(ctxOf(farm), { from, lines: [{ itemId, quantity: 5000 }] });
                    }
                });
                return { farm, itemId, fields, sent };
            };
            const small = await run(3);
            const { farm, itemId, fields, sent } = await run(300);
            // The links go in by the thousand, and here are 1,200: one chunk more.
            expect(sent).toBeLessThan(small.sent + 10);

            const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { tenantId: farm.tenantId, itemId } });
            expect(Number(lot.quantityOnHand)).toBe(4400);
            const links = await prisma.lotLink.findMany({
                where: { tenantId: farm.tenantId, type: 'DERIVATION' }, select: { parentLotId: true, childLotId: true },
            });
            // Both loads of every field gain both inputs of their season; the harvest before it gains nothing.
            expect(links.map((l) => `${l.childLotId}<${l.parentLotId}`).sort()).toEqual(
                fields.harvestLotIds.flatMap((h) => [`${h}<${lot.id}`, `${h}<${fields.historyLotId}`]).sort(),
            );
            const marker = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: fields.harvestLotIds[599] } });
            expect(marker.attributesJson).toMatchObject({
                harvestedFromParcelId: expect.stringContaining('p-'),
                derivationWindow: { version: 2, previousHarvestAt: '2024-08-01T00:00:00.000Z' },
            });
            await healthy(farm);
        },
        120_000,
    );
});

describeFn('stock given back leaves the trace', () => {
    test('a field dropped from a treatment, then the whole treatment, then a deleted task', async () => {
        const farm = await makeFarm('goes');
        const ctx = ctxOf(farm);
        const fields = [await makeParcel(farm, `G1-${TAG}`), await makeParcel(farm, `G2-${TAG}`)];
        const input = await makeInputLot(farm, 'IN');
        await prisma.tenant.update({ where: { id: farm.tenantId }, data: { stockUseFrom: new Date('2025-01-01T00:00:00Z') } });
        const handle = await spray(farm, fields, input.itemId, '2025-05-04');
        const one = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H1', { parcelId: fields[0] });
        const two = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H2', { parcelId: fields[1] });
        const state = async () => [
            await onHand(input.lotId),
            await seasonOf(farm, one.lotId, input.lotId),
            await seasonOf(farm, two.lotId, input.lotId),
        ];
        expect(await state()).toEqual([996, 'NO_EARLIER_HARVEST', 'NO_EARLIER_HARVEST']);

        await correctDiaryTreatment(ctx, handle, { parcels: [{ parcelId: fields[1], treatedAreaHa: null }] });
        expect(await state()).toEqual([998, 'OUTSIDE_SEASON', 'NO_EARLIER_HARVEST']);
        await deleteDiaryTreatment(ctx, handle);
        expect(await state()).toEqual([1000, 'OUTSIDE_SEASON', 'OUTSIDE_SEASON']);
        expect((await traceLot(ctx, input.lotId)).root.fields).toEqual([]);

        const { taskId } = await consumeOn(farm, fields[0], input.itemId, '2025-06-01T08:00:00Z');
        expect(await state()).toEqual([998, 'NO_EARLIER_HARVEST', 'OUTSIDE_SEASON']);
        await deleteTask(ctx, taskId);
        expect(await state()).toEqual([1000, 'OUTSIDE_SEASON', 'OUTSIDE_SEASON']);
        await healthy(farm);
    });
});

describeFn('a withdrawn harvest neither takes nor gives stock', () => {
    test('its own seed: no use is drawn from it, no count puts stock on it, and a use given back does not refill it', async () => {
        const farm = await makeFarm('wseed');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `S-${TAG}`);
        const seedItem = await makeProduct(farm, 'SEED');
        const saved = await recordHarvest(farm, '2025-07-01T00:00:00Z', 'SAVED', { itemId: seedItem });
        const sown = await consumeOn(farm, field, seedItem, '2025-10-01T08:00:00Z');
        expect(await onHand(saved.lotId)).toBe(98);
        await withdrawHarvestLot(ctx, saved.lotId, 'typed twice');
        expect(await onHand(saved.lotId)).toBe(0);

        const entry = await prisma.logEntry.findFirstOrThrow({ where: { operationParcelId: sown.lineId } });
        await deleteLogEntry(ctx, entry.id);
        expect(await onHand(saved.lotId)).toBe(0);
        expect((await getLot(ctx, saved.lotId)).ledger.map((l) => [l.quantityDelta, l.reason])).toEqual(
            expect.arrayContaining([[2, 'DIARY_RECORD_DELETED'], [-2, 'LOT_WITHDRAWN']]),
        );

        // The next sowing waits for a real lot, and the count opens one.
        const again = await consumeOn(farm, field, seedItem, new Date().toISOString());
        expect(await onHand(saved.lotId)).toBe(0);
        expect(await prisma.operationParcel.findUniqueOrThrow({ where: { id: again.lineId } })).toMatchObject({
            stockNote: 'NO_STOCK',
        });
        expect((await getStockCount(ctx)).products.find((p) => p.itemId === seedItem)).toMatchObject({ onHand: 0 });
        await recordStockCount(ctx, {
            from: dayKeyInTz(new Date(), FARM_TIME_ZONE), lines: [{ itemId: seedItem, quantity: 40 }],
        });
        expect(await onHand(saved.lotId)).toBe(0);
        const opened = await prisma.inventoryLot.findFirstOrThrow({
            where: { tenantId: farm.tenantId, itemId: seedItem, id: { not: saved.lotId } },
        });
        expect(Number(opened.quantityOnHand)).toBe(38);
        await healthy(farm);
    });

    test('a movement that landed before the withdrawal and is sent again gets its first answer', async () => {
        const farm = await makeFarm('resend');
        const ctx = ctxOf(farm);
        const h = await recordHarvest(farm, '2025-08-01T00:00:00Z', 'H');
        await receiveStock(ctx, h.lotId, 5, 'k1');
        await adjustStock(ctx, h.lotId, -3, 'moisture', 'k2');
        await withdrawHarvestLot(ctx, h.lotId, 'typed twice');
        const first = async (hash: { entryHash: string }) =>
            expect(await prisma.stockTransaction.count({ where: { lotId: h.lotId, entryHash: hash.entryHash } })).toBe(1);
        await first(await receiveStock(ctx, h.lotId, 5, 'k1'));
        await first(await adjustStock(ctx, h.lotId, -3, 'moisture', 'k2'));
        await expect(receiveStock(ctx, h.lotId, 5, 'k3')).rejects.toMatchObject({ code: 'LOT_WITHDRAWN', status: 409 });
        expect(await onHand(h.lotId)).toBe(0);
        expect(await prisma.stockTransaction.count({ where: { lotId: h.lotId } })).toBe(4);
    });
});
