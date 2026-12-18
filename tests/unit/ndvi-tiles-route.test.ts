/**
 * Unit test — the five map-layer routes, GET /api/t/[tenantSlug]/agro/
 * locations/[locationId]/<index>-tiles, on our own Sentinel-2 pipeline (#3595).
 *
 * The routes are thin: each passes its index, the location from the PATH and
 * `?date=` to `indexLayer`, with the public origin to build the tile URL on.
 * The layer itself is `index-tiles-usecase.test.ts`'s.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getTenantCtxMock = jest.fn<any, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (p: unknown, r: unknown) => getTenantCtxMock(p, r),
}));

const indexLayerMock = jest.fn();
jest.mock('@/app-layer/usecases/index-tiles', () => ({
    indexLayer: (...a: unknown[]) => indexLayerMock(...a),
}));

import { NextRequest } from 'next/server';
import { GET as ndvi } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/ndvi-tiles/route';
import { GET as ndmi } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/ndmi-tiles/route';
import { GET as ndre } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/ndre-tiles/route';
import { GET as gndvi } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/gndvi-tiles/route';
import { GET as evi } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/evi-tiles/route';

const ROUTES = { ndvi, ndmi, ndre, gndvi, evi };
const CTX = { tenantId: 'tenant-1', userId: 'u1', role: 'EDITOR' };

function call(index: keyof typeof ROUTES, qs: string, headers: Record<string, string> = {}) {
    const req = new NextRequest(`http://localhost/api/t/acme/agro/locations/loc-1/${index}-tiles?${qs}`, { headers });
    return ROUTES[index](req, { params: Promise.resolve({ tenantSlug: 'acme', locationId: 'loc-1' }) });
}

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockResolvedValue(CTX);
    indexLayerMock.mockResolvedValue({ configured: true, tileUrl: 'https://app.agrent.bg/api/public/index-tiles/T/{z}/{x}/{y}', date: '2026-06-10' });
});

it.each(Object.keys(ROUTES) as Array<keyof typeof ROUTES>)('%s passes its index, the path location and the date', async (index) => {
    const res = await call(index, 'date=2026-06-15', { 'x-forwarded-host': 'app.agrent.bg', 'x-forwarded-proto': 'https' });
    expect(await res.json()).toEqual({ configured: true, tileUrl: 'https://app.agrent.bg/api/public/index-tiles/T/{z}/{x}/{y}', date: '2026-06-10' });
    expect(indexLayerMock).toHaveBeenCalledWith(CTX, 'loc-1', index, { date: '2026-06-15', origin: 'https://app.agrent.bg' });
});

it('leaves the date to the layer when none is asked for', async () => {
    await call('ndvi', '');
    expect(indexLayerMock.mock.calls[0][3].date).toBeUndefined();
});

it('refuses a malformed date', async () => {
    const res = await call('ndvi', 'date=yesterday');
    expect(res.status).toBe(400);
    expect(indexLayerMock).not.toHaveBeenCalled();
});
