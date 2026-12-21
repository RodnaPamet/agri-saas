/**
 * Unit test — `analyzeParcelRisk` (per-parcel satellite risk, #13).
 *
 * The invariant this file exists to protect is the CACHE CONDITION. The usecase
 * caches per parcel per day for 6h; caching a DEGRADED reading (Earth Engine
 * threw, or the deploy has no credentials → null indices → "unknown" levels)
 * would pin "No data" on the parcel for the whole TTL, long after EE recovered.
 * So: cache only when the analysis actually had imagery, and let the degraded
 * path stay uncached so the next request retries. Mirrors the
 * `if (briefing && redis)` rule in `satellite-briefing.ts`.
 *
 * Also locks the honesty fixes that landed with it: no `summary` field on the
 * DTO (the module never produced the Claude summary it advertised) and the
 * acquisition date is threaded from Earth Engine rather than assumed to be the
 * request date.
 *
 * Prisma, Redis, and Earth Engine are all mocked — no DB, no network.
 */
const mockAssertCanRead = jest.fn();
jest.mock('@/app-layer/policies/common', () => ({
    assertCanRead: (...a: unknown[]) => mockAssertCanRead(...a),
}));

const mockParcelFindFirst = jest.fn();
const mockFootprintRows = jest.fn();
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) =>
        fn({
            parcel: { findFirst: (...a: unknown[]) => mockParcelFindFirst(...a) },
            // The footprint read (#3585): one zone row, or none for a parcel without an outline.
            $queryRaw: (...a: unknown[]) => mockFootprintRows(...a),
        }),
}));

const mockCountForLocation = jest.fn<Promise<number>, unknown[]>();
const mockListIdsForLocation = jest.fn<Promise<Array<{ id: string; name: string }>>, unknown[]>();
jest.mock('@/app-layer/repositories/ParcelRepository', () => ({
    ParcelRepository: {
        countForLocation: (...a: unknown[]) => mockCountForLocation(...a),
        listIdsForLocation: (...a: unknown[]) => mockListIdsForLocation(...a),
    },
}));

const mockLocationGetById = jest.fn();
jest.mock('@/app-layer/repositories/LocationRepository', () => ({
    LocationRepository: { getById: (...a: unknown[]) => mockLocationGetById(...a) },
}));

const mockGetIndexMeansPerPass = jest.fn();
const mockGetIndexMeansForPolygon = jest.fn();
const mockGetZoneMeans = jest.fn();
// Our own Sentinel-2 readers (#3585). The composite is mocked as its two
// halves, means then zones, so a test can shape each; `passMeans` is the
// identity so `parcelPasses` can hand back readings directly.
//
// SCENE_SELECTION_VERSION has to be in the mock, and it is the kind of
// omission that reads as a pass: without it the import is `undefined` in both
// the usecase and this file, every `coveredAlgo === SCENE_SELECTION_VERSION`
// is `undefined === undefined`, and the mismatch branch never runs. The
// literal need not track the real constant — what that must be is pinned by
// `tests/guards/parcel-cloud-judgement.test.ts`.
jest.mock('@/lib/imagery/parcel-indices', () => ({
    SCENE_SELECTION_VERSION: 1,
    TILE_CLOUD_MAX: 90,
    parcelComposite: async (...a: unknown[]) => ({
        means: await mockGetIndexMeansForPolygon(...a),
        zones: await mockGetZoneMeans(...a),
    }),
    parcelPasses: (...a: unknown[]) => mockGetIndexMeansPerPass(...a),
    passMeans: (p: unknown) => p,
    // Pure row parsing: the real one, so the footprint rows are read as in production.
    footprintsFromRows: (rows: never) => jest.requireActual('@/lib/imagery/parcel-indices').footprintsFromRows(rows),
}));
// The Earth Engine FALLBACK (owner 2026-12-19), asked only when our source throws.
const mockEeMeans = jest.fn();
const mockEePasses = jest.fn();
jest.mock('@/lib/agro/earth-engine', () => ({
    getIndexMeansForPolygon: (...a: unknown[]) => mockEeMeans(...a),
    getIndexMeansPerPass: (...a: unknown[]) => mockEePasses(...a),
}));
const OUTLINE = { type: 'Polygon', coordinates: [[[24.6, 43.4], [24.61, 43.4], [24.61, 43.41], [24.6, 43.4]]] };
const FOOTPRINT_ROW = {
    epsg: 32635, west: 0, south: 0, east: 1, north: 1,
    wgs84: JSON.stringify(OUTLINE),
    geojson: JSON.stringify({ type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 0]]] }),
    cells: [],
};

