/**
 * A harvest derives only from the inputs of ITS season (#3504).
 *
 * Owner decision 2026-12-13: a harvest's DERIVATION parents are the input lots
 * CONSUMED on the harvested field after the field's previous harvest and at or
 * before this one. Before the fix every input ever consumed on a field became a
 * parent of every later harvest there, so season 1's seed showed up as an
 * ancestor of season 2's grain and a recall walked across years.
 *
 * Times are the journal entries' `occurredAt` — when the treatment and the
 * harvest HAPPENED, which is what a season is. Boundary:
 *   · a consumption at the SAME instant as this harvest belongs to it;
 *   · a consumption at exactly the previous harvest's instant belongs to the
 *     previous harvest, not this one;
 *   · a field's first harvest takes everything consumed on it up to its instant.
 *
 * Everything goes through the product's own write paths — a field operation
 * marked DONE posts the CONSUMPTION, a HARVEST journal entry mints the lot —
 * so the test reads what a farm would actually get.
 */

import { traceLot } from '@/app-layer/usecases/inventory';
import {
    TAG,
    cleanUpFarms,
    consumeOn,
    ctxOf,
    describeFn,
    harvest,
    makeFarm,
    makeInputLot,
    makeParcel,
    prisma,
} from './harvest-farm';

afterAll(cleanUpFarms);

describeFn('harvest provenance is bounded by the field’s previous harvest (#3504)', () => {
    test('two seasons on one field, a same-instant boundary, a second field and another farm', async () => {
        const farm = await makeFarm('a');
        const other = await makeFarm('b');

        const field1 = await makeParcel(farm, `F1-${TAG}`);
        const field2 = await makeParcel(farm, `F2-${TAG}`);
        const foreignField = await makeParcel(other, `FX-${TAG}`);

        const seed1 = await makeInputLot(farm, 'SEED1'); // season 1, field 1
        const boundary = await makeInputLot(farm, 'EDGE'); // same instant as harvest 1
        const seed2 = await makeInputLot(farm, 'SEED2'); // season 2, field 1
        const late = await makeInputLot(farm, 'LATE'); // recorded before harvest 2, happened after it
        const field2Input = await makeInputLot(farm, 'F2IN'); // field 2 only
        const foreignInput = await makeInputLot(other, 'FOREIGN'); // the other farm's field

        // ── Season 1 on field 1 ────────────────────────────────────────
        await consumeOn(farm, field1, seed1.itemId, '2025-04-01T08:00:00.000Z');
        await consumeOn(farm, field1, boundary.itemId, '2025-08-01T00:00:00.000Z');

        // A field's FIRST harvest takes everything consumed on it up to its
        // instant — including the consumption at exactly that instant.
        expect(await harvest(farm, field1, '2025-08-01T00:00:00.000Z', 'H1')).toEqual(
            [seed1.lotId, boundary.lotId].sort(),
        );

        // ── Season 2 on field 1, plus noise ────────────────────────────
        await consumeOn(farm, field1, seed2.itemId, '2026-04-01T08:00:00.000Z');
        await consumeOn(farm, field1, late.itemId, '2026-09-01T08:00:00.000Z');
        await consumeOn(farm, field2, field2Input.itemId, '2026-04-02T08:00:00.000Z');
        await consumeOn(other, foreignField, foreignInput.itemId, '2026-04-03T08:00:00.000Z');

        // Harvest 2 derives ONLY from season 2: not season 1's seed, not the
        // input at exactly harvest 1's instant (that one is harvest 1's), not
        // the input that happened after harvest 2, not field 2's, and never
        // the other farm's.
        expect(await harvest(farm, field1, '2026-08-01T00:00:00.000Z', 'H2')).toEqual([seed2.lotId]);

        // Field 2 is untouched by field 1's harvests: its first harvest takes
        // its own input and nothing else.
        expect(await harvest(farm, field2, '2026-08-02T00:00:00.000Z', 'H3')).toEqual([field2Input.lotId]);

        // The other farm's field and harvests never reach this farm: a harvest
        // that names a parcel id it does not own is refused. It used to make a
        // lot that derived from nothing and still said its field was recorded.
        expect(await harvest(other, foreignField, '2026-08-03T00:00:00.000Z', 'HX')).toEqual([foreignInput.lotId]);
        await expect(harvest(farm, foreignField, '2026-08-04T00:00:00.000Z', 'HY')).rejects.toMatchObject({
            code: 'PARCEL_NOT_FOUND',
        });
    });
});

