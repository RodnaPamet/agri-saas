/**
 * Unit tests — the cadastre boundary OVERLAY route (#3325).
 *
 *   1. The extent rules (`cadastre-parcels.ts`): bbox parse/validate, the
 *      Bulgaria envelope, the per-axis span cap.
 *   2. The route: that **every** answer says what it means, which is the whole
 *      defect being fixed. It used to proxy the АГКК ArcGIS layer and turn any
 *      failure into an empty `200` FeatureCollection; that layer answers 403 to
 *      every query from production, so the overlay was silently empty for an
 *      unknown period with `…/parcels/config` still reporting `configured:
 *      true`.
 *
 * So the assertions here are mostly about the `cadastre` member rather than
 * about `features`. **A test that only asserted `features` would have passed
 * throughout the outage** — which is exactly why the previous version of this
 * file was green while the overlay drew nothing in production.
 *
 * The usecase and the tenant ctx are mocked: this file is about the route's
 * mapping from an outcome to a response, including its headers. The usecase's
 * own behaviour is `tests/unit/cadastre-overlay-usecase.test.ts`; the real
 * index read is `tests/integration/cadastre-overlay-index.test.ts`.
 */
import {
    CADASTRE_PARCELS_ENVELOPE,
    MAX_PARCELS_BBOX_SPAN_DEG,
    isBboxInBulgaria,
    isBboxWithinSpanCap,
    parseBbox,
    type Bbox,
} from '@/lib/geo/cadastre-parcels';

describe('cadastre overlay extent rules (pure)', () => {
    it('parses a well-formed bbox and rejects malformed / degenerate ones', () => {
        expect(parseBbox('23.0,42.0,23.1,42.1')).toEqual([23.0, 42.0, 23.1, 42.1]);
        expect(parseBbox(' 23 , 42 , 23.1 , 42.1 ')).toEqual([23, 42, 23.1, 42.1]);
        expect(parseBbox(null)).toBeNull();
        expect(parseBbox('')).toBeNull();
        expect(parseBbox('1,2,3')).toBeNull(); // too few
        expect(parseBbox('1,2,3,4,5')).toBeNull(); // too many
        expect(parseBbox('a,2,3,4')).toBeNull(); // non-numeric
        expect(parseBbox('23.1,42,23.0,42.1')).toBeNull(); // west >= east
        expect(parseBbox('23,42.1,23.1,42.0')).toBeNull(); // south >= north
    });

    it('accepts a bbox over Bulgaria and rejects one far outside it', () => {
        expect(isBboxInBulgaria([23.3, 42.6, 23.4, 42.7])).toBe(true); // Sofia
        expect(isBboxInBulgaria([-30, 40, -29.9, 40.1])).toBe(false); // Atlantic
        expect(isBboxInBulgaria([70, 42, 70.1, 42.1])).toBe(false); // central Asia
    });

    it('keeps the parcels envelope inside sane country bounds', () => {
        expect(CADASTRE_PARCELS_ENVELOPE.west).toBeLessThan(CADASTRE_PARCELS_ENVELOPE.east);
        expect(CADASTRE_PARCELS_ENVELOPE.south).toBeLessThan(CADASTRE_PARCELS_ENVELOPE.north);
    });

    it('enforces the per-axis bbox-span cap', () => {
        const small: Bbox = [23.0, 42.0, 23.01, 42.01];
        expect(isBboxWithinSpanCap(small)).toBe(true);
        const wideLon: Bbox = [23.0, 42.0, 23.0 + MAX_PARCELS_BBOX_SPAN_DEG + 0.01, 42.01];
        expect(isBboxWithinSpanCap(wideLon)).toBe(false);
        const wideLat: Bbox = [23.0, 42.0, 23.01, 42.0 + MAX_PARCELS_BBOX_SPAN_DEG + 0.01];
        expect(isBboxWithinSpanCap(wideLat)).toBe(false);
    });
});

// ── The route ──────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getTenantCtxMock = jest.fn<any, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (p: unknown, r: unknown) => getTenantCtxMock(p, r),
}));

