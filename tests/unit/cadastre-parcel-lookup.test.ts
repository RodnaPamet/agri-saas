/**
 * Cadastre lookup BY IDENTIFIER (#3307) — the helpers and the route.
 *
 *   1. `parseLookupIds`: normalisation, validity, de-duplication, the raw echo
 *      of invalid inputs.
 *   2. The where clause and the injection path: no caller text other than
 *      ASCII digits and dots ever reaches `where`, proved against hostile
 *      inputs both at the helper and through a real request.
 *   3. `readLookupPayload`: which upstream answers are usable, and why every
 *      other one is "unavailable" rather than "not found".
 *   4. The per-id cache entry.
 *   5. The route: the two 400s, `configured`, `unavailable` (network, HTTP,
 *      ArcGIS error body, a `where` the server ignored, truncation, a returned
 *      parcel with an unusable outline, a timeout before the headers AND one
 *      during the body, and cached answers dropped beside a failure),
 *      `notFound`, the cache, a refused where clause as a 500 rather than an
 *      outage, and HEAD as a 405.
 *
 * The tenant ctx, the env-reading source resolver, Redis and `fetch` are
 * mocked — no network, database or env. No upstream URL is committed; the base
 * is a placeholder host.
 */
const getTenantCtxMock = jest.fn<Promise<unknown>, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (p: unknown, r: unknown) => getTenantCtxMock(p, r),
}));

const resolveCadastreParcelsUrlMock = jest.fn<string | null, []>();
jest.mock('@/lib/geo/cadastre-source', () => ({
    resolveCadastreParcelsUrl: () => resolveCadastreParcelsUrlMock(),
}));

const redisMget = jest.fn<Promise<Array<string | null>>, string[]>();
const redisSet = jest.fn<Promise<unknown>, unknown[]>();
let redisInstance: { mget: typeof redisMget; set: typeof redisSet } | null = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import { NextRequest } from 'next/server';
import { GET, HEAD } from '@/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route';
import * as lookupModule from '@/lib/geo/cadastre-parcel-lookup';
import {
    CADASTRE_LOOKUP_MAX_IDS,
    CADASTRE_LOOKUP_RESULT_RECORD_COUNT,
    buildCadastreLookupQueryUrl,
    buildUpiWhereClause,
    cadastreLookupCacheKey,
    parseLookupIds,
    readCachedLookupEntry,
    readLookupPayload,
    serialiseLookupEntry,
    type CadastreIdentifier,
} from '@/lib/geo/cadastre-parcel-lookup';
import { CadastreLookupResponseSchema } from '@/lib/dto/cadastre-lookup.dto';
import { UnauthorizedError } from '@/lib/errors/types';
import { sentenceForCode } from '@/lib/errors/localize';
import { logger } from '@/lib/observability/logger';

const A = '68134.8360.729';
const B = '43298.502.517';
const C = '00151.12.3';

const POLYGON = {
    type: 'Polygon',
    coordinates: [[[23.3, 42.6], [23.3, 42.61], [23.31, 42.61], [23.3, 42.6]]],
};
const MULTI = { type: 'MultiPolygon', coordinates: [POLYGON.coordinates] };

/**
 * Outlines the published polygon schema refuses. The last is the one to fear:
 * projected metres (BGS2005-like) are what a server that ignored `outSR=4326`
 * sends — for every parcel in the answer, not just one.
 */
const PROJECTED = {
    type: 'Polygon',
    coordinates: [[[321000, 4720000], [321000, 4720100], [321100, 4720100], [321000, 4720000]]],
};
const UNUSABLE_OUTLINES: unknown[] = [
    null,
    { type: 'Point', coordinates: [23.3, 42.6] },
    { type: 'Polygon', coordinates: [[[23.3, 42.6], [23.31, 42.61], [23.3, 42.6]]] }, // a ring under four positions
    PROJECTED,
];

/** Mint a branded id the way only a test may — through the parser. */
function ids(...values: string[]): CadastreIdentifier[] {
    const { valid, invalid } = parseLookupIds(values);
    expect(invalid).toEqual([]);
    return valid;
}

function upstreamFeature(upi: unknown, geometry: unknown = POLYGON, extra: Record<string, unknown> = {}) {
    return {
        type: 'Feature',
        id: 7,
        geometry,
        properties: {
            upi,
            ekatte: typeof upi === 'string' ? upi.slice(0, 5) : null,
            nusetype: '3',
            OBJECTID: 9,
            owner: 'must-not-survive',
            ...extra,
        },
    };
}

