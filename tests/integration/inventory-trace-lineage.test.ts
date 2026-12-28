/**
 * What a trace says about real records, made through the product's own write
 * paths and read back from Postgres.
 *
 *   1. A harvest's named sources and the ones its field gives, both ways, each
 *      saying which it is; and a source that is not this farm's lot refused.
 *   2. Two harvests blended, traced from a seed lot and from the blend.
 *   3. Two farms with identical lot codes and links: each trace is its own farm's.
 *   4. Uses no linked harvest accounts for, and uses made with the journal off.
 */
import { randomUUID } from 'crypto';
import { traceLot, withdrawHarvestLot } from '@/app-layer/usecases/inventory';
import { catalogUnitId } from '../helpers/catalog-units';
import { recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { blendLots } from '@/app-layer/usecases/grain-blend';
import { createLogEntry } from '@/app-layer/usecases/journal';
import { getEnabledModules, setEnabledModules } from '@/app-layer/usecases/modules';
import { createYieldRecord } from '@/app-layer/usecases/yield-record';
import { runInTenantContext } from '@/lib/db-context';
import { appendLotLink } from '@/lib/inventory/stock-ledger';
import {
    TAG, activityOn, cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, parentsOf, planOn,
    prisma, recordHarvest, type Farm,
} from './harvest-farm';
import { markOperationParcel } from '@/app-layer/usecases/field-operation';

jest.setTimeout(60_000);
afterAll(cleanUpFarms);

const trace = (f: Farm, lotId: string) => traceLot(ctxOf(f), lotId);
const ids = (nodes: { id: string }[]) => nodes.map((n) => n.id).sort();

describeFn('a harvest’s named and field-derived sources', () => {
    test('both are traced both ways, and each link says which it was', async () => {
        const farm = await makeFarm('src');
        const field = await makeParcel(farm, `S-${TAG}`);
        const byField = await makeInputLot(farm, 'FIELD');
        const named = await makeInputLot(farm, 'NAMED');
        const both = await makeInputLot(farm, 'BOTH');
        await consumeOn(farm, field, byField.itemId, '2026-03-01T08:00:00Z');
        await consumeOn(farm, field, both.itemId, '2026-03-02T08:00:00Z');
        const h = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H', {
            parcelId: field,
            // The same lot twice is one source.
            sourceLotIds: [named.lotId, both.lotId, named.lotId],
        });

        const up = await trace(farm, h.lotId);
        expect(ids(up.ancestors)).toEqual([byField.lotId, named.lotId, both.lotId].sort());
        const originOf = Object.fromEntries(up.ancestors.map((a) => [a.id, a.witness!.steps[0].origin]));
        // A person's choice stands even where the field would have given it.
        expect(originOf).toEqual({ [byField.lotId]: 'FIELD', [named.lotId]: 'NAMED', [both.lotId]: 'NAMED' });
        expect(Object.fromEntries(up.edges.map((e) => [e.parentLotId, e.origin]))).toEqual(originOf);

        for (const parent of [byField, named, both]) {
            const down = await trace(farm, parent.lotId);
            expect(ids(down.descendants)).toEqual([h.lotId]);
            expect(down.descendants[0].witness!.steps[0].origin).toBe(originOf[parent.lotId]);
        }
    });

    test('a link added later by a correction is the field’s; one from before the note is not guessed', async () => {
        const farm = await makeFarm('late');
        const field = await makeParcel(farm, `L-${TAG}`);
        const late = await makeInputLot(farm, 'LATE');
        const old = await makeInputLot(farm, 'OLD');
        const h = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H', { parcelId: field });
        await consumeOn(farm, field, late.itemId, '2026-03-01T08:00:00Z');
        await runInTenantContext(ctxOf(farm), (db) =>
            appendLotLink(db, ctxOf(farm), { parentLotId: old.lotId, childLotId: h.lotId, type: 'DERIVATION' }),
        );
        const up = await trace(farm, h.lotId);
        expect(Object.fromEntries(up.edges.map((e) => [e.parentLotId, e.origin]))).toEqual({
            [late.lotId]: 'FIELD',
            [old.lotId]: 'NOT_RECORDED',
        });
    });

    test('an unknown source, and another farm’s, are refused alike, with nothing saved', async () => {
        const farm = await makeFarm('bad');
        const other = await makeFarm('badother');
        const field = await makeParcel(farm, `B-${TAG}`);
        const own = await makeInputLot(farm, 'OWN');
        const foreign = await makeInputLot(other, 'FOREIGN');
        const refusals: unknown[] = [];
        for (const bad of [`no-such-${randomUUID()}`, foreign.lotId]) {
            const err = await createLogEntry(ctxOf(farm), {
                type: 'HARVEST',
                title: `Refused ${TAG}`,
                harvest: { itemId: farm.produceItemId, quantity: 5, parcelId: field, sourceLotIds: [own.lotId, bad] },
            }).catch((e: unknown) => e as { code: string; status: number; message: string });
            const { code, status, message } = err as { code: string; status: number; message: string };
            refusals.push({ code, status, message });
        }
        expect(refusals[0]).toMatchObject({ code: 'SOURCE_LOT_NOT_FOUND', status: 400 });
        expect(refusals[1]).toEqual(refusals[0]);
        expect(await prisma.logEntry.count({ where: { tenantId: farm.tenantId, title: `Refused ${TAG}` } })).toBe(0);
        expect(await prisma.inventoryLot.count({ where: { tenantId: farm.tenantId, itemId: farm.produceItemId } })).toBe(0);
    });
});

