/**
 * The map layers' usecase (#3595): `indexLayer` builds (or finds) the block's
 * composite and answers a signed tile URL; `indexTile` serves one tile for a
 * valid token, from the same cached composite.
 *
 * The composite builder, the tenant database and Redis are mocked; the token
 * is real, signed with the test `AUTH_SECRET`.
 */
const buildMock = jest.fn();
jest.mock('@/lib/imagery/index-composite', () => ({
    ...jest.requireActual('@/lib/imagery/index-composite'),
    buildIndexComposite: (...a: unknown[]) => buildMock(...a),
}));

const rows = jest.fn();
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (ctx: unknown, fn: (db: unknown) => unknown) => fn({ $queryRaw: () => rows(ctx) }),
}));

const store = new Map<string, string>();
const redis = {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => (store.set(k, v), 'OK')),
};
let redisOn = true;
jest.mock('@/lib/redis', () => ({ getRedis: () => (redisOn ? redis : null), getCacheRedis: () => (redisOn ? redis : null) }));
jest.mock('@/app-layer/usecases/parcel-risk', () => ({ networkImageryDeps: {} }));
// The Earth Engine FALLBACK (owner 2026-12-19), asked only when our source throws.
const eeTiles = jest.fn();
jest.mock('@/lib/agro/earth-engine', () => ({ getIndexTileUrl: (...a: unknown[]) => eeTiles(...a) }));

import { indexLayer, indexTile } from '@/app-layer/usecases/index-tiles';
import type { IndexComposite } from '@/lib/imagery/index-composite';
import { tileBox, utmFromLonLat } from '@/lib/imagery/index-tiles';
import { verifyTileToken } from '@/lib/imagery/tile-token';
import type { RequestContext } from '@/app-layer/types';

const ctx = { tenantId: 'tenant-1', userId: 'u1', role: 'EDITOR', permissions: { canRead: true } } as unknown as RequestContext;
const NOW = new Date('2026-12-18T12:00:00Z');
const ORIGIN = 'https://app.agrent.bg';

// A footprint row as `locationFootprintsSql` returns it: one 200 m square.
const ROW = {
    epsg: 32635,
    geojson: JSON.stringify({ type: 'MultiPolygon', coordinates: [[[[500100, 4799700], [500300, 4799700], [500300, 4799900], [500100, 4799900], [500100, 4799700]]]] }),
    cells: [],
    wgs84: JSON.stringify({ type: 'Polygon', coordinates: [[[27, 43.3], [27.01, 43.3], [27.01, 43.31], [27, 43.3]]] }),
    west: 27, south: 43.3, east: 27.01, north: 43.31,
};

// A composite covering one z15 tile, all NDVI 0.8.
const Z = 15, TX = 18_841, TY = 11_984;
function composite(): IndexComposite {
    const [w, s, e, n] = tileBox(Z, TX, TY);
    const [x, y] = utmFromLonLat((w + e) / 2, (s + n) / 2, 35);
    return { index: 'ndvi', epsg: 32635, originX: x - 2000, originY: y + 2000, pixelM: 10, width: 400, height: 400, values: new Float32Array(160_000).fill(0.8), box: { west: w, south: s, east: e, north: n }, acquiredDate: '2026-12-11', passes: 2 };
}

beforeEach(() => {
    jest.clearAllMocks();
    store.clear();
    redisOn = true;
    rows.mockResolvedValue([ROW]);
    buildMock.mockResolvedValue(composite());
});

const tokenOf = (url: string) => url.split('/index-tiles/')[1]!.split('/')[0]!;