function featureCollection(...features: unknown[]) {
    return { type: 'FeatureCollection', features };
}

// ── 1. Parsing ─────────────────────────────────────────────────────

describe('parseLookupIds', () => {
    it('trims, removes inner spaces, and keeps the first appearance of each id', () => {
        const parsed = parseLookupIds([` ${A} , 43298 . 502 . 517`, A, `${B},${C}`]);
        expect(parsed.valid).toEqual([A, B, C]);
        expect(parsed.invalid).toEqual([]);
    });

    it('combines comma-separated and repeated values into one list', () => {
        expect(parseLookupIds([`${A},${B}`]).valid).toEqual(parseLookupIds([A, B]).valid);
    });

    it('keeps leading zeros — the ЕКАТТЕ is exactly five digits, as a string', () => {
        expect(parseLookupIds(['00151.12.3']).valid).toEqual(['00151.12.3']);
        // `151.12.3` is what a Number-coerced ЕКАТТЕ looks like, and is NOT valid.
        expect(parseLookupIds(['151.12.3']).invalid).toEqual(['151.12.3']);
        // Distinct strings stay distinct: `08360` is not `8360`.
        expect(parseLookupIds(['68134.08360.729', A]).valid).toEqual(['68134.08360.729', A]);
    });

    it('folds a full-width dot (a common paste) to the ASCII dot', () => {
        expect(parseLookupIds(['68134．8360．729']).valid).toEqual([A]);
    });

    it('accepts exactly three dot-separated digit groups and nothing else', () => {
        const rejected = [
            '68134.8360', // two groups
            '68134.8360.729.1', // four groups — a building, not a parcel
            '68134..729', // empty group
            '68134.8360.', // trailing dot
            '.68134.8360.729',
            '6813.8360.729', // four-digit ЕКАТТЕ
            '681345.8360.729', // six-digit ЕКАТТЕ
            '68134.8360.72a',
            '68134.8360.-1',
            '68134.8360.7e3',
            '68134-8360-729',
        ];
        const parsed = parseLookupIds(rejected);
        expect(parsed.valid).toEqual([]);
        expect(parsed.invalid).toEqual(rejected);
    });

    it('returns invalid entries exactly as received, each once', () => {
        const parsed = parseLookupIds([' abc ', ' abc ', 'abc', `${A},not-an-id`]);
        expect(parsed.valid).toEqual([A]);
        // The raw entry, untrimmed: the client matches it against what it sent.
        expect(parsed.invalid).toEqual([' abc ', 'abc', 'not-an-id']);
    });

    it('drops blank entries instead of reporting them', () => {
        expect(parseLookupIds(['', ' ', ',,', ' , '])).toEqual({ valid: [], invalid: [] });
        expect(parseLookupIds([])).toEqual({ valid: [], invalid: [] });
    });
});

// ── 2. The where clause, and the injection path ────────────────────

/**
 * Hostile inputs, each of which must land in `invalid` and nowhere else.
 * Quote characters (ASCII and typographic), comment markers, statement
 * separators, keywords, a NUL, a newline, full-width digits, and a
 * double-encoded quote that a single URL decode turns into `%27`.
 */
const HOSTILE = [
    `${A}') OR ('1'='1`,
    `${A}' OR '1'='1`,
    `'${A}'`,
    `${A}'--`,
    `${A}';DROP TABLE parcels;--`,
    `${A}/*`,
    `${A})`,
    `${A}’`,
    `${A}\u0000`,
    `${A}\n' OR 1=1`,
    `${A} OR 1=1`,
    `${A}%27`,
    '６８１３４.8360.729',
    '1=1',
    'upi IS NOT NULL',
    "upi LIKE '%'",
];