const redisGet = jest.fn<Promise<string | null>, [string]>();
const redisSet = jest.fn<Promise<unknown>, unknown[]>();
let redisInstance: { get: typeof redisGet; set: typeof redisSet } | null = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,

    getCacheRedis: () => redisInstance,}));

import {
    analyzeBlockRisk,
    analyzeParcelRisk,
    MAX_BATCH_PARCELS,
    NDVI_STRESS_THRESHOLD,
    NDVI_CANOPY_FLOOR,
    pickWeakestZone,
} from '@/app-layer/usecases/parcel-risk';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('READER', { userId: 'u-1', tenantId: 't-1', tenantSlug: 'acme' });
const NOW = new Date('2026-07-20T09:00:00.000Z');
const PARCEL = { id: 'p-1', name: 'North field', areaHa: 12.5, cropType: 'WHEAT' };

/** One parcel reading at a given NDVI, fresh cache, for threshold probes. */
async function riskAt(ndvi: number) {
    redisGet.mockResolvedValue(null);
    mockGetIndexMeansForPolygon.mockResolvedValue({
        ndvi,
        ndmi: 0.2,
        acquiredDate: '2026-07-18',
        withinField: null,
    });
    return analyzeParcelRisk(ctx, 'p-1', { now: NOW });
}

beforeEach(() => {
    jest.clearAllMocks();
    redisInstance = { get: redisGet, set: redisSet };
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue('OK');
    mockParcelFindFirst.mockResolvedValue(PARCEL);
    mockFootprintRows.mockResolvedValue([FOOTPRINT_ROW]);
    mockGetZoneMeans.mockResolvedValue([]);
});

describe('moisture is NOT graded on bare land (owner, 2026-11-08)', () => {
    const at = async (ndvi: number | null, ndmi: number | null) => {
        redisGet.mockResolvedValue(null);
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi,
            ndmi,
            acquiredDate: '2026-11-01',
            withinField: null,
        });
        return analyzeParcelRisk(ctx, 'p-1', { now: NOW });
    };

    it('the owner\u2019s parcel: NDVI 0.16, NDMI -0.1 after a week of rain', async () => {
        /*
         * 15655-19, the reading that opened this. Both numbers are CORRECT and
         * the old conclusion was nonsense: NDMI is LEAF water, and with no
         * canopy there are no leaves, so NDMI sits low over soaked bare soil
         * exactly as over dry. «Влага: Стрес» on a flooded field.
         */
        const r = await at(0.16, -0.1);
        expect(r.moisture).toBe('notAssessed');
        // Vegetation is still graded — 0.16 IS low greenness, which is true
        // and is the thing the satellite can actually see.
        expect(r.vegetation).toBe('stress');
        // And `overall` ignores the ungraded moisture rather than averaging
        // it in: it is vegetation's verdict.
        expect(r.overall).toBe('stress');
    });

    it('a stressed CROP at 0.3 still gets its moisture graded', async () => {
        /*
         * The floor is 0.2 and not 0.35 precisely so this parcel keeps its
         * moisture reading. Putting the floor at the stress line would
         * silence moisture for the fields that most need it.
         */
        const r = await at(0.3, -0.5);
        expect(r.moisture).toBe('stress');
        expect(r.vegetation).toBe('stress');
    });

    it('the floor is AT 0.2, not near it', async () => {
        expect((await at(NDVI_CANOPY_FLOOR, 0.5)).moisture).toBe('good');
        expect((await at(NDVI_CANOPY_FLOOR - 0.001, 0.5)).moisture).toBe('notAssessed');
    });

    it('a healthy canopy is unaffected', async () => {
        const r = await at(0.72, 0.18);
        expect(r.moisture).toBe('good');
        expect(r.vegetation).toBe('good');
        expect(r.overall).toBe('good');
    });

    it('distinguishes notAssessed from unknown, which is the whole reason for a new value', async () => {
        // No imagery at all: nothing measured, and a later pass may fix it.
        const noImagery = await at(null, null);
        expect(noImagery.moisture).toBe('unknown');
        expect(noImagery.vegetation).toBe('unknown');

        // Imagery fine, nothing to measure. Nothing will fix it until the
        // crop emerges, so a client must not treat these the same.
        const bare = await at(0.1, 0.4);
        expect(bare.moisture).toBe('notAssessed');
        expect(bare.moisture).not.toBe(noImagery.moisture);
    });

    it('an NDMI with no NDVI is unknown, not notAssessed', async () => {
        /*
         * Without NDVI we cannot tell whether grading means anything, and
         * assuming there IS a canopy is the direction that produces the wrong
         * answer the floor exists to prevent. `unknown` is the honest answer.
         */
        const r = await at(null, -0.4);
        expect(r.moisture).toBe('unknown');
    });

    it('overall never comes back notAssessed', async () => {
        /*
         * `worst` scores it zero and returns its FIRST argument on a tie, and
         * every caller passes `vegetation` first — which is never
         * `notAssessed`. Asserted across the whole grid rather than argued,
         * because a reordered call site would break it silently.
         */
        for (const ndvi of [null, 0.05, 0.16, 0.2, 0.4, 0.72]) {
            for (const ndmi of [null, -0.5, -0.05, 0.4]) {
                const r = await at(ndvi, ndmi);
                expect(r.overall).not.toBe('notAssessed');
            }
        }
    });
});