describeFn('the trace witness says which harvests were season-bounded (A2)', () => {
    test('a harvest through the product carries the marker; a pre-window harvest does not, and the witness tells them apart', async () => {
        const farm = await makeFarm('w');
        const field = await makeParcel(farm, `FW-${TAG}`);
        const seedNew = await makeInputLot(farm, 'WSEED');
        const seedOld = await makeInputLot(farm, 'WOLD');

        // ── Through the product path: the harvest carries the marker ─────
        await consumeOn(farm, field, seedNew.itemId, '2025-04-01T08:00:00.000Z');
        expect(await harvest(farm, field, '2025-08-01T00:00:00.000Z', 'WH1')).toEqual([seedNew.lotId]);
        const wh1 = await prisma.inventoryLot.findFirst({
            where: { tenantId: farm.tenantId, lotCode: `WH1-${farm.slug}` },
            select: { id: true, attributesJson: true },
        });
        // The field's first harvest: its window began nowhere. Version 2 also
        // records the harvest's own instant, so a corrected date is seen.
        expect(wh1!.attributesJson).toEqual({
            harvestedFromParcelId: field,
            derivationWindow: {
                version: 2,
                previousHarvestAt: null,
                harvestedAt: '2025-08-01T00:00:00.000Z',
            },
        });

        // The next harvest's window begins at the first one's instant.
        expect(await harvest(farm, field, '2026-08-01T00:00:00.000Z', 'WH2')).toEqual([]);
        const wh2 = await prisma.inventoryLot.findFirst({
            where: { tenantId: farm.tenantId, lotCode: `WH2-${farm.slug}` },
            select: { attributesJson: true },
        });
        expect((wh2!.attributesJson as { derivationWindow: unknown }).derivationWindow).toEqual({
            version: 2,
            previousHarvestAt: '2025-08-01T00:00:00.000Z',
            harvestedAt: '2026-08-01T00:00:00.000Z',
        });

        // ── A harvest recorded before the window: seeded directly ────────
        // It stands for a pre-#3507 lot: its source field recorded, no marker,
        // and a DERIVATION link the old rule wrote.
        const old = await prisma.inventoryLot.create({
            data: {
                tenantId: farm.tenantId,
                itemId: farm.produceItemId,
                lotCode: `WOLDH-${farm.slug}`,
                unitId: farm.unitLId,
                quantityOnHand: 0,
                attributesJson: { harvestedFromParcelId: field },
            },
        });
        await prisma.lotLink.create({
            data: { tenantId: farm.tenantId, parentLotId: seedOld.lotId, childLotId: old.id, type: 'DERIVATION' },
        });

        const ctx = ctxOf(farm);
        const traceNew = await traceLot(ctx, wh1!.id);
        const viaNew = traceNew.ancestors.find((a) => a.id === seedNew.lotId)!;
        expect(viaNew.witness!.lotIds).toEqual([wh1!.id, seedNew.lotId]);
        expect(viaNew.witness!.steps).toEqual([
            expect.objectContaining({ type: 'DERIVATION', childLotId: wh1!.id, parentLotId: seedNew.lotId, seasonBounded: true }),
        ]);

        const traceOld = await traceLot(ctx, old.id);
        const viaOld = traceOld.ancestors.find((a) => a.id === seedOld.lotId)!;
        expect(viaOld.witness!.steps).toEqual([
            expect.objectContaining({ type: 'DERIVATION', childLotId: old.id, parentLotId: seedOld.lotId, seasonBounded: false }),
        ]);
        // Downward from the old seed, the same step says the same thing.
        const down = await traceLot(ctx, seedOld.lotId);
        expect(down.descendants.find((d) => d.id === old.id)!.witness!.steps[0].seasonBounded).toBe(false);
        // The link id on a witness is a real link.
        const linkId = viaOld.witness!.steps[0].linkId;
        expect(await prisma.lotLink.count({ where: { id: linkId, tenantId: farm.tenantId } })).toBe(1);
    });
});
