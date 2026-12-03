/**
 * Cadastre lookup by identifier (#3307) — from a fixture ARCHIVE to an ANSWER,
 * across the seam between the job that writes the index and the usecase that
 * reads it.
 *
 * `cadastre-lookup-index-job.test.ts` mocks the index the job writes, and
 * `cadastre-lookup-usecase.test.ts` hand-builds the index the usecase reads.
 * Each is right about its own half, and each would stay green if the two
 * halves stopped agreeing — a column the job writes that the usecase never
 * reads, a land-use code that is stored and then dropped. So here ONE
 * in-memory index sits between them and the flow runs the way production does:
 *
 *   lookup → pending, ONE job queued (keyed by ЕКАТТЕ) → the "worker" runs that
 *   job's payload → lookup → found / notFound, from the archive's own parcels.
 *
 * The archive is SYNTHETIC — `tests/helpers/shapefile-fixture.ts`, made-up
 * squares, ЕКАТТЕ codes that exist only in this file, the `cadnum` / `usecode`
 * columns a real «поземлени имоти» archive carries. Its outlines are WGS84
 * already, so the import's pipeline repairs rather than transforms them and
 * the mocked PostGIS can answer with what it was given; the transform itself
 * runs for real in `tests/integration/cadastre-lookup-index.test.ts`.
 */
import { Readable } from 'node:stream';

const mockEnv: { CADASTRE_OPENDATA_INDEX_URL?: string } = {};
jest.mock('@/env', () => ({
    get env() {
        return mockEnv;
    },
}));

// ── One in-memory store behind both halves ─────────────────────────

interface ArchiveRow {
    ekatte: string;
    storageKey: string;
    fetchedAt: Date;
}
interface SettlementRow {
    ekatte: string;
    archiveFetchedAt: Date | null;
    absent: boolean;
    parcelCount: number;
    indexedAt: Date;
}
interface ParcelRow {
    id: string;
    cadastralId: string;
    ekatte: string;
    geometry: unknown;
    nusetype: string | null;
}
const store = {
    archives: new Map<string, ArchiveRow>(),
    settlements: new Map<string, SettlementRow>(),
    parcels: [] as ParcelRow[],
    blobs: new Map<string, Buffer>(),
    seq: 0,
};

/**
 * The job builds its writes as Prisma calls and hands them to ONE
 * `$transaction`, so a write here returns a deferred operation that the fake
 * transaction applies in order — and a read returns a promise, as Prisma does.
 */
type Op = () => unknown;
function deferred(apply: Op): Op {
    return apply;
}

jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreArchive: {
            findUnique: async ({ where }: { where: { ekatte: string } }) => store.archives.get(where.ekatte) ?? null,
            upsert: async ({ where, create }: { where: { ekatte: string }; create: ArchiveRow }) => {
                const row = { ekatte: where.ekatte, storageKey: create.storageKey, fetchedAt: create.fetchedAt };
                store.archives.set(where.ekatte, row);
                return row;
            },
        },
        cadastreLookupParcel: {
            deleteMany: ({ where }: { where: { ekatte: string } }) =>
                deferred(() => {
                    store.parcels = store.parcels.filter((p) => p.ekatte !== where.ekatte);
                }),
            createMany: ({ data }: { data: Array<Omit<ParcelRow, 'id'>> }) =>
                deferred(() => {
                    for (const row of data) {
                        store.seq++;
                        store.parcels.push({ id: `p${String(store.seq).padStart(5, '0')}`, ...row });
                    }
                }),
            findMany: async (args: { where: { cadastralId: { in: string[] } }; take: number }) =>
                store.parcels
                    .filter((p) => args.where.cadastralId.in.includes(p.cadastralId))
                    .sort((a, b) => a.id.localeCompare(b.id))
                    .slice(0, args.take)
                    .map(({ cadastralId, geometry, nusetype }) => ({ cadastralId, geometry, nusetype })),
        },
        cadastreLookupSettlement: {
            upsert: ({ where, create }: { where: { ekatte: string }; create: SettlementRow }) =>
                deferred(() => {
                    store.settlements.set(where.ekatte, { ...create, ekatte: where.ekatte });
                }),
            findMany: async (args: { where: { ekatte: { in: string[] } }; take: number }) =>
                [...store.settlements.values()].filter((s) => args.where.ekatte.in.includes(s.ekatte)).slice(0, args.take),
            findUnique: async ({ where }: { where: { ekatte: string } }) => store.settlements.get(where.ekatte) ?? null,
        },
        // The prune (pruneStaleIndexes): nothing in this store is old enough.
        $executeRaw: async () => 0,
        // The import's reprojection fragment, answered by a stand-in for
        // PostGIS: one row per bound outline, in order. The fixture is WGS84
        // already, so "reprojected" is the outline it was given.
        $queryRaw: async (sql: { values: unknown[] }) =>
            sql.values
                .filter((v): v is string => typeof v === 'string' && v.startsWith('{'))
                .map((geojson, i) => ({ i, geojson })),
        $transaction: async (ops: Op[]) => ops.map((op) => op()),
    },
}));