describe('the where clause — no injection path', () => {
    it('builds `upi IN (…)` from validated ids', () => {
        expect(buildUpiWhereClause(ids(A))).toBe(`upi IN ('${A}')`);
        expect(buildUpiWhereClause(ids(A, B, C))).toBe(`upi IN ('${A}','${B}','${C}')`);
    });

    it('every hostile input is invalid, so none of it can reach a where clause', () => {
        for (const hostile of HOSTILE) {
            const parsed = parseLookupIds([hostile]);
            expect([hostile, parsed.valid]).toEqual([hostile, []]);
            expect(parsed.invalid).toHaveLength(1);
        }
        // Mixed into one request beside a real id, they leave it untouched.
        const parsed = parseLookupIds([A, ...HOSTILE]);
        expect(buildUpiWhereClause(parsed.valid)).toBe(`upi IN ('${A}')`);
    });

    it('whatever the parser lets through is ASCII digits and dots only', () => {
        const parsed = parseLookupIds([A, B, C, ...HOSTILE, '00000.0.0', '99999.99999.99999']);
        for (const id of parsed.valid) expect(id).toMatch(/^[0-9.]+$/);
    });

    it('re-validates at the boundary: a FORGED id is refused, not quoted', () => {
        // A cast can forge the brand; the builder must not take the type's word.
        for (const hostile of HOSTILE) {
            const forged = [hostile as CadastreIdentifier];
            expect(() => buildUpiWhereClause(forged)).toThrow(/not a cadastral identifier/);
        }
        expect(() => buildUpiWhereClause([A as CadastreIdentifier, `${B}'` as CadastreIdentifier])).toThrow();
    });

    it('refuses an empty list and one over the limit', () => {
        expect(() => buildUpiWhereClause([])).toThrow();
        const tooMany = Array.from({ length: CADASTRE_LOOKUP_MAX_IDS + 1 }, (_, i) => `10000.1.${i}`);
        expect(() => buildUpiWhereClause(ids(...tooMany))).toThrow();
        const atLimit = Array.from({ length: CADASTRE_LOOKUP_MAX_IDS }, (_, i) => `10000.1.${i}`);
        expect(buildUpiWhereClause(ids(...atLimit))).toMatch(/^upi IN \(/);
    });

    it('builds the ArcGIS /query URL with the documented parameters', () => {
        const url = new URL(buildCadastreLookupQueryUrl('https://cadastre.example/MapServer/2/', ids(A, B)));
        expect(url.origin + url.pathname).toBe('https://cadastre.example/MapServer/2/query');
        expect(url.searchParams.get('where')).toBe(`upi IN ('${A}','${B}')`);
        expect(url.searchParams.get('outFields')).toBe('upi,ekatte,nusetype');
        expect(url.searchParams.get('outSR')).toBe('4326');
        expect(url.searchParams.get('returnGeometry')).toBe('true');
        expect(url.searchParams.get('f')).toBe('geojson');
        expect(url.searchParams.get('resultRecordCount')).toBe(String(CADASTRE_LOOKUP_RESULT_RECORD_COUNT));
        // No spatial filter — this is a lookup by attribute only.
        expect(url.searchParams.has('geometry')).toBe(false);
    });
});

// ── 3. Reading the upstream answer ─────────────────────────────────

describe('readLookupPayload', () => {
    it('groups requested features by id and keeps only the three properties', () => {
        const reading = readLookupPayload(
            featureCollection(upstreamFeature(A), upstreamFeature(B, MULTI)),
            ids(A, B, C),
        );
        if (!reading.ok) throw new Error(reading.reason);
        expect(reading.byId.get(A as CadastreIdentifier)).toEqual([
            { type: 'Feature', geometry: POLYGON, properties: { upi: A, ekatte: '68134', nusetype: '3' } },
        ]);
        expect(reading.byId.get(B as CadastreIdentifier)?.[0].geometry).toEqual(MULTI);
        // Not returned → no entry, which the route turns into `notFound`.
        expect(reading.byId.has(C as CadastreIdentifier)).toBe(false);
    });

    it('keeps every feature of an id the layer returns more than once', () => {
        const reading = readLookupPayload(featureCollection(upstreamFeature(A), upstreamFeature(A, MULTI)), ids(A));
        if (!reading.ok) throw new Error(reading.reason);
        expect(reading.byId.get(A as CadastreIdentifier)).toHaveLength(2);
    });

    it('pads a numeric ЕКАТТЕ back to five digits and stringifies a numeric land use', () => {
        const reading = readLookupPayload(
            featureCollection(upstreamFeature(C, POLYGON, { ekatte: 151, nusetype: 2 })),
            ids(C),
        );
        if (!reading.ok) throw new Error(reading.reason);
        expect(reading.byId.get(C as CadastreIdentifier)?.[0].properties).toEqual({
            upi: C,
            ekatte: '00151',
            nusetype: '2',
        });
    });

    it('matches an upstream upi after the same normalisation as the request', () => {
        const reading = readLookupPayload(featureCollection(upstreamFeature(` ${A} `)), ids(A));
        expect(reading.ok && reading.byId.get(A as CadastreIdentifier)?.[0].properties.upi).toBe(A);
    });

    it('strips everything but type and coordinates from the geometry', () => {
        const reading = readLookupPayload(
            featureCollection(upstreamFeature(A, { ...POLYGON, bbox: [0, 0, 1, 1], crs: 'x' })),
            ids(A),
        );
        expect(reading.ok && reading.byId.get(A as CadastreIdentifier)?.[0].geometry).toEqual(POLYGON);
    });

    it('a requested parcel with an unusable outline is a refusal — the layer did return it', () => {
        // Reported as not found, the id would be a false statement about the
        // cadastre, cached for an hour.
        for (const geometry of UNUSABLE_OUTLINES) {
            expect([geometry, readLookupPayload(featureCollection(upstreamFeature(A, geometry)), ids(A, B))]).toEqual([
                geometry,
                { ok: false, reason: 'unusable-geometry' },
            ]);
        }
        // One bad row spoils the answer even beside a good one for the same
        // id: half an outline is not an answer either.
        expect(readLookupPayload(featureCollection(upstreamFeature(A), upstreamFeature(A, null)), ids(A))).toEqual({
            ok: false,
            reason: 'unusable-geometry',
        });
    });

    it('an ArcGIS error body (HTTP 200 with `error`) is a refusal, not an empty answer', () => {
        expect(
            readLookupPayload({ error: { code: 400, message: 'Unable to complete operation.' } }, ids(A)),
        ).toEqual({ ok: false, reason: 'arcgis-error' });
    });

    it('anything that is not a FeatureCollection is a refusal', () => {
        for (const body of [null, 'text', [], { type: 'Feature' }, { type: 'FeatureCollection' }]) {
            expect(readLookupPayload(body, ids(A))).toEqual({ ok: false, reason: 'not-a-feature-collection' });
        }
    });

    it('a truncated answer is a refusal — its absences cannot be trusted', () => {
        expect(
            readLookupPayload({ ...featureCollection(upstreamFeature(A)), exceededTransferLimit: true }, ids(A, B)),
        ).toEqual({ ok: false, reason: 'truncated' });
        expect(
            readLookupPayload(
                { ...featureCollection(upstreamFeature(A)), properties: { exceededTransferLimit: true } },
                ids(A, B),
            ),
        ).toEqual({ ok: false, reason: 'truncated' });
    });

    it('a parcel nobody asked for means the server ignored the where clause', () => {
        // The case a viewport query cannot have. Without this refusal an
        // ignoring server would make every requested id look missing.
        expect(readLookupPayload(featureCollection(upstreamFeature(A), upstreamFeature(B)), ids(A))).toEqual({
            ok: false,
            reason: 'unrequested-parcel',
        });
        expect(readLookupPayload(featureCollection(upstreamFeature(null)), ids(A))).toEqual({
            ok: false,
            reason: 'unrequested-parcel',
        });
    });

    it('an empty collection is a definite answer: nothing found', () => {
        const reading = readLookupPayload(featureCollection(), ids(A));
        expect(reading.ok && reading.byId.size).toBe(0);
    });
});

// ── 4. The cache entry ─────────────────────────────────────────────

describe('per-id cache entry', () => {
    const [id] = ids(A);
    const feature = { type: 'Feature' as const, geometry: POLYGON as never, properties: { upi: A, ekatte: '68134', nusetype: '3' } };

    it('is keyed per id and versioned', () => {
        expect(cadastreLookupCacheKey(id)).toBe(`cadastre:parcel-lookup:v1:${A}`);
    });

    it('round-trips a found parcel and a not-found one', () => {
        expect(readCachedLookupEntry(serialiseLookupEntry([feature]), id)).toEqual([feature]);
        expect(readCachedLookupEntry(serialiseLookupEntry([]), id)).toEqual([]);
    });

    it('treats anything unexpected as a MISS, never as "not found"', () => {
        expect(readCachedLookupEntry(null, id)).toBeNull();
        expect(readCachedLookupEntry('', id)).toBeNull();
        expect(readCachedLookupEntry('{not json', id)).toBeNull();
        expect(readCachedLookupEntry('{}', id)).toBeNull();
        // Cached under the wrong id.
        expect(readCachedLookupEntry(serialiseLookupEntry([{ ...feature, properties: { ...feature.properties, upi: B } }]), id)).toBeNull();
        // A geometry the published schema refuses.
        expect(readCachedLookupEntry(JSON.stringify({ features: [{ ...feature, geometry: { type: 'Point', coordinates: [1, 2] } }] }), id)).toBeNull();
    });
});

// ── 5. The route ───────────────────────────────────────────────────

const MOCK_BASE = 'https://cadastre.example/MapServer/2';

function call(query: string) {
    const req = new NextRequest(`http://localhost/api/t/acme/cadastre/parcels/lookup${query}`);
    return GET(req, { params: Promise.resolve({ tenantSlug: 'acme' }) });
}

function qs(...values: string[]): string {
    return '?' + values.map((v) => `ids=${encodeURIComponent(v)}`).join('&');
}

function jsonOk(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const fetchMock = () => global.fetch as jest.Mock;

/** The decoded `where` of the n-th upstream request. */
function whereOf(n = 0): string | null {
    return new URL(fetchMock().mock.calls[n][0] as string).searchParams.get('where');
}

let warn: jest.SpyInstance;

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockReset();
    getTenantCtxMock.mockResolvedValue({ tenantId: 'tenant-1', userId: 'u1', role: 'EDITOR' });
    resolveCadastreParcelsUrlMock.mockReset();
    resolveCadastreParcelsUrlMock.mockReturnValue(MOCK_BASE);
    redisMget.mockReset();
    redisMget.mockImplementation(async (...keys: string[]) => keys.map(() => null));
    redisSet.mockReset();
    redisSet.mockResolvedValue('OK');
    redisInstance = { mget: redisMget, set: redisSet };
    // A FRESH Response per call: a body can be read once, so a shared one
    // would make every second request in a test read as an unreadable body.
    global.fetch = jest.fn().mockImplementation(async () => jsonOk(featureCollection(upstreamFeature(A))));
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    warn.mockRestore();
    jest.restoreAllMocks();
});

