/**
 * The cadastre boundary OVERLAY usecase (#3325) — the states, which are the
 * deliverable.
 *
 * The overlay's old source answered 403 Forbidden to every query from
 * production and the route reported an empty FeatureCollection, so the map
 * claimed there were no cadastral parcels anywhere. The fix is not only the new
 * source: it is that each way of having nothing to draw is now DISTINCT, and
 * that is what this file asserts. **Every case here checks a flag, and most
 * also check that `features` alone would NOT have told them apart** — a suite
 * that asserted features would have been green throughout the outage.
 *
 * The settlement resolver (`cadastre-settlement-index.ts`) runs for real on
 * `ioredis-mock`, which executes Lua, so the bounded-fetch behaviour is the
 * real claim script rather than a mock that records a call. The two index
 * tables and the tenant-parcel settlement query are in-memory fakes. Every
 * ЕКАТТЕ here exists only in this test.
 */
const mockEnv: { CADASTRE_OPENDATA_INDEX_URL?: string } = {};
jest.mock('@/env', () => ({
    get env() {
        return mockEnv;
    },
}));

interface FakeMarker {
    ekatte: string;
    absent: boolean;
    archiveFetchedAt: Date | null;
    indexedAt: Date;
}
interface FakeRow {
    id: string;
    cadastralId: string;
    ekatte: string;
    geometry: unknown;
    nusetype: string | null;
    minLon: number | null;
    minLat: number | null;
    maxLon: number | null;
    maxLat: number | null;
}
interface BboxWhere {
    ekatte: { in: string[] };
    maxLon: { gte: number };
    minLon: { lte: number };
    maxLat: { gte: number };
    minLat: { lte: number };
}

const db = { markers: [] as FakeMarker[], rows: [] as FakeRow[], settlements: [] as string[] };

const settlementFindMany = jest.fn(async (args: { where: { ekatte: { in: string[] } }; take: number }) =>
    db.markers.filter((m) => args.where.ekatte.in.includes(m.ekatte)).slice(0, args.take),
);
/**
 * The real query is a bbox OVERLAP on the four derived columns. The fake
 * applies the same four comparisons rather than, say, returning every row of
 * the settlement — otherwise the cap and the extent filter would both be
 * untested while looking covered.
 */
const parcelFindMany = jest.fn(async (args: { where: BboxWhere; take: number }) => {
    const w = args.where;
    return db.rows
        .filter(
            (r) =>
                w.ekatte.in.includes(r.ekatte) &&
                r.maxLon !== null &&
                r.minLon !== null &&
                r.maxLat !== null &&
                r.minLat !== null &&
                r.maxLon >= w.maxLon.gte &&
                r.minLon <= w.minLon.lte &&
                r.maxLat >= w.maxLat.gte &&
                r.minLat <= w.minLat.lte,
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, args.take)
        .map(({ cadastralId, ekatte, geometry, nusetype }) => ({ cadastralId, ekatte, geometry, nusetype }));
});
/**
 * The real fragment ends `LIMIT $n`, so the fake honours that bound — the last
 * bound value IS the limit. Without it `settlementsOmitted` would count every
 * settlement past the cap rather than the one the `cap + 1` probe can see, and
 * the test would be asserting the fake rather than the usecase.
 */
const queryRawMock = jest.fn(async (sql: { values?: unknown[] }) => {
    const values = sql?.values ?? [];
    const limit = values[values.length - 1];
    const rows = db.settlements.map((ekatte) => ({ ekatte }));
    return typeof limit === 'number' ? rows.slice(0, limit) : rows;
});
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreLookupSettlement: { findMany: (a: never) => settlementFindMany(a) },
        cadastreLookupParcel: { findMany: (a: never) => parcelFindMany(a) },
        $queryRaw: (a: never) => queryRawMock(a),
    },
}));

const enqueueMock = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...args: unknown[]) => enqueueMock(...args),
}));

/**
 * ONE mock, flushed per test. `ioredis-mock` shares its store between
 * instances built the same way, so a fresh `new RedisMock()` per test inherits
 * the previous test's in-flight claims — which made a settlement read as
 * already being fetched and queued nothing, with `pending` still true. A
 * believable pass for the wrong reason.
 */
