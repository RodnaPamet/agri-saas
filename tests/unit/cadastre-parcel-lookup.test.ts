/**
 * Cadastre lookup BY IDENTIFIER (#3307) — the request parser and the route.
 *
 *   1. `parseLookupIds`: normalisation, validity, de-duplication, the raw echo
 *      of invalid inputs.
 *   2. The injection path: no caller text other than ASCII digits and dots
 *      ever leaves the route — proved against hostile inputs at the parser and
 *      through a real request, by what the lookup receives.
 *   3. The route: the two 400s, `configured`, the new `pending` and
 *      `retryAfterSeconds` with their `Retry-After` header, `Cache-Control`
 *      for each kind of answer, and that it no longer exports its own HEAD
 *      (#3315 made the read tier charge one).
 *
 * The source (КАИС OpenData through the lookup index) is the usecase's — its
 * behaviour is pinned in `cadastre-lookup-usecase.test.ts` and the job's in
 * `cadastre-lookup-index-job.test.ts`. Here it is mocked, so these tests are
 * about the HTTP contract alone.
 */
const getTenantCtxMock = jest.fn<Promise<unknown>, [unknown, unknown]>();
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: (p: unknown, r: unknown) => getTenantCtxMock(p, r),
}));

const configuredMock = jest.fn<boolean, []>();
const lookupMock = jest.fn();
jest.mock('@/app-layer/usecases/cadastre-lookup', () => ({
    isCadastreLookupConfigured: () => configuredMock(),
    lookupCadastreParcels: (...args: unknown[]) => lookupMock(...args),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route';
import { CADASTRE_LOOKUP_MAX_IDS, parseLookupIds, type CadastreIdentifier } from '@/lib/geo/cadastre-parcel-lookup';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { CadastreLookupResponseSchema } from '@/lib/dto/cadastre-lookup.dto';
import { UnauthorizedError } from '@/lib/errors/types';
import { sentenceForCode } from '@/lib/errors/localize';

const A = '68134.8360.729';
const B = '43298.502.517';
const C = '00151.12.3';

const MULTI = {
    type: 'MultiPolygon' as const,
    coordinates: [[[[23.3, 42.6], [23.3, 42.61], [23.31, 42.61], [23.3, 42.6]]]],
};

function feature(upi: string, nusetype: string | null = '2500') {
    return { type: 'Feature' as const, geometry: MULTI, properties: { upi, ekatte: upi.slice(0, 5), nusetype } };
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

// ── 2. The injection path ──────────────────────────────────────────

/**
 * Hostile inputs, each of which must land in `invalid` and nowhere else.
 * Quote characters (ASCII and typographic), comment markers, statement
 * separators, keywords, a NUL, a newline, full-width digits, a double-encoded
 * quote that a single URL decode turns into `%27`, and the two shapes a LIKE
 * or a prefix match would need (`%`, a trailing dot).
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
    `${A}%`,
    '68134.8360.%',
    '68134.8360.729.',
    '６８１３４.8360.729',
    '1=1',
    'upi IS NOT NULL',
    "upi LIKE '%'",
];

describe('no injection path', () => {
    it('every hostile input is invalid', () => {
        for (const hostile of HOSTILE) {
            const parsed = parseLookupIds([hostile]);
            expect([hostile, parsed.valid]).toEqual([hostile, []]);
            expect(parsed.invalid).toHaveLength(1);
        }
    });

    it('whatever the parser lets through is ASCII digits and dots only', () => {
        const parsed = parseLookupIds([A, B, C, ...HOSTILE, '00000.0.0', '99999.99999.99999']);
        for (const id of parsed.valid) expect(id).toMatch(/^\d{5}\.\d+\.\d+$/);
    });
});

// ── 3. The route ───────────────────────────────────────────────────

function call(query: string) {
    const req = new NextRequest(`http://localhost/api/t/acme/cadastre/parcels/lookup${query}`);
    return GET(req, { params: Promise.resolve({ tenantSlug: 'acme' }) });
}

function qs(...values: string[]): string {
    return '?' + values.map((v) => `ids=${encodeURIComponent(v)}`).join('&');
}

const CTX = { tenantId: 'tenant-1', userId: 'u1', role: 'EDITOR' };

function outcome(partial: Partial<{
    unavailable: boolean;
    features: ReturnType<typeof feature>[];
    notFound: string[];
    pending: string[];
}> = {}) {
    return { configured: true, unavailable: false, features: [], notFound: [], pending: [], ...partial };
}

/** The ids the route handed the lookup, from its one call. */
function idsLookedUp(): CadastreIdentifier[] {
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(lookupMock.mock.calls[0][0]).toBe(CTX);
    return lookupMock.mock.calls[0][1];
}

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockReset().mockResolvedValue(CTX);
    configuredMock.mockReset().mockReturnValue(true);
    lookupMock.mockReset().mockResolvedValue(outcome());
});

describe('GET /cadastre/parcels/lookup — refusals', () => {
    it.each([
        ['no ids parameter', ''],
        ['an empty value', '?ids='],
        ['only separators', '?ids=,,'],
        ['only whitespace', `?ids=${encodeURIComponent('  ')}`],
        ['a repeated empty value', '?ids=&ids=,'],
    ])('400 CADASTRE_IDS_REQUIRED for %s, before any lookup', async (_label, query) => {
        const res = await call(query);
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe('CADASTRE_IDS_REQUIRED');
        expect(lookupMock).not.toHaveBeenCalled();
    });

    it('400 CADASTRE_TOO_MANY_IDS with params.limit over 20 distinct valid ids', async () => {
        const many = Array.from({ length: CADASTRE_LOOKUP_MAX_IDS + 1 }, (_, i) => `10000.1.${i}`);
        const res = await call(qs(many.join(',')));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.code).toBe('CADASTRE_TOO_MANY_IDS');
        expect(body.error.params).toEqual({ limit: 20 });
        expect(lookupMock).not.toHaveBeenCalled();
    });

    it('counts DISTINCT VALID ids: duplicates and invalid entries do not count', async () => {
        const twenty = Array.from({ length: 20 }, (_, i) => `10000.1.${i}`);
        const res = await call(qs(twenty.join(','), twenty.join(','), 'junk-1', 'junk-2', ...HOSTILE));
        expect(res.status).toBe(200);
        expect(idsLookedUp()).toEqual(twenty);
        expect((await res.json()).invalid).toEqual(['junk-1', 'junk-2', ...HOSTILE]);
    });

    it('validation does not depend on configuration — a bad request is a 400 either way', async () => {
        configuredMock.mockReturnValue(false);
        expect((await call('')).status).toBe(400);
    });

    it('authenticates before anything else', async () => {
        getTenantCtxMock.mockRejectedValue(new UnauthorizedError());
        const res = await call(qs(A));
        expect(res.status).toBe(401);
        expect(lookupMock).not.toHaveBeenCalled();
    });
});

describe('GET /cadastre/parcels/lookup — what reaches the lookup', () => {
    it('only the normalised valid ids — hostile text never leaves the route', async () => {
        const res = await call(qs(` ${A} `, ...HOSTILE, '43298 . 502 . 517'));
        expect(res.status).toBe(200);
        expect(idsLookedUp()).toEqual([A, B]);
        expect((await res.json()).invalid).toEqual(HOSTILE);
    });
});

describe('GET /cadastre/parcels/lookup — a complete answer', () => {
    it('found + notFound, in request order, cacheable for an hour, no Retry-After', async () => {
        lookupMock.mockResolvedValue(outcome({ features: [feature(A), feature(C, null)], notFound: [B] }));
        const res = await call(qs(`${A},${B}`, C, 'nope'));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
        expect(res.headers.get('retry-after')).toBeNull();

        const body = await res.json();
        // The published schema is the contract — parse the body against it.
        expect(CadastreLookupResponseSchema.safeParse(body).success).toBe(true);
        expect(body).toEqual({
            configured: true,
            unavailable: false,
            features: [feature(A), feature(C, null)],
            notFound: [B],
            invalid: ['nope'],
            pending: [],
            retryAfterSeconds: null,
        });
    });
});

describe('GET /cadastre/parcels/lookup — pending', () => {
    it('lists the pending ids, sets retryAfterSeconds AND a Retry-After header, and is no-store', async () => {
        lookupMock.mockResolvedValue(outcome({ features: [feature(A)], pending: [B, C] }));
        const res = await call(qs(A, B, C));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('retry-after')).toBe(String(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS));

        const body = await res.json();
        expect(CadastreLookupResponseSchema.safeParse(body).success).toBe(true);
        expect(body.pending).toEqual([B, C]);
        expect(body.retryAfterSeconds).toBe(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
        expect(body.features).toEqual([feature(A)]);
        expect(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS).toBe(5);
    });

    it('pending beside unavailable: both are reported, still no-store with Retry-After', async () => {
        lookupMock.mockResolvedValue(outcome({ unavailable: true, pending: [B] }));
        const res = await call(qs(A, B));
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('retry-after')).toBe('5');
        const body = await res.json();
        expect(body).toMatchObject({ unavailable: true, pending: [B], retryAfterSeconds: 5 });
    });
});