describe('GET /cadastre/parcels/lookup — refusals', () => {
    it.each([
        ['no ids parameter', ''],
        ['an empty value', '?ids='],
        ['only separators', '?ids=,,'],
        ['only whitespace', `?ids=${encodeURIComponent('  ')}`],
        ['a repeated empty value', '?ids=&ids=,'],
    ])('400 CADASTRE_IDS_REQUIRED for %s, before any upstream work', async (_label, query) => {
        const res = await call(query);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.code).toBe('CADASTRE_IDS_REQUIRED');
        expect(global.fetch).not.toHaveBeenCalled();
        expect(redisMget).not.toHaveBeenCalled();
    });

    it('400 CADASTRE_TOO_MANY_IDS with params.limit over 20 distinct valid ids', async () => {
        const many = Array.from({ length: 21 }, (_, i) => `10000.1.${i}`);
        const res = await call(qs(many.join(',')));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.code).toBe('CADASTRE_TOO_MANY_IDS');
        expect(body.error.params).toEqual({ limit: 20 });
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('counts DISTINCT VALID ids: duplicates and invalid entries do not count', async () => {
        const twenty = Array.from({ length: 20 }, (_, i) => `10000.1.${i}`);
        fetchMock().mockResolvedValue(jsonOk(featureCollection()));
        const res = await call(qs(twenty.join(','), twenty.join(','), 'junk-1', 'junk-2', ...HOSTILE));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.notFound).toHaveLength(20);
        expect(body.invalid).toEqual(['junk-1', 'junk-2', ...HOSTILE]);
    });

    it('validation does not depend on configuration — a bad request is a 400 either way', async () => {
        resolveCadastreParcelsUrlMock.mockReturnValue(null);
        expect((await call('')).status).toBe(400);
    });

    it('authenticates before anything else', async () => {
        getTenantCtxMock.mockRejectedValue(new UnauthorizedError());
        const res = await call(qs(A));
        expect(res.status).toBe(401);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(redisMget).not.toHaveBeenCalled();
    });
});