describeFn('harvests blended through the product', () => {
    test('the blend is traced to every seed lot, and each seed lot to the blend', async () => {
        const farm = await makeFarm('blend');
        const ctx = ctxOf(farm);
        const [f1, f2] = [await makeParcel(farm, `B1-${TAG}`), await makeParcel(farm, `B2-${TAG}`)];
        const shared = await makeInputLot(farm, 'SEED');
        const second = await makeInputLot(farm, 'SEED2');
        await consumeOn(farm, f1, shared.itemId, '2026-03-01T08:00:00Z');
        await consumeOn(farm, f2, shared.itemId, '2026-03-02T08:00:00Z');
        await consumeOn(farm, f2, second.itemId, '2026-03-03T08:00:00Z');
        const h1 = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H1', { parcelId: f1 });
        const h2 = await recordHarvest(farm, '2026-07-11T00:00:00Z', 'H2', { parcelId: f2 });
        const blend = await blendLots(ctx, {
            outputItemId: farm.produceItemId,
            sourceLots: [{ lotId: h1.lotId, quantity: 40 }, { lotId: h2.lotId, quantity: 60 }],
        });

        const up = await trace(farm, blend.outputLotId);
        expect(Object.fromEntries(up.ancestors.map((a) => [a.id, a.depth]))).toEqual({
            [h1.lotId]: 1, [h2.lotId]: 1, [shared.lotId]: 2, [second.lotId]: 2,
        });
        expect(up.edges.map((e) => [e.parentLotId, e.childLotId, e.type]).sort()).toEqual([
            [h1.lotId, blend.outputLotId, 'MERGE'],
            [h2.lotId, blend.outputLotId, 'MERGE'],
            [shared.lotId, h1.lotId, 'DERIVATION'],
            [shared.lotId, h2.lotId, 'DERIVATION'],
            [second.lotId, h2.lotId, 'DERIVATION'],
        ].sort());

        const down = await trace(farm, second.lotId);
        expect(down.descendants.map((d) => [d.id, d.depth])).toEqual([[h2.lotId, 1], [blend.outputLotId, 2]]);
        expect(down.descendants[1].witness!.steps.map((s) => s.type)).toEqual(['DERIVATION', 'MERGE']);
        // From the shared seed the blend is one lot, held by two links.
        const both = await trace(farm, shared.lotId);
        expect(ids(both.descendants)).toEqual([h1.lotId, h2.lotId, blend.outputLotId].sort());
        expect(both.edges.filter((e) => e.childLotId === blend.outputLotId)).toHaveLength(2);
        // How much (#4038): 40 and 60 of the blend's 100, and a seed by the harvests grown with it.
        const share = (nodes: typeof up.ancestors, id: string) => nodes.find((n) => n.id === id)?.amount;
        expect(share(up.ancestors, h1.lotId)).toEqual({ share: 0.4, overHarvest: false, atLeast: false });
        expect(share(up.ancestors, second.lotId)).toEqual({ share: 0.6, overHarvest: true, atLeast: false });
        expect(share(up.ancestors, shared.lotId)).toEqual({ share: 1, overHarvest: true, atLeast: false });
        expect(share(down.descendants, blend.outputLotId)).toEqual({ share: 0.6, overHarvest: true, atLeast: false });
        expect(share(both.descendants, blend.outputLotId)).toEqual({ share: 1, overHarvest: true, atLeast: false });
        expect(both.root).not.toHaveProperty('amount');
        for (const t of [up, down, both]) {
            expect([t.completeness.upstream.status, t.completeness.downstream.status]).toEqual(['COMPLETE', 'COMPLETE']);
            expect(t.unharvestedUses).toEqual([]);
        }
    });
});