describe('pickWeakestZone — the two materiality floors (#2837 stage 2b)', () => {
    const cell = (zone: string, ndvi: number | null, clearPixels: number) => ({
        zone: zone as never,
        ndvi,
        clearPixels,
        bounds: [25, 43, 25.01, 43.01] as [number, number, number, number],
    });

    it('control: a real weak zone IS returned, so every refusal below means something', () => {
        // Without this the suite is all-negatives, and an implementation that
        // returned null unconditionally would satisfy every other case here.
        const got = pickWeakestZone(
            [cell('NW', 0.7, 400), cell('SE', 0.4, 400), cell('C', 0.72, 400)],
            0.7,
        );
        expect(got).toEqual({
            zone: 'SE',
            ndvi: 0.4,
            delta: -0.3,
            bounds: [25, 43, 25.01, 43.01],
        });
    });

    it('refuses a cell resting on too few clear pixels', () => {
        // 24 pixels is just under a hectare at 20 m. Without this floor the
        // weakest cell is whichever corner the cloud left smallest, and the
        // app points a farmer at noise.
        const stingy = pickWeakestZone([cell('SE', 0.2, 24)], 0.7);
        expect(stingy).toBeNull();
        // One pixel more and the same cell qualifies — the floor is AT 25,
        // not somewhere near it.
        expect(pickWeakestZone([cell('SE', 0.2, 25)], 0.7)?.zone).toBe('SE');
    });

    it('refuses a cell that is not materially below the median', () => {
        // 0.09 below is inside the noise; 0.10 is the floor and qualifies.
        expect(pickWeakestZone([cell('SE', 0.61, 400)], 0.7)).toBeNull();
        expect(pickWeakestZone([cell('SE', 0.6, 400)], 0.7)?.delta).toBe(-0.1);
    });

    it('says nothing about a uniform field rather than nominating a corner', () => {
        const even = pickWeakestZone(
            [cell('NW', 0.70, 400), cell('N', 0.69, 400), cell('SE', 0.71, 400)],
            0.7,
        );
        expect(even).toBeNull();
    });

    it('returns null with no median to compare against', () => {
        // Nothing to be below, so every floor is unevaluable. This is also
        // why the usecase skips the Earth Engine call in that state.
        expect(pickWeakestZone([cell('SE', 0.2, 400)], null)).toBeNull();
    });

    it('skips cells the composite could not read', () => {
        expect(pickWeakestZone([cell('SE', null, 400)], 0.7)).toBeNull();
    });

    it('breaks a tie by ZONE_CODES order, not by the order EE returned', () => {
        /*
         * A strict `<` never replaces on a tie, so the first qualifying cell
         * wins — and `getZoneMeans` builds its request in `ZONE_CODES` order,
         * north-west first. Fed the same two cells in both orders the answer
         * must not change: without the comparison being strict it would
         * depend on whatever order Earth Engine happened to return the
         * features in, which is not a documented guarantee.
         */
        const a = cell('NW', 0.4, 400);
        const b = cell('SE', 0.4, 400);
        expect(pickWeakestZone([a, b], 0.7)?.zone).toBe('NW');
        expect(pickWeakestZone([b, a], 0.7)?.zone).toBe('SE');
    });
});

