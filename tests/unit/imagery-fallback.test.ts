/**
 * Earth Engine as the fallback imagery source (owner 2026-12-19, "automatic
 * on failure"): asked only when our own source THROWS and credentials exist;
 * every fallback logged; with both down, the ORIGINAL error.
 */
// GEE credentials present, and the platform farm is «platform-farm».
const mockEnv: Record<string, string | undefined> = {};
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return { env: new Proxy(actual.env, { get: (t, k) => (k in mockEnv ? mockEnv[k as string] : t[k as string]) }) };
});

const warn = jest.fn();
const error = jest.fn();
jest.mock('@/lib/observability/logger', () => ({ logger: { warn: (...a: unknown[]) => warn(...a), error: (...a: unknown[]) => error(...a), info: jest.fn() } }));

const eeMeans = jest.fn();
jest.mock('@/lib/agro/earth-engine', () => ({ getIndexMeansForPolygon: (...a: unknown[]) => eeMeans(...a) }));
const composite = jest.fn();
jest.mock('@/lib/imagery/parcel-indices', () => ({
    ...jest.requireActual('@/lib/imagery/parcel-indices'),
    parcelComposite: (...a: unknown[]) => composite(...a),
}));
const rows = jest.fn();
jest.mock('@/lib/db-context', () => ({ runInTenantContext: (_c: unknown, fn: (db: unknown) => unknown) => fn({ $queryRaw: () => rows() }) }));
jest.mock('@/app-layer/usecases/parcel-risk', () => ({ networkImageryDeps: {} }));

import { fallbackFor, withEarthEngineFallback } from '@/app-layer/usecases/imagery-fallback';
import { readBlockIndexMeans } from '@/app-layer/usecases/block-imagery';
import { makeRequestContext } from '../helpers/make-context';

const on = { configured: () => true };
const off = { configured: () => false };

beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(mockEnv, { GEE_PROJECT_ID: 'p', GEE_SERVICE_ACCOUNT_KEY: '{}', PLATFORM_TENANT_SLUG: 'platform-farm' });
});

describe('fallbackFor — the platform farm only (owner 2026-12-19; the EE project is non-commercial, #3523)', () => {
    it('the platform farm, with credentials: yes', () => {
        expect(fallbackFor({ tenantSlug: 'platform-farm' }).configured()).toBe(true);
    });

    it('any other farm: no, credentials or not', () => {
        expect(fallbackFor({ tenantSlug: 'some-farm' }).configured()).toBe(false);
        expect(fallbackFor({ tenantSlug: undefined }).configured()).toBe(false);
    });

    it('no credentials, or no platform farm configured: no', () => {
        mockEnv.GEE_SERVICE_ACCOUNT_KEY = undefined;
        expect(fallbackFor({ tenantSlug: 'platform-farm' }).configured()).toBe(false);
        Object.assign(mockEnv, { GEE_SERVICE_ACCOUNT_KEY: '{}', PLATFORM_TENANT_SLUG: undefined });
        expect(fallbackFor({ tenantSlug: 'platform-farm' }).configured()).toBe(false);
    });
});

describe('withEarthEngineFallback', () => {
    it('our source answering: Earth Engine is not asked', async () => {
        const ee = jest.fn();
        expect(await withEarthEngineFallback('t', async () => 1, ee, on)).toEqual({ value: 1, source: 'sentinel2' });
        expect(ee).not.toHaveBeenCalled();
    });

    it('our source throwing: Earth Engine answers, and the fallback is logged', async () => {
        const r = await withEarthEngineFallback('briefing', async () => { throw new Error('STAC 503'); }, async () => 2, on);
        expect(r).toEqual({ value: 2, source: 'earthengine' });
        expect(warn).toHaveBeenCalledWith('imagery.fallback', expect.objectContaining({ what: 'briefing', reason: 'STAC 503' }));
    });

    it('no credentials: the original error, Earth Engine not asked', async () => {
        const ee = jest.fn();
        await expect(withEarthEngineFallback('t', async () => { throw new Error('STAC 503'); }, ee, off)).rejects.toThrow('STAC 503');
        expect(ee).not.toHaveBeenCalled();
    });

    it('both failing: the ORIGINAL error, both logged', async () => {
        await expect(
            withEarthEngineFallback('t', async () => { throw new Error('STAC 503'); }, async () => { throw new Error('EE quota'); }, on),
        ).rejects.toThrow('STAC 503');
        expect(error).toHaveBeenCalledWith('imagery.fallback-failed', expect.objectContaining({ reason: 'STAC 503', earthEngine: 'EE quota' }));
    });
});

describe('readBlockIndexMeans — the briefing falls back too', () => {
    const ctx = makeRequestContext('READER', { tenantId: 't-1' });
    const OUTLINE = { type: 'MultiPolygon', coordinates: [[[[24.6, 43.4], [24.61, 43.4], [24.61, 43.41], [24.6, 43.4]]]] };
    const ROW = { epsg: 32635, west: 24.6, south: 43.4, east: 24.61, north: 43.41, geojson: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}', cells: [], wgs84: JSON.stringify(OUTLINE) };

    it('reads the block outline from Earth Engine when our source throws, marked as such', async () => {
        rows.mockResolvedValue([ROW]);
        composite.mockRejectedValue(new Error('sentinel: timeout'));
        eeMeans.mockResolvedValue({ ndvi: 0.5, ndmi: 0.1, acquiredDate: '2026-12-10', withinField: null });
        const m = await readBlockIndexMeans(ctx, 'loc-1', '2026-11-18', '2026-12-18', {} as never, on);
        expect(m).toEqual({ ndvi: 0.5, ndmi: 0.1, acquiredDate: '2026-12-10', source: 'earthengine' });
        expect(eeMeans).toHaveBeenCalledWith(OUTLINE, { start: '2026-11-18', end: '2026-12-19' });
    });

    it('our source answering is `sentinel2`; nothing seen is null', async () => {
        rows.mockResolvedValue([ROW]);
        composite.mockResolvedValue({ means: { ndvi: 0.6, ndmi: 0.2, acquiredDate: '2026-12-15' }, zones: [] });
        expect((await readBlockIndexMeans(ctx, 'loc-1', '2026-11-18', '2026-12-18', {} as never, on)).source).toBe('sentinel2');
        composite.mockResolvedValue({ means: { ndvi: null, ndmi: null, acquiredDate: null }, zones: [] });
        expect((await readBlockIndexMeans(ctx, 'loc-1', '2026-11-18', '2026-12-18', {} as never, on)).source).toBeNull();
        expect(eeMeans).not.toHaveBeenCalled();
    });
});