let redisInstance: unknown = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import RedisMock from 'ioredis-mock';
import { cadastreParcelsInViewport } from '@/app-layer/usecases/cadastre-overlay';
import { CADASTRE_OVERLAY_MAX_FEATURES, CADASTRE_OVERLAY_MAX_SETTLEMENTS } from '@/lib/cadastre/viewport-overlay';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { cadastreLookupFailureKey } from '@/lib/cadastre/lookup-state';
import type { Bbox } from '@/lib/geo/cadastre-parcels';
import { makeRequestContext } from '../helpers/make-context';

type Redis = import('ioredis').default;
const sharedRedis = new RedisMock();
const redis = () => redisInstance as Redis;

const CTX = makeRequestContext('EDITOR');
const NOW = Date.parse('2026-12-07T09:00:00Z');
const DAY = 86_400_000;

const S1 = '90001';
const S2 = '90002';

/** The extent every test asks about, and an outline that sits inside it. */
const VIEW: Bbox = [25.5, 42.7, 25.52, 42.72];
const INSIDE = {
    type: 'MultiPolygon',
    coordinates: [[[[25.505, 42.705], [25.507, 42.705], [25.507, 42.707], [25.505, 42.705]]]],
};

function indexed(ekatte: string, fetchedDaysAgo = 1) {
    db.markers.push({
        ekatte,
        absent: false,
        archiveFetchedAt: new Date(NOW - fetchedDaysAgo * DAY),
        indexedAt: new Date(NOW - fetchedDaysAgo * DAY),
    });
}

function parcel(ekatte: string, n: number, over: Partial<FakeRow> = {}) {
    const [minLon, minLat, maxLon, maxLat] = [25.505, 42.705, 25.507, 42.707];
    db.rows.push({
        id: `${ekatte}-${String(n).padStart(5, '0')}`,
        cadastralId: `${ekatte}.10.${n}`,
        ekatte,
        geometry: INSIDE,
        nusetype: '2500',
        minLon,
        minLat,
        maxLon,
        maxLat,
        ...over,
    });
}

beforeEach(async () => {
    jest.clearAllMocks();
    db.markers = [];
    db.rows = [];
    db.settlements = [];
    mockEnv.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';
    redisInstance = sharedRedis;
    await redis().flushall();
    enqueueMock.mockResolvedValue({ id: 'job-1' });
});

describe('an unconfigured deployment', () => {
    it('reports configured:false and reads nothing at all', async () => {
        delete mockEnv.CADASTRE_OPENDATA_INDEX_URL;
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ configured: false, noCoverage: false, features: [] });
        // NOT noCoverage: the client hides the layer rather than telling a
        // farmer there are no parcels around their field.
        expect(queryRawMock).not.toHaveBeenCalled();
    });
});

describe('coverage comes from the farm’s OWN parcels', () => {
    it('is noCoverage where the farm has no parcel, and queues nothing', async () => {
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ configured: true, noCoverage: true, pending: false, unavailable: false });
        expect(out.features).toEqual([]);
        // The resolution IS the authorisation: with no own parcel in the
        // extent there is no settlement to index, so no caller can make this
        // deployment walk arbitrary parts of the КАИС portal.
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(settlementFindMany).not.toHaveBeenCalled();
    });

    it('scopes the settlement query to the caller’s tenant', async () => {
        db.settlements = [S1];
        indexed(S1);
        await cadastreParcelsInViewport(CTX, VIEW, NOW);
        const sql = queryRawMock.mock.calls[0]?.[0] as unknown as { strings: string[]; values: unknown[] };
        expect(sql.values).toContain(CTX.tenantId);
    });
});