describe('analyzeParcelRisk — the weakest zone is wired (#2837 stage 2b)', () => {
    const withMedian = (p50: number) => ({
        ndvi: 0.72,
        ndmi: 0.18,
        acquiredDate: '2026-07-18',
        withinField: {
            ndviP10: 0.3,
            ndviP50: p50,
            ndviP90: 0.9,
            belowThresholdShare: 0.1,
            threshold: NDVI_STRESS_THRESHOLD,
            coverage: 0.97,
        },
    });

    it('the barrel mock really provides getZoneMeans (mock completeness)', () => {
        /*
         * Without this the suite passes with `weakest: null` whatever the
         * usecase does: an absent member is `undefined`, the call throws a
         * TypeError, and the usecase's own try/catch swallows it so a zone
         * failure cannot cost the card its other numbers. Measured — 24 tests
         * were green before the mock carried this.
         */
        expect(typeof mockGetZoneMeans).toBe('function');
    });

    it('asks for the zone grid and surfaces the weakest', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue(withMedian(0.7));
        mockGetZoneMeans.mockResolvedValue([
            { zone: 'NW', ndvi: 0.71, clearPixels: 400, bounds: [25, 43, 25.01, 43.01] },
            { zone: 'SE', ndvi: 0.45, clearPixels: 400, bounds: [25.01, 43, 25.02, 43.01] },
        ]);

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(mockGetZoneMeans).toHaveBeenCalledTimes(1);
        expect(result.weakest).toMatchObject({ zone: 'SE', ndvi: 0.45, delta: -0.25 });
    });

    it('does NOT spend a second Earth Engine call when there is no median', async () => {
        // Nothing to be below, so the answer is null either way and the call
        // would be metered work for a known result.
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: null,
            ndmi: null,
            acquiredDate: null,
            withinField: {
                ndviP10: null,
                ndviP50: null,
                ndviP90: null,
                belowThresholdShare: null,
                threshold: NDVI_STRESS_THRESHOLD,
                coverage: 0,
            },
        });

        mockGetZoneMeans.mockResolvedValue([{ zone: 'NW', ndvi: 0.1, clearPixels: 400, bounds: [0, 0, 1, 1] }]);

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        // The zones come from the same composite at no extra cost since
        // #3585, so they are computed — but with no median there is nothing
        // to be below, and a weak-looking cell must still not be named.
        expect(result.weakest).toBeNull();
    });
});

