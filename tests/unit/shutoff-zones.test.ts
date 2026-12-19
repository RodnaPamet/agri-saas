/**
 * A parcel's shut-off zones (#3540 step 7): the «Какво важи» widths, one zone
 * when no-fertiliser and no-spray are the same width, two when they differ,
 * none with no water near, and a pending reason when the width is unknown.
 */
const rules = jest.fn();
jest.mock('@/app-layer/usecases/parcel-land-rules', () => ({ getParcelLandRules: (...a: unknown[]) => rules(...a) }));
const zoneRow = jest.fn();
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_c: unknown, fn: (db: unknown) => unknown) =>
        fn({ osmWaterLoad: { findFirst: async () => ({ id: 'osm-1' }) }, $queryRaw: (q: { values: unknown[] }) => zoneRow(q) }),
}));

import { getParcelShutoffZones, shutoffLabel } from '@/app-layer/usecases/shutoff-zones';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('READER', { tenantId: 't-1' });
const strip = (metres: number, extra: Record<string, unknown> = {}) => ({
    waterStrip: { applies: 'yes', metres, noSprayMetres: metres, pending: [], assumedInZone: false, ...extra },
});
const POLY = JSON.stringify({ type: 'MultiPolygon', coordinates: [[[[24.6, 43.4], [24.6, 43.41], [24.61, 43.4], [24.6, 43.4]]]] });

beforeEach(() => {
    jest.clearAllMocks();
    zoneRow.mockResolvedValue([{ geojson: POLY, areaM2: 1500 }]);
});

it('one zone for both when the widths agree', async () => {
    rules.mockResolvedValue(strip(10));
    const z = await getParcelShutoffZones(ctx, 'p-1');
    expect(z.status).toBe('zones');
    expect(z.zones.map((x) => [x.kind, x.metres])).toEqual([['both', 10]]);
    expect(zoneRow).toHaveBeenCalledTimes(1);
    expect(shutoffLabel(z.zones[0]!)).toBe('Без торене и препарати (10 м)');
});

it('two zones when the nitrate programme is wider than ДЗЕС 4', async () => {
    rules.mockResolvedValue(strip(50, { noSprayMetres: 10, assumedInZone: true }));
    const z = await getParcelShutoffZones(ctx, 'p-1');
    expect(z.zones.map((x) => [x.kind, x.metres])).toEqual([['no-fertiliser', 50], ['no-spray', 10]]);
    expect(z.assumedInZone).toBe(true);
    expect(z.zones.map(shutoffLabel)).toEqual(['Без торене (50 м)', 'Без препарати (10 м)']);
});

it('no water near: no zone, nothing read', async () => {
    rules.mockResolvedValue({ waterStrip: { applies: 'no', metres: null, noSprayMetres: null, pending: [], assumedInZone: false } });
    expect(await getParcelShutoffZones(ctx, 'p-1')).toEqual({ status: 'none', pending: [], assumedInZone: false, zones: [] });
    expect(zoneRow).not.toHaveBeenCalled();
});

it('a width not yet known: no zone, and why', async () => {
    rules.mockResolvedValue({ waterStrip: { applies: 'unknown', metres: null, noSprayMetres: null, pending: ['slope'], assumedInZone: false } });
    expect(await getParcelShutoffZones(ctx, 'p-1')).toMatchObject({ status: 'unknown', pending: ['slope'], zones: [] });
});

it('a strip that misses the parcel is no zone', async () => {
    rules.mockResolvedValue(strip(5));
    zoneRow.mockResolvedValue([]);
    expect((await getParcelShutoffZones(ctx, 'p-1')).status).toBe('none');
});