jest.mock('@/lib/storage', () => ({
    getStorageProvider: () => ({
        readStream: (key: string) => Readable.from(store.blobs.has(key) ? [store.blobs.get(key) as Buffer] : []),
        write: async (key: string, buf: Buffer) => {
            store.blobs.set(key, buf);
            return { sizeBytes: buf.byteLength };
        },
    }),
}));

const fetchArchive = jest.fn();
jest.mock('@/lib/cadastre/opendata-client', () => {
    const actual = jest.requireActual('@/lib/cadastre/opendata-client');
    return {
        ...actual,
        CadastreOpenDataClient: jest.fn().mockImplementation(() => ({ fetchArchive })),
    };
});

// Only the probe is reachable from the job, and a WGS84 archive never needs it.
const probeSourceSrid = jest.fn();
jest.mock('@/app-layer/repositories/ParcelRepository', () => ({
    ParcelRepository: { probeSourceSrid: (...a: unknown[]) => probeSourceSrid(...a) },
}));

/** The queue: what the lookup enqueues is what the "worker" below runs. */
const queued: Array<{ name: string; payload: { ekatte: string }; opts: unknown }> = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: async (name: string, payload: { ekatte: string }, opts: unknown) => {
        queued.push({ name, payload, opts });
        return { id: `job-${queued.length}` };
    },
}));