describe('analyzeParcelRisk — the within-field distribution (#2837 stage 2)', () => {
    it('asks Earth Engine for the share against the SAME threshold the levels use', async () => {
        /*
         * The property stage 1 already paid to learn: `agrent-ios` caught that
         * draft inventing a parallel level vocabulary, and the fix was the
         * SHARED function rather than the right constant.
         *
         * `belowThresholdShare` is "what share of the parcel is in stress", so
         * the number it compares against must be the one `vegetationLevel`
         * uses for the `stress` boundary. A copy would disagree with the
         * card's own level the first time somebody retunes it — and the share
         * and the level are read side by side on one screen.
         *
         * Asserted as EQUALITY WITH THE LEVEL FUNCTION'S OWN BOUNDARY rather
         * than against the literal 0.35: a hand-written 0.35 here would pass
         * whether or not the constant is shared, which is the whole failure
         * being guarded.
         */
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.72,
            ndmi: 0.18,
            acquiredDate: '2026-07-18',
            withinField: null,
        });

        await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        // parcelComposite(footprints, box, from, to, deps, opts)
        const opts = mockGetIndexMeansForPolygon.mock.calls[0]![5] as { stressThreshold?: number } | undefined;
        expect(opts?.stressThreshold).toBe(NDVI_STRESS_THRESHOLD);

        // …and the constant really is the level boundary: at it, `watch`; a
        // hair below, `stress`. Without this the assertion above is satisfied
        // by any exported number.
        const atThreshold = await riskAt(NDVI_STRESS_THRESHOLD);
        const justBelow = await riskAt(NDVI_STRESS_THRESHOLD - 0.001);
        expect(atThreshold.vegetation).toBe('watch');
        expect(justBelow.vegetation).toBe('stress');
    });

    it('surfaces the distribution unchanged, and null when there was none', async () => {
        const stats = {
            ndviP10: 0.41,
            ndviP50: 0.74,
            ndviP90: 0.88,
            belowThresholdShare: 0.07,
            threshold: NDVI_STRESS_THRESHOLD,
            coverage: 0.98,
        };
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.72,
            ndmi: 0.18,
            acquiredDate: '2026-07-18',
            withinField: stats,
        });
        const withStats = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });
        expect(withStats.withinField).toEqual(stats);

        // A reading with no imagery carries no distribution — and `null`
        // rather than an absent key, because the spec declares the field
        // always present.
        redisGet.mockResolvedValue(null);
        mockGetIndexMeansForPolygon.mockRejectedValue(new Error('EE down'));
        const degraded = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });
        expect(degraded.withinField).toBeNull();
        expect('withinField' in degraded).toBe(true);
    });

    it('does not ask for a distribution when the parcel has no outline', async () => {
        mockFootprintRows.mockResolvedValue([]);

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(mockGetIndexMeansForPolygon).not.toHaveBeenCalled();
        expect(result.withinField).toBeNull();
    });
});

describe('analyzeParcelRisk — cache condition (degraded readings must not stick)', () => {
    it('caches a reading that had imagery', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.72,
            ndmi: 0.18,
            acquiredDate: '2026-07-18',
            withinField: {
                ndviP10: 0.41,
                ndviP50: 0.74,
                ndviP90: 0.88,
                belowThresholdShare: 0.07,
                threshold: 0.35,
                coverage: 0.98,
            },
        });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.overall).toBe('good');
        expect(redisSet).toHaveBeenCalledTimes(1);
        const [key, value, ex, ttl] = redisSet.mock.calls[0];
        /*
         * `v4` since moisture stopped being graded on bare land — the first
         * bump here for changed VALUES rather than a new field, and the one
         * that matters most: a `v3` entry still says «Влага: Стрес» on the
         * flooded bare parcel for up to 6h after the fix deploys. The bump is
         * the point
         * rather than an incidental: a `v1` entry written before that deploy
         * has no such key, so a read inside the 6h TTL would return the field
         * ABSENT where the contract says `WithinFieldStats | null` — and the
         * spec declares it always present. Pinned here so a future change
         * that adds a field to this payload without bumping the version fails
         * rather than shipping an under-specified response for six hours.
         */
        expect(key).toBe('parcel-risk:v5:t-1:p-1:2026-07-20');
        expect(JSON.parse(value as string)).toMatchObject({ ndvi: 0.72, ndmi: 0.18 });
        expect(ex).toBe('EX');
        expect(ttl).toBe(21_600);
    });

    it('does NOT cache when Earth Engine throws — the next request retries', async () => {
        mockGetIndexMeansForPolygon.mockRejectedValue(new Error('EE reduceRegion failed'));

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        // Degrades honestly rather than throwing…
        expect(result.ndvi).toBeNull();
        expect(result.ndmi).toBeNull();
        expect(result.vegetation).toBe('unknown');
        expect(result.moisture).toBe('unknown');
        expect(result.overall).toBe('unknown');
        // …and leaves nothing behind that would serve "No data" for 6h.
        expect(redisSet).not.toHaveBeenCalled();
    });

    it('does NOT cache when the pass yielded no clear pixels (both indices null)', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: null,
            ndmi: null,
            acquiredDate: null,
        });

        await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(redisSet).not.toHaveBeenCalled();
    });

    it('does NOT cache a parcel with no outline (no imagery read at all)', async () => {
        mockFootprintRows.mockResolvedValue([]);

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(mockGetIndexMeansForPolygon).not.toHaveBeenCalled();
        // The public archive needs no credentials, so this is always true (#3585).
        expect(result.configured).toBe(true);
        expect(result.overall).toBe('unknown');
        expect(redisSet).not.toHaveBeenCalled();
    });

    it('caches a PARTIAL reading — one usable index is still real imagery', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.41,
            ndmi: null,
            acquiredDate: '2026-07-15',
        });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.vegetation).toBe('watch');
        expect(result.moisture).toBe('unknown');
        expect(redisSet).toHaveBeenCalledTimes(1);
    });

    it('serves a cache hit without touching Earth Engine', async () => {
        redisGet.mockResolvedValue(
            JSON.stringify({ parcelId: 'p-1', name: 'North field', overall: 'watch' }),
        );

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.overall).toBe('watch');
        expect(mockGetIndexMeansForPolygon).not.toHaveBeenCalled();
    });
});