describe('GET /cadastre/parcels/lookup — unavailable', () => {
    it('is no-store, with no Retry-After — asking again at once does not help', async () => {
        lookupMock.mockResolvedValue(outcome({ unavailable: true, notFound: [B] }));
        const res = await call(qs(A, B));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('retry-after')).toBeNull();
        const body = await res.json();
        expect(CadastreLookupResponseSchema.safeParse(body).success).toBe(true);
        expect(body).toMatchObject({ unavailable: true, notFound: [B], pending: [], retryAfterSeconds: null });
    });
});

describe('GET /cadastre/parcels/lookup — configured: false, and nothing to look up', () => {
    it('answers configured:false with no lookup, still reporting invalid input', async () => {
        configuredMock.mockReturnValue(false);
        const res = await call(qs(`${A},bad`));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('retry-after')).toBeNull();
        expect(await res.json()).toEqual({
            configured: false,
            unavailable: false,
            features: [],
            notFound: [],
            invalid: ['bad'],
            pending: [],
            retryAfterSeconds: null,
        });
        expect(lookupMock).not.toHaveBeenCalled();
    });

    it('all-invalid input is a 200, not an error, and looks nothing up', async () => {
        const res = await call(qs('abc', 'x.y.z'));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({
            configured: true,
            unavailable: false,
            features: [],
            notFound: [],
            invalid: ['abc', 'x.y.z'],
            pending: [],
            retryAfterSeconds: null,
        });
        expect(lookupMock).not.toHaveBeenCalled();
    });
});