let redisInstance: unknown = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import RedisMock from 'ioredis-mock';
import { lookupCadastreParcels } from '@/app-layer/usecases/cadastre-lookup';
import { runCadastreLookupIndex } from '@/app-layer/jobs/cadastre-lookup-index';
import { CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import { parseLookupIds } from '@/lib/geo/cadastre-parcel-lookup';
import { CADASTRE_LOOKUP_IN_FLIGHT_KEY } from '@/lib/cadastre/lookup-state';
import { CadastreLookupResponseSchema } from '@/lib/dto/cadastre-lookup.dto';
import { logger } from '@/lib/observability/logger';
import { makeRequestContext } from '../helpers/make-context';
import { buildCadastreShapefileZip } from '../helpers/shapefile-fixture';

type Redis = import('ioredis').default;
const sharedRedis = new RedisMock();
const redis = () => redisInstance as Redis;
afterAll(() => sharedRedis.disconnect());

const CTX = makeRequestContext('EDITOR');

// Settlement codes that exist only in this file.
const EK = '90101';
const OTHER = '90202';

/** A ~150 m square near Sofia, WGS84 — the fixture's own coordinates. */
function square(dx: number): Array<[number, number]> {
    const lon = 23.3 + dx, lat = 42.6;
    return [[lon, lat], [lon + 0.002, lat], [lon + 0.002, lat + 0.0015], [lon, lat + 0.0015], [lon, lat]];
}

async function settlementArchive(): Promise<Buffer> {
    return buildCadastreShapefileZip({
        features: [
            { ring: square(0), cadnum: `${EK}.1.1`, extra: { usecode: '2500' } },
            { ring: square(0.01), cadnum: `${EK}.1.2`, extra: { usecode: '2830' } },
            // Never a lookup answer: a four-part (building) id, and a parcel
            // filed under another settlement's prefix.
            { ring: square(0.02), cadnum: `${EK}.1.2.1`, extra: { usecode: '2500' } },
            { ring: square(0.03), cadnum: `${OTHER}.5.5`, extra: { usecode: '2500' } },
        ],
        extraFields: [{ name: 'usecode', length: 6 }],
    });
}

function ids(...values: string[]) {
    const parsed = parseLookupIds(values);
    expect(parsed.invalid).toEqual([]);
    return parsed.valid;
}

const lookup = (...values: string[]) => lookupCadastreParcels(CTX, ids(...values));

/** The worker: run every queued job once, the way BullMQ would. Failures are the job's to record. */
async function work(): Promise<void> {
    const jobs = queued.splice(0);
    for (const job of jobs) {
        expect(job.name).toBe('cadastre-lookup-index');
        await runCadastreLookupIndex(job.payload).catch(() => undefined);
    }
}

beforeEach(async () => {
    store.archives.clear();
    store.settlements.clear();
    store.parcels = [];
    store.blobs.clear();
    store.seq = 0;
    queued.length = 0;
    mockEnv.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';
    redisInstance = sharedRedis;
    await redis().flushall();
    fetchArchive.mockReset();
    probeSourceSrid.mockReset();
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe('a settlement nobody has asked about yet', () => {
    it('is pending behind ONE job, then answered from its own archive', async () => {
        const zip = await settlementArchive();
        fetchArchive.mockResolvedValue({
            ekatte: EK,
            buffer: zip,
            sourcePath: 'oblast/obshtina/settlement/поземлени имоти.zip',
            sourceDate: '2026-11-20T08:00:00Z',
            sizeBytes: zip.byteLength,
        });

        // 1. The first lookup: nothing is known, so everything is pending and
        //    one fetch is queued, keyed by the ЕКАТТЕ.
        const first = await lookup(`${EK}.1.1`, `${EK}.1.9`);
        expect(first).toEqual({
            configured: true,
            unavailable: false,
            features: [],
            notFound: [],
            pending: [`${EK}.1.1`, `${EK}.1.9`],
        });
        expect(queued).toEqual([
            {
                name: 'cadastre-lookup-index',
                payload: { ekatte: EK },
                opts: { deduplication: { id: `cadastre-lookup-index-${EK}` } },
            },
        ]);

        // 2. Somebody else asks about another parcel there while it is
        //    queued: still pending, and no second fetch.
        expect((await lookup(`${EK}.1.2`)).pending).toEqual([`${EK}.1.2`]);
        expect(queued).toHaveLength(1);

        // 3. The worker runs it: ONE walk of the portal, and the claim is
        //    given back.
        await work();
        expect(fetchArchive).toHaveBeenCalledTimes(1);
        expect(fetchArchive).toHaveBeenCalledWith(EK);
        expect(await redis().zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual([]);

        // 4. Now it answers — from the archive's parcels, not from a guess.
        const answer = await lookup(`${EK}.1.1`, `${EK}.1.9`, `${EK}.1.2`);
        expect(answer.pending).toEqual([]);
        expect(answer.unavailable).toBe(false);
        expect(answer.notFound).toEqual([`${EK}.1.9`]);
        expect(answer.features.map((f) => f.properties)).toEqual([
            { upi: `${EK}.1.1`, ekatte: EK, nusetype: '2500' },
            { upi: `${EK}.1.2`, ekatte: EK, nusetype: '2830' },
        ]);
        // The outline is the one the archive holds for that id.
        expect(answer.features[0].geometry).toEqual({ type: 'MultiPolygon', coordinates: [[square(0)]] });
        expect(answer.features[1].geometry).toEqual({ type: 'MultiPolygon', coordinates: [[square(0.01)]] });

        // Nothing else was queued, and the portal was not asked again.
        expect(queued).toEqual([]);
        expect(fetchArchive).toHaveBeenCalledTimes(1);

        // It fits the published response once the route adds its two fields.
        expect(
            CadastreLookupResponseSchema.safeParse({ ...answer, invalid: [], retryAfterSeconds: null }).success,
        ).toBe(true);
    });

    it('a parcel stored under another settlement\'s prefix is never answered from this archive', async () => {
        const zip = await settlementArchive();
        fetchArchive.mockResolvedValue({ ekatte: EK, buffer: zip, sourcePath: 'x', sourceDate: '2026-11-20T08:00:00Z', sizeBytes: zip.byteLength });
        await lookup(`${EK}.1.1`);
        await work();
        // The index kept this settlement's three-part ids and nothing else.
        expect(store.parcels.map((p) => p.cadastralId)).toEqual([`${EK}.1.1`, `${EK}.1.2`]);

        // `90202.5.5` is a feature of 90101's archive, but 90202 is a
        // different settlement: the index never kept it, and asking for it
        // starts 90202's own fetch rather than reading a stray feature out of
        // a neighbour's archive.
        const out = await lookup(`${OTHER}.5.5`);
        expect(out.pending).toEqual([`${OTHER}.5.5`]);
        expect(out.features).toEqual([]);
        expect(queued.map((j) => j.payload)).toEqual([{ ekatte: OTHER }]);
    });

    it('an archive the import already holds is indexed without walking the portal', async () => {
        // The import fetched this settlement two days ago.
        store.blobs.set('cadastre-opendata/90101/held.zip', await settlementArchive());
        store.archives.set(EK, {
            ekatte: EK,
            storageKey: 'cadastre-opendata/90101/held.zip',
            fetchedAt: new Date(Date.now() - 2 * 86_400_000),
        });

        expect((await lookup(`${EK}.1.2`)).pending).toEqual([`${EK}.1.2`]);
        await work();
        const out = await lookup(`${EK}.1.2`);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${EK}.1.2`]);
        expect(fetchArchive).not.toHaveBeenCalled();
    });
});

describe('a settlement whose fetch fails', () => {
    it('is unavailable — never notFound — and is not fetched again inside the window', async () => {
        fetchArchive.mockRejectedValue(new CadastreOpenDataError('OpenData Read returned 503', 'http'));

        expect((await lookup(`${EK}.1.1`)).pending).toEqual([`${EK}.1.1`]);
        await work();
        expect(fetchArchive).toHaveBeenCalledTimes(1);

        const out = await lookup(`${EK}.1.1`, `${EK}.1.2`);
        expect(out).toEqual({ configured: true, unavailable: true, features: [], notFound: [], pending: [] });
        // The negative cache: no new job, no second walk.
        expect(queued).toEqual([]);
        await work();
        expect(fetchArchive).toHaveBeenCalledTimes(1);
    });
});