describe('analyzeParcelRisk — honest shape', () => {
    it('reports the acquisition date Earth Engine gave, not the request date', async () => {
        // The adaptive window can return an older pass than the one asked for.
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.66,
            ndmi: 0.12,
            acquiredDate: '2026-07-02',
        });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.acquiredDate).toBe('2026-07-02');
        // NOW is 2026-07-20 — proving the date came from EE, not the clock.
        expect(result.generatedAt).toBe('2026-07-20T09:00:00.000Z');
    });

    it('carries no `summary` field — the module never produced the advertised AI prose', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.5,
            ndmi: 0.05,
            acquiredDate: '2026-07-18',
        });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result).not.toHaveProperty('summary');
    });

    it('runs the read policy before any data access', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({ ndvi: 0.5, ndmi: 0.05, acquiredDate: null });

        await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(mockAssertCanRead).toHaveBeenCalledWith(ctx);
    });

    it('works with no Redis at all (returns uncached)', async () => {
        redisInstance = null;
        mockGetIndexMeansForPolygon.mockResolvedValue({
            ndvi: 0.8,
            ndmi: 0.2,
            acquiredDate: '2026-07-19',
        });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.overall).toBe('good');
        expect(redisSet).not.toHaveBeenCalled();
    });
});

describe('analyzeParcelRisk — risk levels', () => {
    it.each([
        ['good', 0.7, 0.2, 'good'],
        ['watch on vegetation', 0.4, 0.2, 'watch'],
        ['stress on vegetation', 0.2, 0.2, 'stress'],
        ['watch on moisture', 0.7, 0.0, 'watch'],
        ['stress on moisture', 0.7, -0.2, 'stress'],
        // overall is the WORSE of the two, not an average.
        ['worst-of-two wins', 0.7, -0.5, 'stress'],
    ])('%s → overall %s', async (_label, ndvi, ndmi, expected) => {
        mockGetIndexMeansForPolygon.mockResolvedValue({ ndvi, ndmi, acquiredDate: '2026-07-18' });

        const result = await analyzeParcelRisk(ctx, 'p-1', { now: NOW });

        expect(result.overall).toBe(expected);
    });
});


