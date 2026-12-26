/* eslint-disable @typescript-eslint/no-explicit-any -- standard
 * test-mock pattern; per-line typing has poor cost/benefit ratio. */

/**
 * Unit tests for `src/app-layer/usecases/grain-bin.ts`.
 *
 * Covers:
 *   - listBins — read gate, BIN/STORAGE-only filter, ONE batched grouped
 *     aggregate (no N+1, no row cap), per-unit conversion to tonnes, and the
 *     honest mixed-units state when stock has no tonnage.
 *   - createBin / updateBin — sanitises name/description/key, audits as a
 *     Location, non-negative capacity guard.
 */

const mockDb = {
    location: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    inventoryLot: { groupBy: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    unit: { findMany: jest.fn() },
} as any;

/** Global `Unit` rows the grouped sums resolve against. */
const TONNE = { id: 'unit-t', key: 't', symbol: 't' };
const KILO = { id: 'unit-kg', key: 'kg', symbol: 'kg' };
const EACH = { id: 'unit-each', key: 'each', symbol: 'ea' };

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

jest.mock('@/app-layer/events/audit', () => ({
    logEvent: jest.fn(),
}));

jest.mock('@/lib/security/sanitize', () => ({
    sanitizePlainText: jest.fn((s: string) => `SAN::${s}`),
}));

const assertWithinLimit: jest.Mock = jest.fn();
jest.mock('@/lib/billing/entitlements', () => ({
    assertWithinLimit: (...a: unknown[]) => assertWithinLimit(...a),
}));

import { logEvent } from '@/app-layer/events/audit';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { listBins, createBin, updateBin, deleteBin } from '@/app-layer/usecases/grain-bin';
import { makeRequestContext } from '../helpers/make-context';

beforeEach(() => {
    jest.clearAllMocks();
});

const adminCtx = makeRequestContext('ADMIN', { tenantSlug: 'acme', tenantId: 'tenant-1', userId: 'user-1' });
const readerCtx = makeRequestContext('READER', { tenantSlug: 'acme', tenantId: 'tenant-1' });

describe('listBins', () => {
    it('filters to BIN/STORAGE kinds and computes fill in ONE grouped query (no N+1)', async () => {
        mockDb.location.findMany.mockResolvedValue([
            { id: 'bin-1', name: 'Bin A', key: null, kind: 'BIN', status: 'ACTIVE', description: null, capacityTonnes: 100 },
            { id: 'bin-2', name: 'Bin B', key: null, kind: 'STORAGE', status: 'ACTIVE', description: null, capacityTonnes: null },
        ]);
        // One grouped result per kind rule.
        mockDb.inventoryLot.groupBy
            .mockResolvedValueOnce([
                { locationId: 'bin-1', unitId: TONNE.id, _sum: { quantityOnHand: 45 }, _count: { _all: 2 } },
            ])
            .mockResolvedValueOnce([
                { locationId: 'bin-2', unitId: TONNE.id, _sum: { quantityOnHand: 8 }, _count: { _all: 1 } },
            ]);
        mockDb.unit.findMany.mockResolvedValue([TONNE]);

        const bins = await listBins(adminCtx);

        // Bin filter applied.
        const locArgs = mockDb.location.findMany.mock.calls[0][0];
        expect(locArgs.where.kind).toEqual({ in: ['BIN', 'STORAGE'] });
        expect(locArgs.where).toMatchObject({ tenantId: 'tenant-1', deletedAt: null });

        // TWO aggregates for the whole list — one per kind rule (BIN counts
        // produce, STORAGE counts all stock) — and crucially NOT one per bin:
        // the query count must not grow with the number of bins.
        expect(mockDb.inventoryLot.groupBy).toHaveBeenCalledTimes(2);
        const lotArgs = mockDb.inventoryLot.groupBy.mock.calls[0][0];
        expect(lotArgs.by).toEqual(['locationId', 'unitId']);
        // First call: the BIN rows, produce-filtered.
        expect(lotArgs.where.locationId).toEqual({ in: ['bin-1'] });
        expect(lotArgs.where.item).toEqual({ is: { category: 'HARVESTED_PRODUCE' } });
        // Second call: the STORAGE rows, with NO category filter.
        const storeArgs = mockDb.inventoryLot.groupBy.mock.calls[1][0];
        expect(storeArgs.where.locationId).toEqual({ in: ['bin-2'] });
        expect(storeArgs.where.item).toBeUndefined();
        // No row cap: a `take` here is what silently truncated bins farm-wide.
        expect(lotArgs.take).toBeUndefined();

        // Bin A: 45 t / capacity 100 ⇒ fill 0.45 ; 2 lots.
        expect(bins[0]).toMatchObject({
            id: 'bin-1', storedTonnes: 45, capacityTonnes: 100, fillPct: 0.45,
            lotCount: 2, mixedUnits: false, unconvertible: [],
        });
        // Bin B: no capacity ⇒ fillPct null ; stored 8 t.
        expect(bins[1]).toMatchObject({
            id: 'bin-2', storedTonnes: 8, capacityTonnes: null, fillPct: null, lotCount: 1,
        });
    });

    it('converts a kg lot in a tonne bin instead of reporting 1000x the fill', async () => {
        // The shipped demo data: 320 kg in a 500 t bin. The old code summed raw
        // quantities and rendered 64% for a bin 0.064% full.
        mockDb.location.findMany.mockResolvedValue([
            { id: 'bin-kg', name: 'Bin A', key: null, kind: 'BIN', status: 'ACTIVE', description: null, capacityTonnes: 500 },
        ]);
        mockDb.inventoryLot.groupBy.mockResolvedValue([
            { locationId: 'bin-kg', unitId: KILO.id, _sum: { quantityOnHand: 320 }, _count: { _all: 2 } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([KILO]);

        const [bin] = await listBins(adminCtx);

        expect(bin.storedTonnes).toBe(0.32);
        expect(bin.fillPct).toBe(0.0006); // 0.32 / 500, 4dp — NOT 0.64
        expect(bin.mixedUnits).toBe(false); // kg IS convertible; nothing is hidden
        expect(bin.lotCount).toBe(2);
    });

    it('sums mixed WEIGHT units into one correct tonnage', async () => {
        mockDb.location.findMany.mockResolvedValue([
            { id: 'bin-1', name: 'Bin A', key: null, kind: 'BIN', status: 'ACTIVE', description: null, capacityTonnes: 10 },
        ]);
        mockDb.inventoryLot.groupBy.mockResolvedValue([
            { locationId: 'bin-1', unitId: TONNE.id, _sum: { quantityOnHand: 2 }, _count: { _all: 1 } },
            { locationId: 'bin-1', unitId: KILO.id, _sum: { quantityOnHand: 500 }, _count: { _all: 3 } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([TONNE, KILO]);

        const [bin] = await listBins(adminCtx);

        expect(bin.storedTonnes).toBe(2.5); // 2 t + 500 kg
        expect(bin.fillPct).toBe(0.25);
        expect(bin.lotCount).toBe(4);
        expect(bin.mixedUnits).toBe(false);
    });

    it('suppresses fillPct and reports the stock when a unit has no tonnage', async () => {
        mockDb.location.findMany.mockResolvedValue([
            { id: 'bin-1', name: 'Bin A', key: null, kind: 'BIN', status: 'ACTIVE', description: null, capacityTonnes: 100 },
        ]);
        mockDb.inventoryLot.groupBy.mockResolvedValue([
            { locationId: 'bin-1', unitId: TONNE.id, _sum: { quantityOnHand: 40 }, _count: { _all: 1 } },
            { locationId: 'bin-1', unitId: EACH.id, _sum: { quantityOnHand: 12 }, _count: { _all: 1 } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([TONNE, EACH]);

        const [bin] = await listBins(adminCtx);

        // The convertible part is still reported honestly...
        expect(bin.storedTonnes).toBe(40);
        expect(bin.lotCount).toBe(2);
        // ...but a percentage would be a partial truth, so there isn't one.
        expect(bin.mixedUnits).toBe(true);
        expect(bin.fillPct).toBeNull();
        expect(bin.unconvertible).toEqual([
            { unitKey: 'each', symbol: 'ea', quantity: 12, lotCount: 1 },
        ]);
    });

    it('counts ALL stock for a STORAGE row, produce only for a BIN', async () => {
        // A STORAGE row is a barn/store — it is where seed and fertiliser live,
        // so a produce-only fill made a full barn read as empty capacity. This
        // is the only behavioural difference between the two kinds.
        mockDb.location.findMany.mockResolvedValue([
            { id: 'store-1', name: 'Main Store', key: null, kind: 'STORAGE', status: 'ACTIVE', description: null, capacityTonnes: 50 },
        ]);
        mockDb.inventoryLot.groupBy.mockResolvedValue([
            { locationId: 'store-1', unitId: KILO.id, _sum: { quantityOnHand: 25_000 }, _count: { _all: 4 } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([KILO]);

        const [store] = await listBins(adminCtx);

        // Only the STORAGE aggregate runs (no BIN rows to query for).
        expect(mockDb.inventoryLot.groupBy).toHaveBeenCalledTimes(1);
        expect(mockDb.inventoryLot.groupBy.mock.calls[0][0].where.item).toBeUndefined();
        expect(store.storedTonnes).toBe(25); // 25 000 kg of seed + fertiliser
        expect(store.fillPct).toBe(0.5);
    });

    it('short-circuits with no lot query when there are no bins', async () => {
        mockDb.location.findMany.mockResolvedValue([]);
        const bins = await listBins(adminCtx);
        expect(bins).toEqual([]);
        expect(mockDb.inventoryLot.groupBy).not.toHaveBeenCalled();
    });
});

describe('createBin', () => {
    it('sanitises name/description/key, defaults kind BIN, audits as Location', async () => {
        mockDb.location.create.mockResolvedValue({ id: 'bin-1', name: 'SAN::Bin A', kind: 'BIN', capacityTonnes: 100 });
        await createBin(adminCtx, { name: 'Bin A', description: 'main store', key: 'BIN-A', capacityTonnes: 100 });
        expect(sanitizePlainText).toHaveBeenCalledWith('Bin A');
        expect(sanitizePlainText).toHaveBeenCalledWith('main store');
        expect(sanitizePlainText).toHaveBeenCalledWith('BIN-A');
        const data = mockDb.location.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ tenantId: 'tenant-1', name: 'SAN::Bin A', kind: 'BIN', capacityTonnes: 100 });
        const payload = (logEvent as jest.Mock).mock.calls[0][2];
        expect(payload.entityType).toBe('Location');
        expect(payload.detailsJson.summary).toMatch(/grain/i);
    });

    it('rejects a negative capacity', async () => {
        await expect(createBin(adminCtx, { name: 'Bin A', capacityTonnes: -1 })).rejects.toThrow(/zero or positive/i);
    });

    it('READER cannot create', async () => {
        await expect(createBin(readerCtx, { name: 'Bin A' })).rejects.toThrow();
        expect(mockDb.location.create).not.toHaveBeenCalled();
    });
});

describe('updateBin', () => {
    it('throws notFound when the bin is missing (or is a FIELD)', async () => {
        mockDb.location.findFirst.mockResolvedValue(null);
        await expect(updateBin(adminCtx, 'missing', { name: 'X' })).rejects.toThrow(/not found/i);
    });

    it('updates + audits', async () => {
        mockDb.location.findFirst.mockResolvedValue({ id: 'bin-1' });
        mockDb.location.update.mockResolvedValue({ id: 'bin-1', name: 'SAN::Bin A2', kind: 'BIN', capacityTonnes: 120 });
        await updateBin(adminCtx, 'bin-1', { name: 'Bin A2', capacityTonnes: 120 });
        expect(sanitizePlainText).toHaveBeenCalledWith('Bin A2');
        expect(logEvent).toHaveBeenCalledTimes(1);
    });
});

describe('deleteBin', () => {
    const BIN = { id: 'bin-1', name: 'Bin A', kind: 'BIN' };

    it('refuses while stock is still assigned', async () => {
        // Lots have no FK cascade to Location, so deleting an occupied bin
        // leaves them pointing at a soft-deleted row: still on hand, still
        // counted in inventory, invisible to every bin view.
        mockDb.location.findFirst.mockResolvedValue(BIN);
        mockDb.inventoryLot.count.mockResolvedValue(3);

        await expect(deleteBin(adminCtx, 'bin-1')).rejects.toThrow(/still holds 3 lot/i);
        expect(mockDb.location.update).not.toHaveBeenCalled();
        expect(logEvent).not.toHaveBeenCalled();
    });

    it('counts stock of ANY category, not just produce', async () => {
        mockDb.location.findFirst.mockResolvedValue({ ...BIN, kind: 'STORAGE' });
        mockDb.inventoryLot.count.mockResolvedValue(1);

        await expect(deleteBin(adminCtx, 'bin-1')).rejects.toThrow(/still holds/i);
        // Seed in a barn orphans exactly like grain does.
        expect(mockDb.inventoryLot.count.mock.calls[0][0].where.item).toBeUndefined();
    });

    it('soft-deletes an empty bin and audits it', async () => {
        mockDb.location.findFirst.mockResolvedValue(BIN);
        mockDb.inventoryLot.count.mockResolvedValue(0);
        mockDb.location.update.mockResolvedValue({ id: 'bin-1' });

        const res = await deleteBin(adminCtx, 'bin-1');

        expect(res).toEqual({ id: 'bin-1', deleted: true });
        // Soft delete, never a hard delete.
        const data = mockDb.location.update.mock.calls[0][0].data;
        expect(data.deletedAt).toBeInstanceOf(Date);
        expect(data.deletedByUserId).toBe('user-1');
        const payload = (logEvent as jest.Mock).mock.calls[0][2];
        expect(payload.action).toBe('SOFT_DELETE');
        expect(payload.entityType).toBe('Location');
    });

    it('throws notFound for a FIELD or another tenant\'s row', async () => {
        mockDb.location.findFirst.mockResolvedValue(null);
        await expect(deleteBin(adminCtx, 'field-1')).rejects.toThrow(/not found/i);
    });

    it('READER cannot delete', async () => {
        await expect(deleteBin(readerCtx, 'bin-1')).rejects.toThrow();
        expect(mockDb.location.update).not.toHaveBeenCalled();
    });
});

describe('createBin — plan gate', () => {
    it('gates on the same `location` cap as createLocation', async () => {
        // A bin IS a Location row and the entitlement counter has always
        // counted every Location regardless of kind, so the grain endpoint
        // bypassing the gate let a FREE tenant mint unlimited Locations —
        // while each bin silently ate the field budget createLocation is
        // checked against.
        mockDb.location.create.mockResolvedValue({
            id: 'bin-1', name: 'SAN::Bin A', kind: 'BIN', capacityTonnes: 100,
        });

        await createBin(adminCtx, { name: 'Bin A', capacityTonnes: 100 });

        expect(assertWithinLimit).toHaveBeenCalledWith(adminCtx, 'location', mockDb);
    });

    it('checks the limit BEFORE writing the row', async () => {
        assertWithinLimit.mockRejectedValueOnce(
            new Error('plan_limit_exceeded: location'),
        );

        await expect(createBin(adminCtx, { name: 'Bin A' })).rejects.toThrow(
            /plan_limit_exceeded/,
        );
        expect(mockDb.location.create).not.toHaveBeenCalled();
        expect(logEvent).not.toHaveBeenCalled();
    });

    it('does not consult the plan for a READER (authz first)', async () => {
        await expect(createBin(readerCtx, { name: 'Bin A' })).rejects.toThrow();
        // Cheap authz rejection must not cost a billing read.
        expect(assertWithinLimit).not.toHaveBeenCalled();
    });
});

describe('archived bins', () => {
    it('surfaces ARCHIVED rather than hiding the bin', async () => {
        // Hiding would be worse than it sounds: the grain UI cannot change a
        // Location's status (that is /locations' half of the split writer), so
        // a hidden archived bin has no route back from this page.
        mockDb.location.findMany.mockResolvedValue([
            {
                id: 'bin-old', name: 'Old Silo', key: null, kind: 'BIN',
                status: 'ARCHIVED', description: null, capacityTonnes: 100,
            },
        ]);
        mockDb.inventoryLot.groupBy.mockResolvedValue([]);
        mockDb.unit.findMany.mockResolvedValue([]);

        const [bin] = await listBins(adminCtx);

        expect(bin.status).toBe('ARCHIVED');
        // Still listed — the reads do NOT filter on status.
        const where = mockDb.location.findMany.mock.calls[0][0].where;
        expect(where.status).toBeUndefined();
    });
});