describe('GET /cadastre/parcels/lookup — answers', () => {
    it('finds, reports the rest as notFound, and keeps request order', async () => {
        fetchMock().mockResolvedValue(jsonOk(featureCollection(upstreamFeature(C), upstreamFeature(A))));
        const res = await call(qs(`${A},${B}`, C, 'nope'));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, max-age=3600');

        const body = await res.json();
        // The published schema is the contract — parse the body against it.
        expect(CadastreLookupResponseSchema.safeParse(body).success).toBe(true);
        expect(body.configured).toBe(true);
        expect(body.unavailable).toBe(false);
        expect(body.features.map((f: { properties: { upi: string } }) => f.properties.upi)).toEqual([A, C]);
        expect(body.features[0]).toEqual({
            type: 'Feature',
            geometry: POLYGON,
            properties: { upi: A, ekatte: '68134', nusetype: '3' },
        });
        expect(body.notFound).toEqual([B]);
        expect(body.invalid).toEqual(['nope']);

        // ONE upstream query for all three ids.
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(whereOf()).toBe(`upi IN ('${A}','${B}','${C}')`);
        // No credentials travel upstream.
        const init = fetchMock().mock.calls[0][1] as RequestInit;
        expect(init.credentials).toBeUndefined();
        expect(JSON.stringify(init.headers)).not.toMatch(/cookie|authorization/i);
    });

    it('the injection attempts never reach the upstream query string', async () => {
        const res = await call(qs(A, ...HOSTILE));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.invalid).toEqual(HOSTILE);
        expect(whereOf()).toBe(`upi IN ('${A}')`);
        const raw = fetchMock().mock.calls[0][0] as string;
        for (const fragment of ['OR', 'DROP', '--', '/*', 'LIKE', 'IS NOT NULL', '%2527']) {
            expect(raw).not.toContain(fragment);
        }
    });

    it('caches each id — a found parcel for a day, a missing one for an hour', async () => {
        await call(qs(`${A},${B}`));
        expect(redisMget).toHaveBeenCalledWith(cadastreLookupCacheKey(ids(A)[0]), cadastreLookupCacheKey(ids(B)[0]));
        expect(redisSet).toHaveBeenCalledTimes(2);
        expect(redisSet).toHaveBeenCalledWith(cadastreLookupCacheKey(ids(A)[0]), expect.any(String), 'EX', 86_400);
        expect(redisSet).toHaveBeenCalledWith(cadastreLookupCacheKey(ids(B)[0]), JSON.stringify({ features: [] }), 'EX', 3_600);
    });

    it('serves cached ids without asking the upstream, and asks only for the rest', async () => {
        const cachedA = serialiseLookupEntry([
            { type: 'Feature', geometry: POLYGON as never, properties: { upi: A, ekatte: '68134', nusetype: '3' } },
        ]);
        redisMget.mockResolvedValue([cachedA, null]);
        fetchMock().mockResolvedValue(jsonOk(featureCollection()));

        const body = await (await call(qs(`${A},${B}`))).json();
        expect(whereOf()).toBe(`upi IN ('${B}')`);
        expect(body.features.map((f: { properties: { upi: string } }) => f.properties.upi)).toEqual([A]);
        expect(body.notFound).toEqual([B]);
        expect(redisSet).toHaveBeenCalledTimes(1);
    });

    it('a fully cached lookup does not touch the upstream — a cached "not found" included', async () => {
        redisMget.mockResolvedValue([serialiseLookupEntry([])]);
        const body = await (await call(qs(A))).json();
        expect(global.fetch).not.toHaveBeenCalled();
        expect(body).toEqual({ configured: true, unavailable: false, features: [], notFound: [A], invalid: [] });
    });

    it('a corrupt cache entry is a miss, not a "not found"', async () => {
        redisMget.mockResolvedValue(['{garbage']);
        const body = await (await call(qs(A))).json();
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(body.features).toHaveLength(1);
    });

    it('works with Redis down, and with no Redis at all', async () => {
        redisMget.mockRejectedValue(new Error('ECONNRESET'));
        redisSet.mockRejectedValue(new Error('ECONNRESET'));
        expect((await (await call(qs(A))).json()).features).toHaveLength(1);

        redisInstance = null;
        expect((await (await call(qs(A))).json()).features).toHaveLength(1);
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });

});

