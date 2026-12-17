/**
 * The harvest genealogy read is BATCHED and BOUNDED (#3504).
 *
 * `findInputLotsConsumedOnParcel` finds a harvest's DERIVATION parents in two
 * queries whatever the number of lots: the field's previous harvest, then the
 * distinct lots consumed in the window after it. This file pins that shape on
 * a fake client, DB-free, so a refactor that loops a query per lot, drops the
 * window, or loses the read-one-past-the-cap fails here. The window's
 * behaviour against real rows is
 * `tests/integration/harvest-provenance-season-window.test.ts`.
 */
import { makeRequestContext } from '../helpers/make-context';
import { InventoryRepository, HARVEST_DERIVATION_PARENT_CAP } from '@/app-layer/repositories/InventoryRepository';
import type { PrismaTx } from '@/lib/db-context';

const findFirst = jest.fn();
const findMany = jest.fn();
const db = { stockTransaction: { findFirst, findMany } } as unknown as PrismaTx;
const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme' });

const H = new Date('2026-08-01T00:00:00.000Z');
const P = new Date('2025-08-01T00:00:00.000Z');
const input = { parcelId: 'parcel-1', harvestedAt: H, logEntryId: 'entry-h2' };

beforeEach(() => {
    findFirst.mockReset();
    findMany.mockReset();
});

describe('findInputLotsConsumedOnParcel — two queries, a season window, a visible cap', () => {
    it('reads the previous harvest once and the window once, however many lots there are', async () => {
        findFirst.mockResolvedValue({ logEntry: { occurredAt: P } });
        findMany.mockResolvedValue(Array.from({ length: 40 }, (_, i) => ({ lotId: `lot-${i}` })));

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(findFirst).toHaveBeenCalledTimes(1);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(res.lotIds).toHaveLength(40);
        expect(res.truncated).toBe(false);
        expect(res.previousHarvestAt).toEqual(P);
    });

    it('the previous harvest is strictly earlier, from this field, and never this harvest itself', async () => {
        findFirst.mockResolvedValue(null);
        findMany.mockResolvedValue([]);

        await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        const args = findFirst.mock.calls[0][0];
        expect(args.where).toMatchObject({
            tenantId: 't1',
            type: 'HARVEST_IN',
            logEntryId: { not: 'entry-h2' },
            logEntry: { is: { occurredAt: { lt: H } } },
        });
        // Both places a harvest's field is recorded count.
        expect(args.where.OR).toEqual([
            { lot: { is: { attributesJson: { path: ['harvestedFromParcelId'], equals: 'parcel-1' } } } },
            { logEntry: { is: { operationParcel: { is: { parcelId: 'parcel-1' } } } } },
        ]);
        expect(args.orderBy).toEqual([{ logEntry: { occurredAt: 'desc' } }, { id: 'desc' }]);
    });

    it('bounds the consumption window as (previous, this] when there is a previous harvest', async () => {
        findFirst.mockResolvedValue({ logEntry: { occurredAt: P } });
        findMany.mockResolvedValue([]);

        await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        const args = findMany.mock.calls[0][0];
        expect(args.where).toEqual({
            tenantId: 't1',
            type: 'CONSUMPTION',
            logEntry: { is: { operationParcel: { is: { parcelId: 'parcel-1' } }, occurredAt: { lte: H, gt: P } } },
        });
        expect(args.distinct).toEqual(['lotId']);
        expect(args.orderBy).toEqual([{ logEntry: { occurredAt: 'desc' } }, { id: 'desc' }]);
        expect(args.take).toBe(HARVEST_DERIVATION_PARENT_CAP + 1);
    });

    it('a first harvest takes everything up to its instant — no lower bound', async () => {
        findFirst.mockResolvedValue(null);
        findMany.mockResolvedValue([{ lotId: 'a' }]);

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(findMany.mock.calls[0][0].where.logEntry.is.occurredAt).toEqual({ lte: H });
        expect(res.previousHarvestAt).toBeNull();
    });

    it('reports a cut instead of hiding it, and returns at most the cap', async () => {
        findFirst.mockResolvedValue(null);
        findMany.mockResolvedValue(
            Array.from({ length: HARVEST_DERIVATION_PARENT_CAP + 1 }, (_, i) => ({ lotId: `lot-${i}` })),
        );

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(res.truncated).toBe(true);
        expect(res.lotIds).toHaveLength(HARVEST_DERIVATION_PARENT_CAP);
    });

    it('exactly the cap is not a cut', async () => {
        findFirst.mockResolvedValue(null);
        findMany.mockResolvedValue(
            Array.from({ length: HARVEST_DERIVATION_PARENT_CAP }, (_, i) => ({ lotId: `lot-${i}` })),
        );

        const res = await InventoryRepository.findInputLotsConsumedOnParcel(db, ctx, input);

        expect(res.truncated).toBe(false);
        expect(res.lotIds).toHaveLength(HARVEST_DERIVATION_PARENT_CAP);
    });
});