const viewportMock = jest.fn();
jest.mock('@/app-layer/usecases/cadastre-overlay', () => ({
    cadastreParcelsInViewport: (...args: unknown[]) => viewportMock(...args),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/t/[tenantSlug]/cadastre/parcels/route';
import type { CadastreOverlayStatus } from '@/lib/dto/cadastre-overlay.dto';

/** A small, in-Bulgaria, within-cap bbox. */
const OK_BBOX = '23.30,42.60,23.31,42.61';

const DRAWN: CadastreOverlayStatus = {
    configured: true,
    noCoverage: false,
    pending: false,
    unavailable: false,
    capped: false,
    settlementsOmitted: 0,
    retryAfterSeconds: null,
};

const FEATURE = {
    type: 'Feature' as const,
    geometry: { type: 'Polygon' as const, coordinates: [[[23.3, 42.6], [23.3, 42.61], [23.31, 42.61], [23.3, 42.6]]] },
    properties: { upi: '68134.8360.729', ekatte: '68134', nusetype: '2500' },
};

function call(bbox: string | null) {
    const qs = bbox === null ? '' : `?bbox=${encodeURIComponent(bbox)}`;
    const req = new NextRequest(`http://localhost/api/t/acme/cadastre/parcels${qs}`);
    return GET(req, { params: Promise.resolve({ tenantSlug: 'acme' }) });
}

async function body(res: Response) {
    return (await res.json()) as { type: string; features: unknown[]; cadastre: CadastreOverlayStatus };
}

describe('GET /cadastre/parcels — every answer says what it means', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        getTenantCtxMock.mockResolvedValue({ tenantId: 't1', userId: 'u1', role: 'OWNER' });
        viewportMock.mockResolvedValue({ ...DRAWN, features: [] });
    });

    it('auth runs before anything else, and a refusal is not an empty map', async () => {
        getTenantCtxMock.mockRejectedValue(new Error('nope'));
        const res = await call(OK_BBOX);
        // `withApiErrorHandling` turns the throw into a status, so the
        // assertion is that it is an ERROR status and not a 200 carrying an
        // empty FeatureCollection — which is what the route did for every
        // failure before #3325.
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(viewportMock).not.toHaveBeenCalled();
    });

    it('draws the parcels the usecase found, as a FeatureCollection', async () => {
        viewportMock.mockResolvedValue({ ...DRAWN, features: [FEATURE] });
        const res = await call(OK_BBOX);
        expect(res.status).toBe(200);
        const json = await body(res);
        // Still GeoJSON: a client that knows nothing about the `cadastre`
        // member is unaffected by the change.
        expect(json.type).toBe('FeatureCollection');
        expect(json.features).toHaveLength(1);
        expect(json.cadastre).toEqual(DRAWN);
        expect(res.headers.get('Retry-After')).toBeNull();
    });

    it('400s a malformed bbox, with a CODE rather than prose', async () => {
        const res = await call('not-a-bbox');
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe('INVALID_BBOX');
        expect(viewportMock).not.toHaveBeenCalled();
    });

    it('answers an absent bbox the same way as a malformed one', async () => {
        expect((await call(null)).status).toBe(400);
    });

    it.each([
        ['outside Bulgaria', '-30.0,40.0,-29.99,40.01'],
        ['wider than one viewport', '23.0,42.0,23.5,42.5'],
    ])('reports %s as noCoverage, NOT as an empty extent', async (_label, bbox) => {
        const res = await call(bbox);
        expect(res.status).toBe(200);
        const json = await body(res);
        expect(json.features).toEqual([]);
        // The distinction the whole route exists to make: nothing drawn, and a
        // reason — never a bare empty collection.
        expect(json.cadastre.noCoverage).toBe(true);
        expect(json.cadastre.unavailable).toBe(false);
        expect(viewportMock).not.toHaveBeenCalled();
    });

    it('passes Retry-After through when a settlement is being indexed', async () => {
        viewportMock.mockResolvedValue({
            ...DRAWN,
            pending: true,
            retryAfterSeconds: 5,
            features: [FEATURE],
        });
        const res = await call(OK_BBOX);
        // The header AND the body carry the same number, so a client that
        // honours either behaves the same.
        expect(res.headers.get('Retry-After')).toBe('5');
        expect((await body(res)).cadastre.retryAfterSeconds).toBe(5);
    });

    it('never caches, so a pending answer cannot outlive its indexing', async () => {
        viewportMock.mockResolvedValue({ ...DRAWN, pending: true, retryAfterSeconds: 5, features: [] });
        expect((await call(OK_BBOX)).headers.get('Cache-Control')).toBe('no-store');
        viewportMock.mockResolvedValue({ ...DRAWN, features: [FEATURE] });
        expect((await call(OK_BBOX)).headers.get('Cache-Control')).toBe('no-store');
    });

    it('reports unavailable BESIDE the parcels it did find', async () => {
        // A viewport spanning two settlements, one readable and one refused.
        // The honest answer is both, which is why these are booleans beside
        // `features` rather than one state enum.
        viewportMock.mockResolvedValue({ ...DRAWN, unavailable: true, features: [FEATURE] });
        const json = await body(await call(OK_BBOX));
        expect(json.features).toHaveLength(1);
        expect(json.cadastre.unavailable).toBe(true);
        expect(json.cadastre.noCoverage).toBe(false);
    });

    it('passes an unconfigured deployment through as configured:false', async () => {
        viewportMock.mockResolvedValue({ ...DRAWN, configured: false, features: [] });
        const json = await body(await call(OK_BBOX));
        expect(json.cadastre.configured).toBe(false);
        // NOT reported as "no parcels here": the client hides the layer.
        expect(json.cadastre.noCoverage).toBe(false);
    });

    it('hands the usecase the parsed bbox and the tenant ctx', async () => {
        await call(OK_BBOX);
        expect(viewportMock).toHaveBeenCalledWith(
            expect.objectContaining({ tenantId: 't1' }),
            [23.3, 42.6, 23.31, 42.61],
        );
    });
});