describeFn('a harvest inside a waiting period', () => {
    test('is said on its own batch and on every blend it went into, and not on the others', async () => {
        const farm = await makeFarm('early');
        const ctx = ctxOf(farm);
        const [sprayed, clean] = [await makeParcel(farm, `E1-${TAG}`), await makeParcel(farm, `E2-${TAG}`)];
        const poison = await prisma.item.create({ data: { tenantId: farm.tenantId, name: `Препарат ${TAG}`, category: 'PESTICIDE', defaultUnitId: await catalogUnitId(prisma, 'l'), pppRegistrationNo: '1-ПРЗ', quarantinePeriodDays: 21 } });
        await recordDiaryTreatment(ctx, {
            kind: 'SPRAY', occurredOn: '2026-07-01', parcelIds: [sprayed], productItemId: poison.id, doseValue: 20,
            doseUnitId: await catalogUnitId(prisma, 'ml-per-dca'), title: 'Пръскане', quarantinePeriodDays: 21,
        }, randomUUID());
        const early = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'EARLY', { parcelId: sprayed });
        const fine = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'FINE', { parcelId: clean });
        const blend = async (lots: [string, number][]) => (await blendLots(ctx, { outputItemId: farm.produceItemId, sourceLots: lots.map(([lotId, quantity]) => ({ lotId, quantity })) })).outputLotId;
        const first = await blend([[early.lotId, 10], [fine.lotId, 10]]);
        const second = await blend([[first, 5], [fine.lotId, 5]]);

        const said = [{ lotId: early.lotId, parcel: `E1-${TAG}`, harvestedOn: '2026-07-10', from: '2026-07-22', periodUnknown: false, because: [expect.objectContaining({ product: poison.name, day: '2026-07-01', periodDays: 21 })] }];
        for (const lot of [early.lotId, first, second]) expect((await trace(farm, lot)).earlyHarvests).toEqual(said);
        expect((await trace(farm, fine.lotId)).earlyHarvests).toEqual([]);
        expect((await trace(farm, second)).earlyHarvestsTruncated).toBe(false);
    });
});

describeFn('two farms with the same lot codes', () => {
    test('each trace returns its own farm’s lots and links only', async () => {
        const codes = ['SEED-1', 'HARV-1', 'BLEND-1'];
        const twins = await Promise.all(
            ['twina', 'twinb'].map(async (suffix) => {
                const farm = await makeFarm(suffix);
                const lots = await Promise.all(
                    codes.map((lotCode) =>
                        prisma.inventoryLot.create({
                            data: { tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode, quantityOnHand: 1 },
                        }),
                    ),
                );
                const [seed, harvested, blended] = lots.map((l) => l.id);
                const ctx = ctxOf(farm);
                await runInTenantContext(ctx, async (db) => {
                    await appendLotLink(db, ctx, { parentLotId: seed, childLotId: harvested, type: 'DERIVATION' });
                    await appendLotLink(db, ctx, { parentLotId: harvested, childLotId: blended, type: 'MERGE' });
                });
                return { farm, seed, harvested, blended };
            }),
        );
        for (const [me, other] of [twins, [...twins].reverse()]) {
            const down = await trace(me.farm, me.seed);
            expect(down.descendants.map((d) => [d.id, d.lotCode])).toEqual([
                [me.harvested, 'HARV-1'], [me.blended, 'BLEND-1'],
            ]);
            const up = await trace(me.farm, me.blended);
            expect(ids(up.ancestors)).toEqual([me.seed, me.harvested].sort());
            const said = JSON.stringify([down, up]);
            for (const id of [other.seed, other.harvested, other.blended, other.farm.produceItemId]) {
                expect(said).not.toContain(id);
            }
            // The other farm's lot, asked for by id, is not found rather than empty.
            await expect(trace(me.farm, other.seed)).rejects.toMatchObject({ code: 'LOT_NOT_FOUND' });
        }
    });
});

