/**
 * Cadastre lookup by identifier on КАИС OpenData (#3307) — the usecase.
 *
 * What an id's settlement decides: a fresh index answers (found / notFound,
 * an unusable outline is unavailable), an absent settlement is notFound, a
 * recently failed one is unavailable without a new fetch, and anything else is
 * pending behind ONE queued job — at most three new ones per request and in
 * flight across the deployment, deduplicated by ЕКАТТЕ.
 *
 * The in-flight bound and the de-duplication run the REAL Lua claim script, on
 * `ioredis-mock` (which executes Lua): a mocked `claim` would assert that the
 * usecase calls it, not that two lookups cannot both start a settlement. The
 * two index tables are an in-memory fake that honours `in`, `take` and
 * `orderBy` the way the usecase uses them. All ЕКАТТЕ values are made up for
 * the test and no real parcel or person is in any fixture.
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
}
const db = { markers: [] as FakeMarker[], rows: [] as FakeRow[] };
const settlementFindMany = jest.fn(async (args: { where: { ekatte: { in: string[] } }; take: number }) =>
    db.markers.filter((m) => args.where.ekatte.in.includes(m.ekatte)).slice(0, args.take),
);
const parcelFindMany = jest.fn(async (args: { where: { cadastralId: { in: string[] } }; take: number }) =>
    db.rows
        .filter((r) => args.where.cadastralId.in.includes(r.cadastralId))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, args.take)
        .map(({ cadastralId, geometry, nusetype }) => ({ cadastralId, geometry, nusetype })),
);
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreLookupSettlement: { findMany: (a: never) => settlementFindMany(a) },
        cadastreLookupParcel: { findMany: (a: never) => parcelFindMany(a) },
    },
}));

const enqueueMock = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...args: unknown[]) => enqueueMock(...args),
}));

let redisInstance: unknown = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import RedisMock from 'ioredis-mock';
import { lookupCadastreParcels } from '@/app-layer/usecases/cadastre-lookup';
import { parseLookupIds, type CadastreIdentifier } from '@/lib/geo/cadastre-parcel-lookup';
import {
    CADASTRE_LOOKUP_CLAIM_STALE_MS,
    CADASTRE_LOOKUP_FAILURE_TTL_SECONDS,
    CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT,
    CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST,
} from '@/lib/cadastre/lookup-index';
import {
    CADASTRE_LOOKUP_IN_FLIGHT_KEY,
    cadastreLookupFailureKey,
    claimSettlementFetch,
} from '@/lib/cadastre/lookup-state';
import { CadastreLookupResponseSchema } from '@/lib/dto/cadastre-lookup.dto';
import { logger } from '@/lib/observability/logger';
import { makeRequestContext } from '../helpers/make-context';

type Redis = import('ioredis').default;
const redis = () => redisInstance as Redis;

const CTX = makeRequestContext('EDITOR');
const NOW = Date.parse('2026-12-03T12:00:00Z');
const DAY = 86_400_000;

// Settlement codes that exist only in this test.
const S1 = '90001';
const S2 = '90002';

const MULTI = {
    type: 'MultiPolygon',
    coordinates: [[[[25.5, 42.7], [25.502, 42.7], [25.502, 42.7018], [25.5, 42.7018], [25.5, 42.7]]]],
};

function ids(...values: string[]): CadastreIdentifier[] {
    const parsed = parseLookupIds(values);
    expect(parsed.invalid).toEqual([]);
    return parsed.valid;
}

function indexed(ekatte: string, fetchedDaysAgo = 1) {
    db.markers.push({
        ekatte,
        absent: false,
        archiveFetchedAt: new Date(NOW - fetchedDaysAgo * DAY),
        indexedAt: new Date(NOW - fetchedDaysAgo * DAY),
    });
}

let rowSeq = 0;
function row(cadastralId: string, geometry: unknown = MULTI, nusetype: string | null = '2500') {
    rowSeq++;
    db.rows.push({
        id: `row-${String(rowSeq).padStart(4, '0')}`,
        cadastralId,
        ekatte: cadastralId.slice(0, 5),
        geometry,
        nusetype,
    });
}

const lookup = (...values: string[]) => lookupCadastreParcels(CTX, ids(...values), NOW);

const sharedRedis = new RedisMock();
afterAll(() => sharedRedis.disconnect());

let warn: jest.SpyInstance;
let info: jest.SpyInstance;

beforeEach(async () => {
    jest.clearAllMocks();
    db.markers = [];
    db.rows = [];
    rowSeq = 0;
    mockEnv.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';
    // ONE client for the file (a fresh one per test leaks listeners); its
    // store is emptied instead.
    redisInstance = sharedRedis;
    await redis().flushall();
    enqueueMock.mockReset();
    enqueueMock.mockResolvedValue({ id: 'job-1' });
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
    warn.mockRestore();
    info.mockRestore();
});

async function inFlight(): Promise<string[]> {
    return redis().zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1);
}

describe('configured', () => {
    it('is false without CADASTRE_OPENDATA_INDEX_URL, and nothing is read or queued', async () => {
        delete mockEnv.CADASTRE_OPENDATA_INDEX_URL;
        expect(await lookup(`${S1}.1.1`)).toEqual({
            configured: false,
            unavailable: false,
            features: [],
            notFound: [],
            pending: [],
        });
        expect(settlementFindMany).not.toHaveBeenCalled();
        expect(enqueueMock).not.toHaveBeenCalled();
    });
});

describe('a settlement with a fresh index — answered now', () => {
    it('finds, reports the rest notFound, and keeps request order', async () => {
        indexed(S1);
        row(`${S1}.10.2`, MULTI, '2500');
        row(`${S1}.10.1`, MULTI, null);

        const out = await lookup(`${S1}.10.1`, `${S1}.10.9`, `${S1}.10.2`);
        expect(out.unavailable).toBe(false);
        expect(out.pending).toEqual([]);
        expect(out.notFound).toEqual([`${S1}.10.9`]);
        expect(out.features).toEqual([
            { type: 'Feature', geometry: MULTI, properties: { upi: `${S1}.10.1`, ekatte: S1, nusetype: null } },
            { type: 'Feature', geometry: MULTI, properties: { upi: `${S1}.10.2`, ekatte: S1, nusetype: '2500' } },
        ]);
        // Answered from the index: no claim, no job.
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(await inFlight()).toEqual([]);
    });

    it('matches by EXACT normalised id — the query carries the ids and nothing else', async () => {
        indexed(S1);
        row(`${S1}.10.10`);
        row(`${S1}.10.1`);
        const out = await lookup(` ${S1} . 10 . 1 `);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S1}.10.1`]);
        expect(parcelFindMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { cadastralId: { in: [`${S1}.10.1`] } } }),
        );
        // `…10.1` is not a prefix match for `…10.10`, or the other way round.
        expect((await lookup(`${S1}.10.100`)).notFound).toEqual([`${S1}.10.100`]);
    });

    it('sends every row of an id the archive holds more than once', async () => {
        indexed(S1);
        row(`${S1}.10.1`);
        row(`${S1}.10.1`, { ...MULTI, coordinates: [[[[25.6, 42.7], [25.61, 42.7], [25.61, 42.71], [25.6, 42.7]]]] });
        expect((await lookup(`${S1}.10.1`)).features).toHaveLength(2);
    });

    it('an unusable stored outline is UNAVAILABLE, never notFound — the archive has the parcel', async () => {
        indexed(S1);
        row(`${S1}.10.1`, null);
        row(`${S1}.10.2`, { type: 'MultiPolygon', coordinates: [[[[321000, 4720000], [321000, 4720100], [321100, 4720100], [321000, 4720000]]]] });
        row(`${S1}.10.3`);
        const out = await lookup(`${S1}.10.1`, `${S1}.10.2`, `${S1}.10.3`);
        expect(out.unavailable).toBe(true);
        expect(out.notFound).toEqual([]);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S1}.10.3`]);
        expect(warn).toHaveBeenCalledWith(
            'cadastre.lookup_unavailable',
            expect.objectContaining({ ids: 2, reasons: { 'unusable-geometry': 2 } }),
        );
    });

    it('half an answer for one id is no answer: one good row and one bad is unavailable', async () => {
        indexed(S1);
        row(`${S1}.10.1`);
        row(`${S1}.10.1`, null);
        const out = await lookup(`${S1}.10.1`);
        expect(out).toMatchObject({ unavailable: true, features: [], notFound: [] });
    });

    it('a capped read is not trusted — every indexed id is unavailable', async () => {
        indexed(S1);
        // 200 rows for one id reaches MAX_INDEX_ROWS: whatever came after is unseen.
        for (let i = 0; i < 200; i++) row(`${S1}.10.1`);
        const out = await lookup(`${S1}.10.1`, `${S1}.10.2`);
        expect(out).toMatchObject({ unavailable: true, features: [], notFound: [] });
    });

    it('an ABSENT settlement (КАИС publishes none) is notFound for a day, without a fetch', async () => {
        db.markers.push({ ekatte: S1, absent: true, archiveFetchedAt: null, indexedAt: new Date(NOW - DAY / 2) });
        expect(await lookup(`${S1}.1.1`, `${S1}.1.2`)).toMatchObject({
            unavailable: false,
            notFound: [`${S1}.1.1`, `${S1}.1.2`],
            pending: [],
        });
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(parcelFindMany).not.toHaveBeenCalled();
    });
});

describe('a settlement without a fresh index — pending, ONE job', () => {
    it('queues one job keyed by ЕКАТТЕ and reports the ids pending', async () => {
        const out = await lookup(`${S1}.1.1`, `${S1}.2.2`);
        expect(out).toEqual({
            configured: true,
            unavailable: false,
            features: [],
            notFound: [],
            pending: [`${S1}.1.1`, `${S1}.2.2`],
        });
        expect(enqueueMock).toHaveBeenCalledTimes(1);
        expect(enqueueMock).toHaveBeenCalledWith(
            'cadastre-lookup-index',
            { ekatte: S1 },
            { deduplication: { id: `cadastre-lookup-index-${S1}` } },
        );
        expect(await inFlight()).toEqual([S1]);
    });

    it('an index older than the import\'s 14-day window is refetched, not served', async () => {
        indexed(S1, 15);
        row(`${S1}.1.1`);
        const out = await lookup(`${S1}.1.1`);
        expect(out.pending).toEqual([`${S1}.1.1`]);
        expect(out.features).toEqual([]);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    it('an absent verdict older than a day is checked again', async () => {
        db.markers.push({ ekatte: S1, absent: true, archiveFetchedAt: null, indexedAt: new Date(NOW - DAY - 1) });
        expect((await lookup(`${S1}.1.1`)).pending).toEqual([`${S1}.1.1`]);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    it('concurrent lookups of one settlement queue ONE job between them', async () => {
        const [a, b, c] = await Promise.all([lookup(`${S1}.1.1`), lookup(`${S1}.1.2`), lookup(`${S1}.1.1`, `${S1}.1.3`)]);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
        for (const out of [a, b, c]) {
            expect(out.unavailable).toBe(false);
            expect(out.pending.length).toBeGreaterThan(0);
        }
        // A later lookup, while the job is still in flight, queues nothing either.
        await lookup(`${S1}.1.4`);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    it('answers what it can and leaves the rest pending in ONE response', async () => {
        indexed(S1);
        row(`${S1}.1.1`);
        const out = await lookup(`${S2}.5.5`, `${S1}.1.1`, `${S1}.1.9`);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S1}.1.1`]);
        expect(out.notFound).toEqual([`${S1}.1.9`]);
        expect(out.pending).toEqual([`${S2}.5.5`]);
        expect(enqueueMock).toHaveBeenCalledWith('cadastre-lookup-index', { ekatte: S2 }, expect.anything());
    });
});

describe('the work one request — and the deployment — can cause', () => {
    const FIVE = ['90011', '90012', '90013', '90014', '90015'];

    it(`starts at most ${CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST} new settlements per request; the rest wait, unstarted`, async () => {
        expect(CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST).toBe(3);
        const out = await lookup(...FIVE.map((e) => `${e}.1.1`));
        expect(out.pending).toEqual(FIVE.map((e) => `${e}.1.1`));
        expect(out.unavailable).toBe(false);
        expect(enqueueMock).toHaveBeenCalledTimes(3);
        expect(enqueueMock.mock.calls.map((c) => (c[1] as { ekatte: string }).ekatte)).toEqual(FIVE.slice(0, 3));
        expect((await inFlight()).sort()).toEqual(FIVE.slice(0, 3));
    });

    it(`never has more than ${CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT} in flight across requests`, async () => {
        expect(CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT).toBe(3);
        await lookup(...FIVE.slice(0, 3).map((e) => `${e}.1.1`));
        expect(enqueueMock).toHaveBeenCalledTimes(3);

        // Another person, two new settlements: the deployment is at capacity.
        const out = await lookup(`${FIVE[3]}.1.1`, `${FIVE[4]}.1.1`);
        expect(out.pending).toEqual([`${FIVE[3]}.1.1`, `${FIVE[4]}.1.1`]);
        expect(enqueueMock).toHaveBeenCalledTimes(3);

        // A job finishes and releases its claim: the next request starts one more.
        await redis().zrem(CADASTRE_LOOKUP_IN_FLIGHT_KEY, FIVE[0]);
        await lookup(`${FIVE[3]}.1.1`, `${FIVE[4]}.1.1`);
        expect(enqueueMock).toHaveBeenCalledTimes(4);
        expect(enqueueMock.mock.calls[3][1]).toEqual({ ekatte: FIVE[3] });
    });

    it('a claim its job never released stops counting once it is stale', async () => {
        for (const e of FIVE.slice(0, 3)) {
            await redis().zadd(CADASTRE_LOOKUP_IN_FLIGHT_KEY, NOW - CADASTRE_LOOKUP_CLAIM_STALE_MS - 1, e);
        }
        await lookup(`${FIVE[3]}.1.1`);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
        expect(await inFlight()).toEqual([FIVE[3]]);
    });

    it('an at-capacity answer is logged with WHO asked — the slots are global, so starvation must be visible', async () => {
        await lookup(...FIVE.slice(0, 3).map((e) => `${e}.1.1`));
        await lookup(`${FIVE[3]}.1.1`, `${FIVE[4]}.1.1`);
        expect(info).toHaveBeenCalledWith(
            'cadastre.lookup_at_capacity',
            expect.objectContaining({ tenantId: CTX.tenantId, userId: CTX.userId, deferred: 2 }),
        );
        // Control: a request that started what it asked for logs no such line.
        info.mockClear();
        await redis().del(CADASTRE_LOOKUP_IN_FLIGHT_KEY);
        await lookup(`${FIVE[3]}.1.1`);
        expect(info).not.toHaveBeenCalledWith('cadastre.lookup_at_capacity', expect.anything());
    });

    it('the claim itself is atomic: a settlement is claimed once, and capacity is a hard bound', async () => {
        const results = await Promise.all(
            ['90021', '90021', '90022', '90023', '90024', '90025'].map((e) => claimSettlementFetch(e, NOW)),
        );
        expect(results.filter((r) => r === 'claimed')).toHaveLength(3);
        expect(results.filter((r) => r === 'in-flight')).toHaveLength(1);
        expect(results.filter((r) => r === 'at-capacity')).toHaveLength(2);
    });
});

describe('a settlement whose fetch failed recently — the negative cache', () => {
    it('is unavailable, NOT notFound and NOT pending, and is not fetched again', async () => {
        await redis().set(cadastreLookupFailureKey(S1), 'opendata-http', 'EX', CADASTRE_LOOKUP_FAILURE_TTL_SECONDS);
        const out = await lookup(`${S1}.1.1`, `${S1}.1.2`);
        expect(out).toEqual({ configured: true, unavailable: true, features: [], notFound: [], pending: [] });
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(await inFlight()).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
            'cadastre.lookup_unavailable',
            expect.objectContaining({ ids: 2, reasons: { 'recent-failure': 2 } }),
        );
    });

    it('does not hide another settlement\'s answer', async () => {
        await redis().set(cadastreLookupFailureKey(S1), 'opendata-http', 'EX', CADASTRE_LOOKUP_FAILURE_TTL_SECONDS);
        indexed(S2);
        row(`${S2}.1.1`);
        const out = await lookup(`${S1}.1.1`, `${S2}.1.1`, `${S2}.1.2`);
        expect(out.unavailable).toBe(true);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S2}.1.1`]);
        expect(out.notFound).toEqual([`${S2}.1.2`]);
        // S1's id is in none of the lists: that is what unavailable means.
        expect([...out.notFound, ...out.pending]).not.toContain(`${S1}.1.1`);
    });

    it('is fetched again once the window has passed', async () => {
        await redis().set(cadastreLookupFailureKey(S1), 'opendata-http', 'EX', CADASTRE_LOOKUP_FAILURE_TTL_SECONDS);
        await redis().del(cadastreLookupFailureKey(S1)); // the TTL expiring
        expect((await lookup(`${S1}.1.1`)).pending).toEqual([`${S1}.1.1`]);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    it('a failure recorded between the negative-cache read and the claim is caught BY the claim', async () => {
        // The job records its failure before it releases its claim; a request
        // that read "no failure" just before can claim just after. The claim
        // script reads the failure key itself, so no second walk starts.
        await redis().set(cadastreLookupFailureKey(S1), 'opendata-http', 'EX', CADASTRE_LOOKUP_FAILURE_TTL_SECONDS);
        jest.spyOn(sharedRedis, 'mget').mockResolvedValueOnce([null]);
        const out = await lookup(`${S1}.1.1`);
        expect(out).toMatchObject({ unavailable: true, pending: [], notFound: [] });
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(await inFlight()).toEqual([]);
        expect(await claimSettlementFetch(S1, NOW)).toBe('recently-failed');
    });

    it('the window is short — ten minutes', () => {
        expect(CADASTRE_LOOKUP_FAILURE_TTL_SECONDS).toBe(600);
    });
});

describe('when the work cannot be started', () => {
    it('Redis unavailable: ids that need a fetch are unavailable; an indexed settlement still answers', async () => {
        redisInstance = null;
        indexed(S1);
        row(`${S1}.1.1`);
        const out = await lookup(`${S1}.1.1`, `${S2}.1.1`);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${S1}.1.1`]);
        expect(out.pending).toEqual([]);
        expect(out.unavailable).toBe(true);
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('a queue that refuses: unavailable, and the claim is given back', async () => {
        enqueueMock.mockRejectedValue(new Error('READONLY'));
        const out = await lookup(`${S1}.1.1`);
        expect(out).toMatchObject({ unavailable: true, pending: [], notFound: [] });
        expect(await inFlight()).toEqual([]);
        expect(warn).toHaveBeenCalledWith('cadastre.lookup_enqueue_failed', expect.objectContaining({ ekatte: S1 }));
    });
});

describe('an enqueue that does not answer in time', () => {
    it('keeps the claim and reports PENDING — the add may still land, so the job may run', async () => {
        enqueueMock.mockImplementation(() => new Promise(() => undefined)); // never settles
        const out = await lookup(`${S1}.1.1`);
        expect(out).toMatchObject({ unavailable: false, pending: [`${S1}.1.1`], notFound: [] });
        // Not released: a job that lands later still counts against the bound.
        expect(await inFlight()).toEqual([S1]);
        expect(warn).toHaveBeenCalledWith('cadastre.lookup_enqueue_slow', expect.objectContaining({ ekatte: S1 }));
    }, 10_000);
});

describe('the outcome fits the published response', () => {
    it('parses against CadastreParcelLookup once invalid and retryAfterSeconds are added', async () => {
        indexed(S1);
        row(`${S1}.1.1`);
        const out = await lookup(`${S1}.1.1`, `${S1}.1.2`, `${S2}.1.1`);
        const body = { ...out, invalid: [], retryAfterSeconds: out.pending.length > 0 ? 5 : null };
        expect(CadastreLookupResponseSchema.safeParse(body).success).toBe(true);
    });
});