describe('HEAD /cadastre/parcels/lookup', () => {
    /*
     * This route exported its own `HEAD` returning 405 — #3310's stopgap for a
     * gap that covered every GET route. Its docblock said "once the read tier
     * counts HEAD, this export can go", and #3315 is that, so it is gone.
     *
     * What replaced it is a BUDGET rather than a refusal, so the route now
     * serves a HEAD by running GET (which is what Next does for any route
     * exporting only GET) and the Edge charges it. That is a deliberate
     * loosening of this one route in exchange for closing the class, and the
     * assertion that matters is the one in
     * `tests/guards/read-tiers-count-head.test.ts` plus
     * `api-read-rate-limit.test.ts` — not a 405 here.
     *
     * Kept as a test rather than deleted because the PREMISE is what a future
     * reader needs: Next runs GET for HEAD, so a HEAD on this route can still
     * reach the portal, and it is safe only for as long as the read tier
     * charges it.
     */
    it('no longer exports its own HEAD — the read tier charges it instead (#3315)', async () => {
        const route: Record<string, unknown> = await import(
            '@/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route'
        );
        expect(route.HEAD).toBeUndefined();
        // The control: GET is still exported, which is what Next auto-implements
        // HEAD from. Without it the absence above would mean the route was
        // deleted rather than that its stopgap was retired.
        expect(typeof route.GET).toBe('function');
        // And the tier that took over really does charge it.
        const { isApiReadRateLimited } = await import('@/lib/rate-limit/apiReadRateLimit');
        expect(
            isApiReadRateLimited('HEAD', '/api/t/acme/cadastre/parcels/lookup'),
        ).toBe(true);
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