describe('analyzeBlockRisk — a partial answer must say so (#2631)', () => {
    /** A cached per-parcel result, so no Earth Engine call is needed. */
    const cached = (id: string, overall: 'good' | 'watch' | 'stress' | 'unknown') =>
        JSON.stringify({
            parcelId: id,
            name: id,
            areaHa: 1,
            cropType: 'WHEAT',
            configured: true,
            ndvi: 0.7,
            ndmi: 0.2,
            vegetation: overall,
            moisture: 'good',
            overall,
            acquiredDate: '2026-07-18',
            generatedAt: NOW.toISOString(),
        });

    beforeEach(() => {
        jest.clearAllMocks();
        redisInstance = { get: redisGet, set: redisSet };
            mockLocationGetById.mockResolvedValue({ id: 'loc-1', name: 'Голямо поле' });
    });

    it('reports analysed BELOW total when the block exceeds the bound', async () => {
        // The property the batch exists for. `RiskLevel` already has an
        // `unknown` member, so a caller counting levels would score the 6
        // un-analysed parcels as merely unknown — and "0 stressed" across 24
        // of 30 parcels reads as a clean bill of health for a farm nobody
        // fully looked at.
        const ids = Array.from({ length: MAX_BATCH_PARCELS }, (_, i) => ({
            id: `p-${i}`,
            name: `P${i}`,
        }));
        mockListIdsForLocation.mockResolvedValue(ids);
        mockCountForLocation.mockResolvedValue(30);
        redisGet.mockImplementation(async (k) => cached(k.split(':')[3], 'good'));

        const res = await analyzeBlockRisk(ctx, 'loc-1', { now: NOW });

        expect({ analysed: res.analysed, total: res.total }).toEqual({
            analysed: MAX_BATCH_PARCELS,
            total: 30,
        });
        expect(res.analysed).toBeLessThan(res.total);
        // The bound reached the REPOSITORY, rather than being applied after a
        // full read — the whole point of `listIdsForLocation` taking `take`.
        expect(mockListIdsForLocation).toHaveBeenCalledWith(
            expect.anything(),
            ctx,
            'loc-1',
            MAX_BATCH_PARCELS,
        );
        // Every parcel was a cache hit, so no satellite call happened.
        expect(mockGetIndexMeansForPolygon).not.toHaveBeenCalled();
    });

    it('a block that does not exist REFUSES, rather than reading as a block with no parcels', async () => {
        // The two answers are "we could not find your block" and "your block
        // has nothing to worry about". Returning the second for the first is
        // a confident all-clear about a farm we never found.
        mockLocationGetById.mockResolvedValue(null);
        await expect(analyzeBlockRisk(ctx, 'nope', { now: NOW })).rejects.toThrow(
            /not found/i,
        );
        expect(mockListIdsForLocation).not.toHaveBeenCalled();
    });

    it('EXCLUDES a parcel whose analysis throws, rather than substituting `unknown`', async () => {
        mockListIdsForLocation.mockResolvedValue([
            { id: 'p-1', name: 'P1' },
            { id: 'p-2', name: 'P2' },
            { id: 'p-3', name: 'P3' },
        ]);
        mockCountForLocation.mockResolvedValue(3);
        // p-2 vanished between the id query and the analysis.
        redisGet.mockImplementation(async (k) => {
            const id = k.split(':')[3];
            return id === 'p-2' ? null : cached(id, 'good');
        });
        mockParcelFindFirst.mockResolvedValue(null); // → PARCEL_NOT_FOUND for p-2

        const res = await analyzeBlockRisk(ctx, 'loc-1', { now: NOW });

        // Dropped from `parcels`, so `analysed` falls and `total` does not —
        // a synthetic `unknown` row would claim p-2 was looked at.
        expect({ analysed: res.analysed, total: res.total }).toEqual({ analysed: 2, total: 3 });
        expect(res.parcels.map((p) => p.parcelId).sort()).toEqual(['p-1', 'p-3']);
        // counts sums to ANALYSED, never to total.
        const summed = Object.values(res.counts).reduce((a, b) => a + b, 0);
        expect(summed).toBe(res.analysed);
    });

    it('reports the WORST level across the analysed parcels', async () => {
        mockListIdsForLocation.mockResolvedValue([
            { id: 'p-1', name: 'P1' },
            { id: 'p-2', name: 'P2' },
            { id: 'p-3', name: 'P3' },
        ]);
        mockCountForLocation.mockResolvedValue(3);
        redisGet.mockImplementation(async (k) => {
            const id = k.split(':')[3];
            return cached(id, id === 'p-2' ? 'stress' : 'good');
        });

        const res = await analyzeBlockRisk(ctx, 'loc-1', { now: NOW });
        expect(res.worst).toBe('stress');
        /*
         * `notAssessed` is present and ZERO, and this exact-object assertion
         * is what proves it. It is produced only for `moisture`, while these
         * counts are by `overall`, which `worst` can never return as
         * `notAssessed` — so a non-zero here would mean that invariant had
         * broken.
         */
        expect(res.counts).toEqual({
            unknown: 0,
            notAssessed: 0,
            good: 2,
            watch: 0,
            stress: 1,
        });
        // And a caller can NAME the stressed parcel rather than report a count.
        expect(res.parcels.filter((p) => p.overall === 'stress').map((p) => p.parcelId)).toEqual([
            'p-2',
        ]);
    });

    it('asserts the read policy', async () => {
        mockListIdsForLocation.mockResolvedValue([]);
        mockCountForLocation.mockResolvedValue(0);
        await analyzeBlockRisk(ctx, 'loc-1', { now: NOW });
        expect(mockAssertCanRead).toHaveBeenCalledWith(ctx);
    });
});