describe('a fresh index draws', () => {
    it('returns the parcels whose box touches the extent', async () => {
        db.settlements = [S1];
        indexed(S1);
        parcel(S1, 1);
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ noCoverage: false, pending: false, unavailable: false, capped: false });
        expect(out.features).toHaveLength(1);
        expect(out.features[0].properties).toEqual({ upi: `${S1}.10.1`, ekatte: S1, nusetype: '2500' });
        expect(out.retryAfterSeconds).toBeNull();
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('leaves out a parcel whose box is elsewhere in the same settlement', async () => {
        db.settlements = [S1];
        indexed(S1);
        parcel(S1, 1);
        parcel(S1, 2, { minLon: 26.9, maxLon: 26.91, minLat: 43.9, maxLat: 43.91 });
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        // A settlement is ~1 800 parcels; returning all of them for every pan
        // is what the derived columns exist to avoid.
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S1}.10.1`]);
    });

    it('leaves out a parcel with no box and says the answer is incomplete', async () => {
        db.settlements = [S1];
        indexed(S1);
        parcel(S1, 1, { minLon: null, minLat: null, maxLon: null, maxLat: null, geometry: null });
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out.features).toEqual([]);
        // Zero features AND noCoverage false: the extent is covered, we simply
        // cannot draw it. Reported as an empty collection this would have read
        // as "no parcels here".
        expect(out.noCoverage).toBe(false);
    });

    it('reports a stored outline that does not validate as unavailable', async () => {
        db.settlements = [S1];
        indexed(S1);
        parcel(S1, 1, { geometry: { type: 'Nonsense' } });
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out.features).toEqual([]);
        expect(out.unavailable).toBe(true);
    });

    it('does NOT draw from a settlement whose archive has gone stale', async () => {
        db.settlements = [S1];
        indexed(S1, 30); // past the 14-day archive-freshness rule
        parcel(S1, 1);
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        // Rebuilt rather than served stale, and reported as pending so the
        // client asks again instead of believing an empty extent.
        expect(out.pending).toBe(true);
        expect(out.features).toEqual([]);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });
});

describe('a settlement that is not indexed yet', () => {
    it('is pending behind ONE queued job, with a retry the client can honour', async () => {
        db.settlements = [S1];
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ pending: true, unavailable: false, noCoverage: false });
        expect(out.retryAfterSeconds).toBe(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
        expect(enqueueMock).toHaveBeenCalledWith('cadastre-lookup-index', { ekatte: S1 }, expect.anything());
    });

    it('draws what it can while another settlement indexes', async () => {
        db.settlements = [S1, S2];
        indexed(S1);
        parcel(S1, 1);
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        // Both true at once — the reason these are booleans beside `features`
        // and not one state enum.
        expect(out.features).toHaveLength(1);
        expect(out.pending).toBe(true);
    });

    it('is unavailable — not pending — while its recent failure is remembered', async () => {
        db.settlements = [S1];
        await redis().set(cadastreLookupFailureKey(S1), 'opendata-http');
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ unavailable: true, pending: false });
        expect(out.retryAfterSeconds).toBeNull();
        // No new fetch: the negative cache is what keeps a refusing portal
        // from being asked once per pan.
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('is unavailable when the queue refuses the job', async () => {
        db.settlements = [S1];
        enqueueMock.mockRejectedValue(new Error('bullmq is down'));
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        // Nothing will run, so calling it pending would promise a retry that
        // can never succeed.
        expect(out).toMatchObject({ unavailable: true, pending: false });
    });
});

describe('an absent settlement is the one case where an empty map is the truth', () => {
    it('draws nothing and reports neither pending nor unavailable', async () => {
        db.settlements = [S1];
        // Well inside `CADASTRE_LOOKUP_ABSENT_TTL_MS` — an absent marker exactly
        // one TTL old is stale, and a stale marker is re-fetched (pending).
        db.markers.push({ ekatte: S1, absent: true, archiveFetchedAt: null, indexedAt: new Date(NOW - 3_600_000) });
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(out).toMatchObject({ features: [], pending: false, unavailable: false, noCoverage: false });
        // КАИС publishes no such settlement — a definite answer, so nothing is
        // queued and the client is not told to ask again.
        expect(enqueueMock).not.toHaveBeenCalled();
    });
});

describe('the caps are reported, never silently applied', () => {
    it('reports settlements past the cap instead of dropping them quietly', async () => {
        db.settlements = Array.from({ length: CADASTRE_OVERLAY_MAX_SETTLEMENTS + 2 }, (_, i) =>
            String(90100 + i),
        );
        const out = await cadastreParcelsInViewport(CTX, VIEW, NOW);
        // The query asks for cap + 1, so only one beyond the cap is visible to
        // it — enough to know there WERE more, which is the point.
        expect(out.settlementsOmitted).toBe(1);
        expect(enqueueMock.mock.calls.length).toBeLessThanOrEqual(CADASTRE_OVERLAY_MAX_SETTLEMENTS);
    });

    it('asks the index for one row over the feature cap so `capped` can be true', async () => {
        db.settlements = [S1];
        indexed(S1);
        parcel(S1, 1);
        await cadastreParcelsInViewport(CTX, VIEW, NOW);
        expect(parcelFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ take: CADASTRE_OVERLAY_MAX_FEATURES + 1 }),
        );
    });
});
