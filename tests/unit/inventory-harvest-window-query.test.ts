/**
 * The harvest genealogy read is BATCHED and BOUNDED (#3504).
 *
 * `findInputLotsConsumedOnParcel` finds a harvest's DERIVATION parents in two
 * queries whatever the number of lots: the field's previous harvest, then the
 * distinct lots consumed in the window after it. This file pins that shape on
 * a fake client, DB-free, so a refactor that loops a query per lot, drops the
 * window, forgets to net a returned movement, or loses the read-one-past-the-cap
 * fails here. The queries are raw SQL (the ledger has no relation to LogEntry),
 * so what is read here is their text and their bound values. The behaviour
 * against real rows is
 * `tests/integration/harvest-provenance-season-window.test.ts` and
 * `tests/integration/stock-returns-on-delete.test.ts`.
 */
import { makeRequestContext } from '../helpers/make-context';
import { InventoryRepository, HARVEST_DERIVATION_PARENT_CAP } from '@/app-layer/repositories/InventoryRepository';
import type { PrismaTx } from '@/lib/db-context';

const queryRaw = jest.fn();
const db = { $queryRaw: queryRaw } as unknown as PrismaTx;
const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme' });

const H = new Date('2026-08-01T00:00:00.000Z');
const P = new Date('2025-08-01T00:00:00.000Z');
const input = { parcelId: 'parcel-1', harvestedAt: H, logEntryId: 'entry-h2' };

/** Call `n` as `text with $1…` plus its values, whitespace folded. */
function sent(n: number): { text: string; values: unknown[] } {
    const q = queryRaw.mock.calls[n][0] as { text: string; values: unknown[] };
    return { text: q.text.replace(/\s+/g, ' '), values: q.values };
}
/** The value bound right after `before` in the statement. */
function boundAfter(q: { text: string; values: unknown[] }, before: string): unknown {
    const at = q.text.indexOf(before);
    if (at < 0) return undefined;
    const m = /^\$(\d+)/.exec(q.text.slice(at + before.length));
    return m ? q.values[Number(m[1]) - 1] : undefined;
}

const answer = (previous: Date | null, lots: string[]) => {
    queryRaw
        .mockResolvedValueOnce(previous ? [{ occurredAt: previous }] : [])
        .mockResolvedValueOnce(lots.map((lotId) => ({ lotId })));
};
const lots = (n: number) => Array.from({ length: n }, (_, i) => `lot-${i}`);

beforeEach(() => queryRaw.mockReset());

describe('findInputLotsConsumedOnParcel — two queries, a season window, a visible cap', () => {
    it('reads the previous harvest once and the window once, however many lots there are', async () => {
        answer(P, lots(40));

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(queryRaw).toHaveBeenCalledTimes(2);
        expect(res.lotIds).toHaveLength(40);
        expect(res.truncated).toBe(false);
        expect(res.previousHarvestAt).toEqual(P);
    });

    it('the previous harvest is strictly earlier, from this field, and never this harvest itself', async () => {
        answer(null, []);

        await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        const q = sent(0);
        expect(q.text).toContain(`st."type" = 'HARVEST_IN'`);
        expect(boundAfter(q, 'st."tenantId" = ')).toBe('t1');
        expect(boundAfter(q, 'le."id" <> ')).toBe('entry-h2');
        expect(boundAfter(q, 'le."occurredAt" < ')).toBe(H.toISOString());
        // Both places a harvest's field is recorded count.
        expect(boundAfter(q, `l."attributesJson"->>'harvestedFromParcelId' = `)).toBe('parcel-1');
        expect(boundAfter(q, 'OR op."parcelId" = ')).toBe('parcel-1');
        // A harvest taken back in full bounds no season.
        expect(q.text).toContain('HAVING SUM(st."quantityDelta") > 0');
        expect(q.text).toContain('ORDER BY le."occurredAt" DESC, le."id" DESC LIMIT 1');
    });

    it('bounds the consumption window as (previous, this] when there is a previous harvest', async () => {
        answer(P, []);

        await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        const q = sent(1);
        expect(q.text).toContain(`st."type" = 'CONSUMPTION'`);
        expect(boundAfter(q, 'st."tenantId" = ')).toBe('t1');
        expect(boundAfter(q, 'op."parcelId" = ')).toBe('parcel-1');
        expect(boundAfter(q, 'le."occurredAt" <= ')).toBe(H.toISOString());
        expect(boundAfter(q, 'le."occurredAt" > ')).toBe(P.toISOString());
        expect(boundAfter(q, 'LIMIT ')).toBe(HARVEST_DERIVATION_PARENT_CAP + 1);
    });

    it('counts distinct lots, and not one whose consumption was given back', async () => {
        answer(P, []);

        await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        const q = sent(1);
        expect(q.text).toContain('GROUP BY st."lotId", le."id" HAVING SUM(st."quantityDelta") < 0');
        // The LIMIT applies after this grouping, so it counts LOTS.
        expect(q.text).toMatch(/GROUP BY used\."lotId" ORDER BY MAX\(used\."occurredAt"\) DESC, used\."lotId" DESC LIMIT/);
    });

    it('a first harvest takes everything up to its instant — no lower bound', async () => {
        answer(null, ['a']);

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(boundAfter(sent(1), 'le."occurredAt" <= ')).toBe(H.toISOString());
        expect(sent(1).text).not.toContain('le."occurredAt" > ');
        expect(res.previousHarvestAt).toBeNull();
    });

    it('reports a cut instead of hiding it, and returns at most the cap', async () => {
        answer(null, lots(HARVEST_DERIVATION_PARENT_CAP + 1));

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(res.truncated).toBe(true);
        expect(res.lotIds).toHaveLength(HARVEST_DERIVATION_PARENT_CAP);
    });

    it('exactly the cap is not a cut', async () => {
        answer(null, lots(HARVEST_DERIVATION_PARENT_CAP));

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(res.truncated).toBe(false);
        expect(res.lotIds).toHaveLength(HARVEST_DERIVATION_PARENT_CAP);
    });
});