describeFn('uses no linked harvest accounts for', () => {
    const usesOf = async (f: Farm, lotId: string) =>
        (await trace(f, lotId)).unharvestedUses.map((u) => ({
            lotId: u.lotId, field: u.field.name, day: u.lastUsedAt.toISOString().slice(0, 10), harvestedSince: u.harvestedSince,
            ...(u.harvestedSameDay ? { harvestedSameDay: true } : {}),
        }));

    test('a field used and not harvested since is named; one harvested into a linked lot is not', async () => {
        const farm = await makeFarm('open');
        const [a, b] = [await makeParcel(farm, `A-${TAG}`), await makeParcel(farm, `B-${TAG}`)];
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, a, input.itemId, '2026-03-01T08:00:00Z');
        await consumeOn(farm, b, input.itemId, '2026-03-02T08:00:00Z');
        await consumeOn(farm, b, input.itemId, '2026-03-05T08:00:00Z');
        const h = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H', { parcelId: a });

        const down = await trace(farm, input.lotId);
        // The list of harvests is complete, and still not the whole answer.
        expect(ids(down.descendants)).toEqual([h.lotId]);
        expect(down.completeness.downstream.status).toBe('COMPLETE');
        expect(await usesOf(farm, input.lotId)).toEqual([
            { lotId: input.lotId, field: `B-${TAG}`, day: '2026-03-05', harvestedSince: false },
        ]);
        // Not asked of the lots above a harvest: the input has a trace of its own.
        expect(await usesOf(farm, h.lotId)).toEqual([]);

        await recordHarvest(farm, '2026-07-12T00:00:00Z', 'HB', { parcelId: b });
        expect(await usesOf(farm, input.lotId)).toEqual([]);
        // The next season's use opens it again, beside the harvest already linked.
        await consumeOn(farm, b, input.itemId, '2026-10-01T08:00:00Z');
        expect(await usesOf(farm, input.lotId)).toEqual([
            { lotId: input.lotId, field: `B-${TAG}`, day: '2026-10-01', harvestedSince: false },
        ]);
    });

    test('a harvest that made no stock is said as such, though a later harvest is linked', async () => {
        const farm = await makeFarm('nostock');
        const field = await makeParcel(farm, `N-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2025-03-01T08:00:00Z');
        await activityOn(farm, field, 'HARVEST', '2025-07-10T08:00:00Z');
        expect(await usesOf(farm, input.lotId)).toEqual([
            { lotId: input.lotId, field: `N-${TAG}`, day: '2025-03-01', harvestedSince: true },
        ]);
        await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
        const h = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'H', { parcelId: field });
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId]);
        // 2026's use is in the linked harvest; 2025's never was.
        expect(await usesOf(farm, input.lotId)).toEqual([
            { lotId: input.lotId, field: `N-${TAG}`, day: '2025-03-01', harvestedSince: true },
        ]);
    });

    test('a harvest the season rule cannot see leaves the use listed: a yield, a plain entry, one made with stock off', async () => {
        // Why the screens say «none has gone into stock», never «none is recorded».
        const farm = await makeFarm('unseen');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `U-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
        const listed = [{ lotId: input.lotId, field: `U-${TAG}`, day: '2026-03-01', harvestedSince: false }];
        await createYieldRecord(ctx, { locationId: farm.locationId, harvestedAt: '2026-07-10', grossTonnes: 50, commodity: 'Wheat' });
        expect(await usesOf(farm, input.lotId)).toEqual(listed);
        await createLogEntry(ctx, {
            type: 'HARVEST', status: 'DONE', title: 'Harvested', occurredAt: '2026-07-10T09:00:00Z', locationIds: [farm.locationId],
        });
        expect(await usesOf(farm, input.lotId)).toEqual(listed);
        const modules = await getEnabledModules(ctx);
        await setEnabledModules(ctx, modules.filter((m) => m !== 'INVENTORY'));
        await createLogEntry(ctx, {
            type: 'HARVEST', title: 'Harvested, stock off', occurredAt: '2026-07-11T09:00:00Z',
            harvest: { itemId: farm.produceItemId, quantity: 5, parcelId: field },
        });
        await setEnabledModules(ctx, modules);
        expect(await usesOf(farm, input.lotId)).toEqual(listed);
    });

    test('work before a harvest on its own day is the harvest’s; work after it may be the next crop’s', async () => {
        const farm = await makeFarm('sameday');
        const field = await makeParcel(farm, `D-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2026-07-10T06:00:00Z');
        const h = await recordHarvest(farm, '2026-07-10T09:00:00Z', 'H', { parcelId: field });
        expect(await usesOf(farm, input.lotId)).toEqual([]);

        // A second crop sown that afternoon: the harvest is linked, and holds none of it.
        // This use was read as settled until GC2's review, a false all-clear.
        const seed = await makeInputLot(farm, 'SEED2');
        await consumeOn(farm, field, seed.itemId, '2026-07-10T15:00:00Z');
        expect(await parentsOf(farm, h.lotId)).toEqual([input.lotId, seed.lotId].sort());
        const sameDay = { lotId: seed.lotId, field: `D-${TAG}`, day: '2026-07-10', harvestedSince: false, harvestedSameDay: true };
        expect(await usesOf(farm, seed.lotId)).toEqual([sameDay]);
        // A later harvest that made no stock may have been it, and says so.
        await activityOn(farm, field, 'HARVEST', '2026-10-20T08:00:00Z');
        expect(await usesOf(farm, seed.lotId)).toEqual([
            { lotId: seed.lotId, field: `D-${TAG}`, day: '2026-07-10', harvestedSince: true },
        ]);

        // One harvested into stock holds it, and nothing is left to say.
        const two = await makeParcel(farm, `T-${TAG}`);
        await recordHarvest(farm, '2026-07-10T00:00:00Z', 'T1', { parcelId: two });
        await consumeOn(farm, two, seed.itemId, '2026-07-10T15:00:00Z');
        expect(await usesOf(farm, seed.lotId)).toContainEqual({ ...sameDay, field: `T-${TAG}` });
        await recordHarvest(farm, '2026-10-20T00:00:00Z', 'T2', { parcelId: two });
        expect((await usesOf(farm, seed.lotId)).map((u) => u.field)).toEqual([`D-${TAG}`]);
    });

    test('work not done counts for nothing', async () => {
        const farm = await makeFarm('undone');
        const input = await makeInputLot(farm, 'IN');

        const empty = await makeParcel(farm, `E-${TAG}`);
        const undone = await consumeOn(farm, empty, input.itemId, '2026-08-01T09:00:00Z');
        expect(await usesOf(farm, input.lotId)).toHaveLength(1);
        await markOperationParcel(ctxOf(farm), undone.taskId, undone.lineId, 'PENDING', null);
        expect(await usesOf(farm, input.lotId)).toEqual([]);
    });

    test('a use given back is not one, and the use made in its place is', async () => {
        // The ledger keeps a taken-back use and its reversal beside the new one. With the
        // journal off only the key says which line a use was for.
        const farm = await makeFarm('again');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `G-${TAG}`);
        const first = await makeInputLot(farm, 'FIRST');
        const line = await planOn(farm, field, first.itemId);
        const modules = await getEnabledModules(ctx);
        await setEnabledModules(ctx, modules.filter((m) => m !== 'JOURNAL'));
        await markOperationParcel(ctx, line.taskId, line.lineId, 'DONE');
        expect((await usesOf(farm, first.lotId)).map((u) => u.field)).toEqual([`G-${TAG}`]);
        await markOperationParcel(ctx, line.taskId, line.lineId, 'PENDING', null);
        // The same product again, from a lot that is used first because it expires.
        const second = await makeInputLot(farm, 'SECOND');
        await prisma.inventoryLot.update({
            where: { id: second.lotId }, data: { itemId: first.itemId, expiresAt: new Date('2027-01-01T00:00:00Z') },
        });
        await markOperationParcel(ctx, line.taskId, line.lineId, 'DONE');
        await setEnabledModules(ctx, modules);
        const keys = await prisma.stockTransaction.findMany({
            where: { tenantId: farm.tenantId, lotId: second.lotId, type: 'CONSUMPTION' }, select: { idempotencyKey: true },
        });
        // Not the line's first use, so its key carries a number after the line's id.
        expect(keys.map((k) => k.idempotencyKey?.replace(line.lineId, '<line>'))).toEqual([expect.stringMatching(/^spray:<line>:\d+$/)]);

        expect(await usesOf(farm, first.lotId)).toEqual([]);
        expect((await trace(farm, first.lotId)).root.fields).toEqual([]);
        expect((await usesOf(farm, second.lotId)).map((u) => u.field)).toEqual([`G-${TAG}`]);
        expect((await trace(farm, second.lotId)).root.fields).toEqual([{ id: field, name: `G-${TAG}`, usedWithoutJournalEntry: true }]);
    });

    test('a harvest withdrawn as a mistake accounts for nothing', async () => {
        const farm = await makeFarm('mistake');
        const field = await makeParcel(farm, `M-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
        const wrong = await recordHarvest(farm, '2026-07-10T00:00:00Z', 'WRONG', { parcelId: field });
        expect(await usesOf(farm, input.lotId)).toEqual([]);
        await withdrawHarvestLot(ctxOf(farm), wrong.lotId, 'записана по погрешка');
        expect(await usesOf(farm, input.lotId)).toEqual([
            { lotId: input.lotId, field: `M-${TAG}`, day: '2026-03-01', harvestedSince: false },
        ]);
    });

    test('stock used with the journal off is stated, dated, and still linked by a later harvest', async () => {
        const farm = await makeFarm('nojournal');
        const ctx = ctxOf(farm);
        const field = await makeParcel(farm, `J-${TAG}`);
        const input = await makeInputLot(farm, 'IN');
        const line = await planOn(farm, field, input.itemId);
        const modules = await getEnabledModules(ctx);
        await setEnabledModules(ctx, modules.filter((m) => m !== 'JOURNAL'));
        await markOperationParcel(ctx, line.taskId, line.lineId, 'DONE');
        await setEnabledModules(ctx, modules);
        expect(await prisma.logEntry.count({ where: { tenantId: farm.tenantId } })).toBe(0);

        const before = await trace(farm, input.lotId);
        expect(before.root.fields).toEqual([{ id: field, name: `J-${TAG}`, usedWithoutJournalEntry: true }]);
        expect(before.unharvestedUses).toEqual([
            { lotId: input.lotId, field: { id: field, name: `J-${TAG}` }, lastUsedAt: expect.any(Date), harvestedSince: false, harvestedSameDay: false },
        ]);
        const h = await recordHarvest(farm, new Date(Date.now() + 86_400_000).toISOString(), 'H', { parcelId: field });
        const after = await trace(farm, input.lotId);
        expect(ids(after.descendants)).toEqual([h.lotId]);
        expect(after.unharvestedUses).toEqual([]);
        // Linked, and still said: nothing in the diary describes that work.
        expect(after.root.fields[0].usedWithoutJournalEntry).toBe(true);
        // Seen from the harvest too.
        expect((await trace(farm, h.lotId)).ancestors[0].fields[0].usedWithoutJournalEntry).toBe(true);
    });
});