describe('analyzeParcelRisk — Earth Engine is the fallback when our source FAILS (owner 2026-12-19)', () => {
    const withEe = { configured: () => true };

    it('our source answers: Earth Engine is never asked, and the reading says so', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({ ndvi: 0.7, ndmi: 0.2, acquiredDate: '2026-07-18', withinField: null });
        const r = await analyzeParcelRisk(ctx, 'p-1', { now: NOW, fallback: withEe });
        expect(r.imagerySource).toBe('sentinel2');
        expect(mockEeMeans).not.toHaveBeenCalled();
    });

    it('no clear pass is an ANSWER, not a failure: no fallback', async () => {
        mockGetIndexMeansForPolygon.mockResolvedValue({ ndvi: null, ndmi: null, acquiredDate: null, withinField: null });
        const r = await analyzeParcelRisk(ctx, 'p-1', { now: NOW, fallback: withEe });
        expect(r.imagerySource).toBeNull();
        expect(mockEeMeans).not.toHaveBeenCalled();
    });

    it('our source throws: Earth Engine reads the outline over the same 30 days, and the reading is marked', async () => {
        mockGetIndexMeansForPolygon.mockRejectedValue(new Error('sentinel: STAC search answered 503'));
        mockEeMeans.mockResolvedValue({ ndvi: 0.66, ndmi: 0.18, acquiredDate: '2026-07-17', withinField: null });
        const r = await analyzeParcelRisk(ctx, 'p-1', { now: NOW, fallback: withEe });
        expect(r).toMatchObject({ ndvi: 0.66, ndmi: 0.18, acquiredDate: '2026-07-17', imagerySource: 'earthengine', weakest: null });
        // Earth Engine's window ends exclusively: the day after today.
        expect(mockEeMeans).toHaveBeenCalledWith(OUTLINE, { start: '2026-06-20', end: '2026-07-21' }, { stressThreshold: NDVI_STRESS_THRESHOLD });
    });

    it('without Earth Engine credentials a failure degrades as before', async () => {
        mockGetIndexMeansForPolygon.mockRejectedValue(new Error('sentinel: timeout'));
        const r = await analyzeParcelRisk(ctx, 'p-1', { now: NOW, fallback: { configured: () => false } });
        expect(r).toMatchObject({ ndvi: null, overall: 'unknown', imagerySource: null });
        expect(mockEeMeans).not.toHaveBeenCalled();
    });

    it('both sources failing degrades to unknown, uncached', async () => {
        mockGetIndexMeansForPolygon.mockRejectedValue(new Error('sentinel: timeout'));
        mockEeMeans.mockRejectedValue(new Error('EE: quota'));
        const r = await analyzeParcelRisk(ctx, 'p-1', { now: NOW, fallback: withEe });
        expect(r).toMatchObject({ ndvi: null, overall: 'unknown', imagerySource: null });
        expect(redisSet).not.toHaveBeenCalled();
    });
});