describe('GET /cadastre/parcels/lookup — configured: false', () => {
    it('answers configured:false with no lookup, still reporting invalid input', async () => {
        resolveCadastreParcelsUrlMock.mockReturnValue(null);
        const res = await call(qs(`${A},bad`));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({
            configured: false,
            unavailable: false,
            features: [],
            notFound: [],
            invalid: ['bad'],
        });
        expect(global.fetch).not.toHaveBeenCalled();
        expect(redisMget).not.toHaveBeenCalled();
    });

    it('all-invalid input is a 200, not an error, and looks nothing up', async () => {
        const res = await call(qs('abc', 'x.y.z'));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            configured: true,
            unavailable: false,
            features: [],
            notFound: [],
            invalid: ['abc', 'x.y.z'],
        });
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe('GET /cadastre/parcels/lookup — unavailable, never "not found"', () => {
    const UNAVAILABLE = { configured: true, unavailable: true, features: [], notFound: [], invalid: ['bad'] };

    async function expectUnavailable(reason: string) {
        const res = await call(qs(`${A},${B}`, 'bad'));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual(UNAVAILABLE);
        // Nothing is cached from a failed lookup.
        expect(redisSet).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            'cadastre.lookup_unavailable',
            expect.objectContaining({ component: 'cadastre', reason, ids: 2 }),
        );
    }

    it('when the network fails', async () => {
        fetchMock().mockRejectedValue(new TypeError('fetch failed'));
        await expectUnavailable('fetch-failed');
    });

    it.each([403, 404, 500, 502, 503])('when the upstream answers HTTP %i', async (status) => {
        fetchMock().mockResolvedValue(new Response('<html>nope</html>', { status }));
        await expectUnavailable('http-status');
        expect(warn).toHaveBeenCalledWith(
            'cadastre.lookup_unavailable',
            expect.objectContaining({ upstreamStatus: status }),
        );
    });

    it('when the body is not JSON', async () => {
        fetchMock().mockResolvedValue(new Response('<html>maintenance</html>', { status: 200 }));
        await expectUnavailable('unreadable-body');
    });

    it('when ArcGIS answers 200 with an error body (a rejected where clause looks like this)', async () => {
        fetchMock().mockResolvedValue(jsonOk({ error: { code: 400, message: 'Invalid query', details: [] } }));
        await expectUnavailable('arcgis-error');
    });

    it('when the server ignored the where clause and returned other parcels', async () => {
        fetchMock().mockResolvedValue(jsonOk(featureCollection(upstreamFeature('10000.1.1'), upstreamFeature(A))));
        await expectUnavailable('unrequested-parcel');
    });

    it('when the answer was truncated', async () => {
        fetchMock().mockResolvedValue(jsonOk({ ...featureCollection(upstreamFeature(A)), exceededTransferLimit: true }));
        await expectUnavailable('truncated');
    });

    it('when the layer returned a requested parcel with no usable outline — never notFound, never cached', async () => {
        // The layer HAS the parcel: `notFound` would be false, and the old
        // reading cached it as a negative for an hour.
        fetchMock().mockResolvedValue(jsonOk(featureCollection(upstreamFeature(A, null), upstreamFeature(B))));
        await expectUnavailable('unusable-geometry');
    });

    it('when the coordinates are not WGS84 — a server that ignored outSR', async () => {
        fetchMock().mockResolvedValue(jsonOk(featureCollection(upstreamFeature(A, PROJECTED), upstreamFeature(B, PROJECTED))));
        await expectUnavailable('unusable-geometry');
    });

    it('drops the CACHED answers too when an uncached id fails — never a partial answer', async () => {
        // A is cached as found and C as not found; only B goes upstream, and
        // that fails. The contract pairs `unavailable` with EMPTY features and
        // notFound, so neither cached answer may be sent beside it.
        const cachedA = serialiseLookupEntry([
            { type: 'Feature', geometry: POLYGON as never, properties: { upi: A, ekatte: '68134', nusetype: '3' } },
        ]);
        redisMget.mockResolvedValue([cachedA, null, serialiseLookupEntry([])]);
        fetchMock().mockRejectedValue(new TypeError('fetch failed'));

        const res = await call(qs(`${A},${B},${C}`));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({
            configured: true,
            unavailable: true,
            features: [],
            notFound: [],
            invalid: [],
        });
        // Control: the cache really was read — only the miss was asked for.
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(whereOf()).toBe(`upi IN ('${B}')`);
        expect(redisSet).not.toHaveBeenCalled();
    });

    /**
     * The 8 s timer, captured rather than waited for. `fire()` does what the
     * clock would do — including NOTHING once the route has cleared it, which
     * is what makes the body-stall case below able to fail: a route that
     * cleared its timer when the headers arrived leaves `fire()` returning
     * false. Only the 8 000 ms timer is captured, which pins the bound.
     */
    function captureTimeout(): { fire: () => boolean } {
        const TOKEN = 424_242 as unknown as NodeJS.Timeout;
        let callback: (() => void) | null = null;
        let cleared = false;
        const realSetTimeout = global.setTimeout;
        const realClearTimeout = global.clearTimeout;
        jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
            if (ms === 8_000) {
                callback = fn;
                return TOKEN;
            }
            return realSetTimeout(fn, ms);
        }) as typeof setTimeout);
        jest.spyOn(global, 'clearTimeout').mockImplementation(((handle?: NodeJS.Timeout) => {
            if (handle === TOKEN) cleared = true;
            else realClearTimeout(handle);
        }) as typeof clearTimeout);
        return {
            fire: () => {
                if (!callback || cleared) return false;
                callback();
                return true;
            },
        };
    }

    function abortable(signal: AbortSignal | null | undefined): Promise<never> {
        return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
    }

    it('when the upstream times out before answering', async () => {
        const timer = captureTimeout();
        let started!: () => void;
        const fetchStarted = new Promise<void>((r) => (started = r));
        fetchMock().mockImplementation((_url: string, init: RequestInit) => {
            started();
            return abortable(init.signal);
        });

        const pending = call(qs(`${A},${B}`, 'bad'));
        await fetchStarted;
        expect(timer.fire()).toBe(true);
        const res = await pending;
        expect(await res.json()).toEqual(UNAVAILABLE);
        expect(warn).toHaveBeenCalledWith('cadastre.lookup_unavailable', expect.objectContaining({ reason: 'timeout' }));
    });

    it('when the upstream answers the headers and then stalls on the body', async () => {
        // The bbox route clears its timer once the headers arrive; this one
        // keeps it armed until the body is read.
        const timer = captureTimeout();
        let started!: () => void;
        const bodyStarted = new Promise<void>((r) => (started = r));
        fetchMock().mockImplementation(async (_url: string, init: RequestInit) => ({
            ok: true,
            status: 200,
            json: () => {
                started();
                return abortable(init.signal);
            },
        }));

        const pending = call(qs(`${A},${B}`, 'bad'));
        await bodyStarted;
        expect(timer.fire()).toBe(true);
        expect(await (await pending).json()).toEqual(UNAVAILABLE);
        expect(warn).toHaveBeenCalledWith('cadastre.lookup_unavailable', expect.objectContaining({ reason: 'timeout' }));
    });
});