describe('indexLayer', () => {
    it('answers a signed tile URL for the block, the index and the day, dated by the newest pass', async () => {
        const a = await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW });
        expect(a.configured).toBe(true);
        expect(a.date).toBe('2026-12-11');
        expect(a.tileUrl).toMatch(/^https:\/\/app\.agrent\.bg\/api\/public\/index-tiles\/[^/]+\/\{z\}\/\{x\}\/\{y\}$/);
        expect(verifyTileToken(tokenOf(a.tileUrl), NOW)).toEqual({ t: 'tenant-1', l: 'loc-1', i: 'ndvi', d: '2026-12-18', e: NOW.getTime() / 1000 + 6 * 3600 });
        // The 30 days ending on the day asked for.
        expect(buildMock.mock.calls[0].slice(0, 1)).toEqual(['ndvi']);
        expect(buildMock.mock.calls[0].slice(3, 5)).toEqual(['2026-11-18', '2026-12-18']);
    });

    it('falls back to 90 days when 30 had no clear pass', async () => {
        buildMock.mockResolvedValueOnce(null);
        const a = await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW });
        expect(a.tileUrl).not.toBe('');
        expect(buildMock.mock.calls.map((c) => c[3])).toEqual(['2026-11-18', '2026-09-19']);
    });

    it('is an empty layer with no outlines or no clear pass at all, and caches that too', async () => {
        buildMock.mockResolvedValue(null);
        expect(await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW })).toEqual({ configured: true, tileUrl: '' });
        expect(store.get('index-composite:v1:tenant-1:loc-1:ndvi:2026-12-18')).toBe('none');
        rows.mockResolvedValue([]);
        expect((await indexLayer(ctx, 'loc-2', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW })).tileUrl).toBe('');
    });

    it('reads the imagery once for the layer and all its tiles', async () => {
        const a = await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW });
        const c = verifyTileToken(tokenOf(a.tileUrl), NOW)!;
        await indexTile(c, Z, TX, TY);
        await indexTile(c, Z, TX + 1, TY);
        expect(buildMock).toHaveBeenCalledTimes(1);
    });

    it('our source failing: Earth Engine\'s own tiles, clipped to the outline, over the same 30 days', async () => {
        buildMock.mockRejectedValue(new Error('STAC 503'));
        eeTiles.mockResolvedValue({ tileUrl: 'https://earthengine.googleapis.com/v1/projects/p/maps/m/tiles/{z}/{x}/{y}', acquiredDate: '2026-12-12' });
        const a = await indexLayer(ctx, 'loc-1', 'ndmi', { date: '2026-12-18', origin: ORIGIN, now: NOW, fallback: { configured: () => true } });
        expect(a).toEqual({ configured: true, tileUrl: 'https://earthengine.googleapis.com/v1/projects/p/maps/m/tiles/{z}/{x}/{y}', date: '2026-12-12' });
        expect(eeTiles).toHaveBeenCalledWith(
            'ndmi',
            { west: 27, south: 43.3, east: 27.01, north: 43.31 },
            { start: '2026-11-18', end: '2026-12-19' },
            JSON.parse(ROW.wgs84),
        );
    });

    it('keeps the map working when both sources fail', async () => {
        buildMock.mockRejectedValue(new Error('STAC 503'));
        eeTiles.mockRejectedValue(new Error('EE down'));
        expect(await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW, fallback: { configured: () => true } })).toEqual({
            configured: true, tileUrl: '', date: '2026-12-18', error: 'generation_failed',
        });
    });

    it('keeps the map working when the imagery fails and there is no Earth Engine', async () => {
        buildMock.mockRejectedValue(new Error('STAC 503'));
        expect(await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW, fallback: { configured: () => false } })).toEqual({
            configured: true, tileUrl: '', date: '2026-12-18', error: 'generation_failed',
        });
    });

    it('works with no Redis, just uncached', async () => {
        redisOn = false;
        expect((await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW })).tileUrl).not.toBe('');
    });
});

describe('indexTile', () => {
    async function claims() {
        const url = (await indexLayer(ctx, 'loc-1', 'ndvi', { date: '2026-12-18', origin: ORIGIN, now: NOW })).tileUrl;
        return verifyTileToken(tokenOf(url), NOW)!;
    }

    it('renders a PNG for a tile on the fields', async () => {
        const png = await indexTile(await claims(), Z, TX, TY);
        expect(png?.subarray(1, 4).toString()).toBe('PNG');
    });

    it('is null off the fields', async () => {
        expect(await indexTile(await claims(), Z, 0, 0)).toBeNull();
    });

    it('reads under the TOKEN\'s farm, never another', async () => {
        const c = await claims();
        store.clear();
        await indexTile(c, Z, TX, TY);
        expect(rows).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }));
    });
});
