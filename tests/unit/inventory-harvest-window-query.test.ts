/**
 * The harvest genealogy read is BATCHED and BOUNDED (#3504).
 *
 * A harvest's DERIVATION parents are found in two queries whatever the number
 * of lots: the field's harvests, then the uses in the season after the previous
 * one. This file pins that shape on a fake client, DB-free, so a refactor that
 * loops a query per lot, drops the window, or loses the read-one-past-the-cap
 * fails here. The rule itself is `tests/unit/harvest-season.test.ts`; the SQL
 * against real rows is `tests/integration/harvest-lineage-corrections.test.ts`.
 *
 * Rewritten 2026-12-24: it pinned `findInputLotsConsumedOnParcel`, whose window
 * began at the previous LOAD (so a second trailer lost its seed) and ended at
 * the harvest's midnight. Those reads are gone; the batching they were pinned
 * for is not. The reads take several fields since 2026-12-25, because one
 * delivery can settle hundreds of them.
 */
import type { Prisma } from '@prisma/client';
import { makeRequestContext } from '../helpers/make-context';
import {
    FIELD_CONSUMPTION_CAP,
    InventoryRepository,
    TRACE_FIELD_PAIR_CAP,
} from '@/app-layer/repositories/InventoryRepository';
import { HARVEST_DERIVATION_PARENT_CAP } from '@/lib/inventory/harvest-season';
import { USE_REVERSAL_PREFIX } from '@/lib/inventory/use-keys';
import { findHarvestParents } from '@/app-layer/usecases/harvest-lineage';
import type { PrismaTx } from '@/lib/db-context';

const $queryRaw = jest.fn();
const db = { $queryRaw } as unknown as PrismaTx;
const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme' });

const H = new Date('2026-08-01T00:00:00.000Z');
const P = new Date('2025-08-01T00:00:00.000Z');
const input = { parcelId: 'parcel-1', itemId: 'wheat', harvestedAt: H };
const previous = [{ parcelId: 'parcel-1', day: '2025-08-01', itemId: 'wheat', at: P }];
const uses = (n: number) => Array.from({ length: n }, (_, i) => ({ parcelId: 'parcel-1', lotId: `lot-${i}`, at: new Date('2026-05-01T00:00:00Z') }));
const sent = (call: number) => $queryRaw.mock.calls[call][0] as Prisma.Sql;

beforeEach(() => $queryRaw.mockReset());

describe('findHarvestParents — two queries, a season window, a visible cap', () => {
    it('reads the field’s harvests once and its uses once, however many lots there are', async () => {
        $queryRaw.mockResolvedValueOnce(previous).mockResolvedValueOnce(uses(40));
        const res = await findHarvestParents(db, ctx, input);
        expect($queryRaw).toHaveBeenCalledTimes(2);
        expect(res).toMatchObject({ truncated: false, previousHarvestAt: P });
        expect(res.lotIds).toHaveLength(40);
    });

    it('asks for the uses after the previous harvest and before the end of this harvest’s farm day', async () => {
        $queryRaw.mockResolvedValueOnce(previous).mockResolvedValueOnce([]);
        await findHarvestParents(db, ctx, input);
        // Every value is bound, never spliced, and the tenant is one of them.
        expect(sent(1).values).toEqual(expect.arrayContaining([
            't1',
            ['parcel-1'],
            JSON.stringify({ 'parcel-1': P.toISOString() }),
            JSON.stringify({ 'parcel-1': '2026-08-01T21:00:00.000Z' }),
        ]));
        expect(sent(1).values.at(-1)).toBe(FIELD_CONSUMPTION_CAP + 1);
    });

    it('a first harvest takes everything up to its day — no lower bound', async () => {
        $queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(uses(1));
        const res = await findHarvestParents(db, ctx, input);
        expect(sent(1).values).toContain(JSON.stringify({ 'parcel-1': '-infinity' }));
        expect(res.previousHarvestAt).toBeNull();
    });

    it('leaves out a harvest that was taken back and a use that was given back', async () => {
        $queryRaw.mockResolvedValueOnce(previous).mockResolvedValueOnce([]);
        await findHarvestParents(db, ctx, input);
        const text = (n: number) => sent(n).sql.replace(/\s+/g, ' ');
        // A reversal is a row of the same type with the other sign.
        expect(text(0)).toContain(`st."type" = 'HARVEST_IN' AND st."quantityDelta" > 0`);
        expect(text(1)).toContain(`st."type" = 'CONSUMPTION' AND st."quantityDelta" < 0 AND st."id" NOT IN (`);
        expect(sent(1).values).toContain(`${USE_REVERSAL_PREFIX}%`);
    });

    it('reports a cut instead of hiding it, and returns at most the cap', async () => {
        $queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(uses(HARVEST_DERIVATION_PARENT_CAP + 1));
        const over = await findHarvestParents(db, ctx, input);
        expect(over.truncated).toBe(true);
        expect(over.lotIds).toHaveLength(HARVEST_DERIVATION_PARENT_CAP);

        $queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(uses(HARVEST_DERIVATION_PARENT_CAP));
        expect(await findHarvestParents(db, ctx, input)).toMatchObject({ truncated: false });
    });

    it('a cut read of the uses is a cut, even when few lots came back', async () => {
        const many = Array.from({ length: FIELD_CONSUMPTION_CAP + 1 }, (_, i) => ({
            parcelId: 'parcel-1',
            lotId: 'one',
            at: new Date(Date.UTC(2026, 4, 1, 0, 0, i)),
        }));
        $queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(many);
        expect(await findHarvestParents(db, ctx, input)).toMatchObject({ lotIds: ['one'], truncated: true });
    });
});

describe('findConsumptionFields — one query, and a cut is a fact', () => {
    const pairs = (n: number) => Array.from({ length: n }, (_, i) => ({ lotId: 'R', parcelId: `p${i}` }));

    it('reads one past the cap', async () => {
        $queryRaw.mockResolvedValueOnce(pairs(TRACE_FIELD_PAIR_CAP + 1));
        const res = await InventoryRepository.findConsumptionFields(db, ctx, ['R'], 'R');
        expect(res.truncated).toBe(true);
        expect(res.pairs).toHaveLength(TRACE_FIELD_PAIR_CAP);
        expect(sent(0).values.at(-1)).toBe(TRACE_FIELD_PAIR_CAP + 1);

        $queryRaw.mockResolvedValueOnce(pairs(TRACE_FIELD_PAIR_CAP));
        expect((await InventoryRepository.findConsumptionFields(db, ctx, ['R'], 'R')).truncated).toBe(false);
    });

    it('asks nothing for no lots', async () => {
        expect(await InventoryRepository.findConsumptionFields(db, ctx, [], 'R')).toEqual({ pairs: [], truncated: false });
        expect($queryRaw).not.toHaveBeenCalled();
    });
});