describe('GET /cadastre/parcels/lookup — a refused where clause is a 500, not an outage', () => {
    it('a forged id reaching the builder surfaces as a 500 and is never logged as unavailable', async () => {
        // Unreachable through the real parser, so the parser is made to hand
        // the REAL builder a forged id. Caught inside the fetch's try, this
        // was a 200 `unavailable` logged as `fetch-failed` — an upstream
        // outage in the logs where there was a programming error.
        jest.spyOn(lookupModule, 'parseLookupIds').mockReturnValue({
            valid: [`${A}' OR '1'='1` as CadastreIdentifier],
            invalid: [],
        });
        const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

        const res = await call(qs(A));
        expect(res.status).toBe(500);
        expect((await res.json()).error).toEqual(expect.objectContaining({ requestId: expect.any(String) }));
        expect(global.fetch).not.toHaveBeenCalled();
        expect(redisSet).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith('cadastre.lookup_unavailable', expect.anything());
        // Control: the request did reach the cache read, so the 500 came from
        // the builder, not from anything before it.
        expect(redisMget).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalled();
    });
});

describe('HEAD /cadastre/parcels/lookup', () => {
    it('is a 405 that does no work — no context, no cache, no upstream', async () => {
        // Next would otherwise run GET for a HEAD, and the Edge read tier
        // counts GET only (#3315): an unthrottled way to drive the upstream.
        const req = new NextRequest(`http://localhost/api/t/acme/cadastre/parcels/lookup${qs(A, B)}`, {
            method: 'HEAD',
        });
        const res = await HEAD(req, { params: Promise.resolve({ tenantSlug: 'acme' }) });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('GET, OPTIONS');
        expect(getTenantCtxMock).not.toHaveBeenCalled();
        expect(redisMget).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe('the two codes read in Bulgarian, with the limit interpolated', () => {
    it('CADASTRE_TOO_MANY_IDS names the limit in both locales', async () => {
        expect(await sentenceForCode('CADASTRE_TOO_MANY_IDS', { limit: 20 }, 'bg')).toBe(
            'Може да търсите до 20 кадастрални идентификатора наведнъж.',
        );
        expect(await sentenceForCode('CADASTRE_TOO_MANY_IDS', { limit: 20 }, 'en')).toBe(
            'Look up at most 20 cadastral identifiers at a time.',
        );
    });

    it('CADASTRE_IDS_REQUIRED has its own sentence', async () => {
        expect(await sentenceForCode('CADASTRE_IDS_REQUIRED', undefined, 'bg')).toBe(
            'Въведете поне един кадастрален идентификатор.',
        );
    });
});
