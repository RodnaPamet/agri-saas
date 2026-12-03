/**
 * The `cadastre-lookup-index` job (#3307) — one settlement's КАИС archive into
 * the lookup index, on SYNTHETIC fixture archives.
 *
 * Every archive here is built by `tests/helpers/shapefile-fixture.ts`: made-up
 * outlines, ЕКАТТЕ codes that exist only in this file, an identifier column
 * and a `usecode` column (the land-use column a real «поземлени имоти» archive
 * carries — measured, see `lookup-index.ts`). No real parcel or person.
 *
 * What is pinned: the archive comes through the IMPORT's resolve (cache-first,
 * and the import's client and cache writes when it must fetch); only this
 * settlement's valid ids are indexed, with `usecode` as `nusetype`; the
 * reprojection is the import's PostGIS fragment, `.prj`-first and probe as the
 * fallback; the index and its marker are replaced in one transaction; an
 * absent settlement is a marker, every other failure is the negative cache;
 * and the in-flight claim is released whatever happens.
 *
 * PostGIS itself is mocked here — `$queryRaw` answers for it — so this proves
 * the job's decisions, not the transform. The transform runs for real in
 * `tests/integration/cadastre-lookup-index.test.ts`.
 */
import { Readable } from 'node:stream';

const mockEnv: { CADASTRE_OPENDATA_INDEX_URL?: string } = {};
jest.mock('@/env', () => ({
    get env() {
        return mockEnv;
    },
}));

const archiveFindUnique = jest.fn();
const archiveUpsert = jest.fn();
const queryRaw = jest.fn();
const transaction = jest.fn();
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreArchive: {
            findUnique: (a: unknown) => archiveFindUnique(a),
            upsert: (a: unknown) => archiveUpsert(a),
        },
        cadastreLookupParcel: {
            deleteMany: (args: unknown) => ({ op: 'parcel.deleteMany', args }),
            createMany: (args: unknown) => ({ op: 'parcel.createMany', args }),
        },
        cadastreLookupSettlement: {
            upsert: (args: unknown) => ({ op: 'settlement.upsert', args }),
        },
        $queryRaw: (sql: unknown) => queryRaw(sql),
        $transaction: (ops: unknown) => transaction(ops),
    },
}));

const storageWrite = jest.fn();
let storedArchive: Buffer | null = null;
jest.mock('@/lib/storage', () => ({
    getStorageProvider: () => ({
        readStream: () => Readable.from(storedArchive ? [storedArchive] : []),
        write: (key: string, buf: Buffer) => storageWrite(key, buf),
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

const probeSourceSrid = jest.fn();
jest.mock('@/app-layer/repositories/ParcelRepository', () => ({
    ParcelRepository: { probeSourceSrid: (...a: unknown[]) => probeSourceSrid(...a) },
}));

let redisInstance: unknown = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import RedisMock from 'ioredis-mock';
import { Prisma } from '@prisma/client';
import { runCadastreLookupIndex } from '@/app-layer/jobs/cadastre-lookup-index';
import { CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import { CADASTRE_LOOKUP_FAILURE_TTL_SECONDS } from '@/lib/cadastre/lookup-index';
import { CADASTRE_LOOKUP_IN_FLIGHT_KEY, cadastreLookupFailureKey } from '@/lib/cadastre/lookup-state';
import { logger } from '@/lib/observability/logger';
import { buildCadastreShapefileZip, PRJ_WKT_7801 } from '../helpers/shapefile-fixture';

type Redis = import('ioredis').default;
const sharedRedis = new RedisMock();
const redis = () => redisInstance as Redis;
afterAll(() => sharedRedis.disconnect());

const EK = '90001';
const OTHER = '90002';

/** A small square in degrees (WGS84) — or in metres when `metres`. */
function square(dx: number, metres = false): Array<[number, number]> {
    if (metres) {
        const x = 400_000 + dx * 1000, y = 4_700_000;
        return [[x, y], [x + 100, y], [x + 100, y + 100], [x, y + 100], [x, y]];
    }
    const lon = 25.5 + dx, lat = 42.7;
    return [[lon, lat], [lon + 0.002, lat], [lon + 0.002, lat + 0.0018], [lon, lat + 0.0018], [lon, lat]];
}

interface Feature {
    cadnum: string;
    usecode?: string;
    dx?: number;
}
function archive(features: Feature[], opts: { prj?: boolean; metres?: boolean } = {}) {
    return buildCadastreShapefileZip({
        features: features.map((f, i) => ({
            ring: square(f.dx ?? i * 0.01, opts.metres),
            cadnum: f.cadnum,
            extra: { usecode: f.usecode ?? '' },
        })),
        prjWkt: opts.prj ? PRJ_WKT_7801 : undefined,
        extraFields: [{ name: 'usecode', length: 6 }],
    });
}

/** What the mocked PostGIS answers for one outline; `null` = nothing usable. */
let reproject: (geometry: { type: string; coordinates: unknown }) => unknown = (g) => g;
const WGS84_OUT = {
    type: 'MultiPolygon',
    coordinates: [[[[23.1, 42.1], [23.101, 42.1], [23.101, 42.101], [23.1, 42.101], [23.1, 42.1]]]],
};

function sqlText(sql: Prisma.Sql): string {
    return sql.strings.join('?');
}

const FRESH = new Date(Date.now() - 2 * 86_400_000);

beforeEach(async () => {
    jest.clearAllMocks();
    mockEnv.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';
    redisInstance = sharedRedis;
    await redis().flushall();
    storedArchive = null;
    reproject = (g) => g;
    archiveFindUnique.mockReset().mockResolvedValue(null);
    archiveUpsert.mockReset().mockResolvedValue({});
    storageWrite.mockReset().mockResolvedValue({ sizeBytes: 123 });
    fetchArchive.mockReset();
    probeSourceSrid.mockReset();
    transaction.mockReset().mockResolvedValue([]);
    queryRaw.mockReset().mockImplementation(async (sql: Prisma.Sql) => {
        // The batch: one bound GeoJSON value per outline, in order.
        const geometries = sql.values.filter((v): v is string => typeof v === 'string' && v.startsWith('{'));
        return geometries.map((json, i) => {
            const out = reproject(JSON.parse(json));
            return { i, geojson: out === null ? null : JSON.stringify(out) };
        });
    });
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

/** A cached archive the import fetched two days ago. */
async function cached(features: Feature[], opts?: { prj?: boolean; metres?: boolean }) {
    storedArchive = await archive(features, opts);
    archiveFindUnique.mockResolvedValue({ ekatte: EK, storageKey: 'cadastre-opendata/k.zip', fetchedAt: FRESH });
}

function ops(): Array<{ op: string; args: Record<string, unknown> }> {
    expect(transaction).toHaveBeenCalledTimes(1);
    return transaction.mock.calls[0][0];
}

async function claimed() {
    await redis().zadd(CADASTRE_LOOKUP_IN_FLIGHT_KEY, Date.now(), EK);
}

describe('indexes a settlement', () => {
    it('from the archive the import already holds — no portal traffic — keeping only this settlement\'s ids', async () => {
        await cached([
            { cadnum: `${EK}.10.1`, usecode: '2500' },
            { cadnum: `${EK}.10.2` },
            { cadnum: `${OTHER}.1.1`, usecode: '2500' }, // another settlement's prefix
            { cadnum: `${EK}.10.3.1` }, // four parts: a building, never a lookup id
        ]);
        await claimed();
        await redis().set(cadastreLookupFailureKey(EK), 'opendata-http');

        const result = await runCadastreLookupIndex({ ekatte: EK });

        expect(result).toMatchObject({ ekatte: EK, outcome: 'indexed', parcels: 2, unusable: 0, skipped: 2, archiveCached: true });
        expect(fetchArchive).not.toHaveBeenCalled();

        const [del, create, marker] = ops();
        expect(del).toEqual({ op: 'parcel.deleteMany', args: { where: { ekatte: EK } } });
        expect(create.op).toBe('parcel.createMany');
        expect(create.args.data).toEqual([
            { cadastralId: `${EK}.10.1`, ekatte: EK, geometry: expect.objectContaining({ type: 'MultiPolygon' }), nusetype: '2500' },
            { cadastralId: `${EK}.10.2`, ekatte: EK, geometry: expect.objectContaining({ type: 'MultiPolygon' }), nusetype: null },
        ]);
        expect(marker.op).toBe('settlement.upsert');
        expect(marker.args).toMatchObject({
            where: { ekatte: EK },
            create: { ekatte: EK, archiveFetchedAt: FRESH, absent: false, parcelCount: 2 },
            update: { archiveFetchedAt: FRESH, absent: false, parcelCount: 2 },
        });

        // Claim released, failure forgotten.
        expect(await redis().zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual([]);
        expect(await redis().get(cadastreLookupFailureKey(EK))).toBeNull();
    });

    it('fetches through the import\'s client when nothing fresh is cached, and caches the archive the import\'s way', async () => {
        const zip = await archive([{ cadnum: `${EK}.1.1`, usecode: '2830' }]);
        fetchArchive.mockResolvedValue({
            ekatte: EK,
            buffer: zip,
            sourcePath: 'oblast/obshtina/settlement/поземлени имоти.zip',
            sourceDate: '2026-11-14T20:01:10Z',
            sizeBytes: zip.byteLength,
        });

        const result = await runCadastreLookupIndex({ ekatte: EK });

        expect(result).toMatchObject({ outcome: 'indexed', parcels: 1, archiveCached: false });
        expect(fetchArchive).toHaveBeenCalledWith(EK);
        expect(storageWrite).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^cadastre-opendata/${EK}/.+\\.zip$`)), zip);
        expect(archiveUpsert).toHaveBeenCalledTimes(1);
        const archiveFetchedAt = archiveUpsert.mock.calls[0][0].create.fetchedAt;
        // The index is as fresh as the archive it was built from.
        expect(ops()[2].args.create).toMatchObject({ archiveFetchedAt });
        expect(ops()[1].args.data).toEqual([expect.objectContaining({ nusetype: '2830' })]);
    });

    it('reprojects with the import\'s fragment: a КС2005 .prj means ST_Transform from 7801', async () => {
        await cached([{ cadnum: `${EK}.1.1` }], { prj: true });
        reproject = () => WGS84_OUT;
        await runCadastreLookupIndex({ ekatte: EK });
        const text = sqlText(queryRaw.mock.calls[0][0]);
        expect(text).toContain('ST_Transform');
        expect(text).toContain('7801');
        expect(text).toContain('ST_AsGeoJSON');
        expect(ops()[1].args.data).toEqual([expect.objectContaining({ geometry: WGS84_OUT })]);
        expect(probeSourceSrid).not.toHaveBeenCalled();
    });

    it('no .prj and projected metres: the import\'s PostGIS probe decides the CRS', async () => {
        await cached([{ cadnum: `${EK}.1.1` }], { metres: true });
        probeSourceSrid.mockResolvedValue(32635);
        reproject = () => WGS84_OUT;
        await runCadastreLookupIndex({ ekatte: EK });
        expect(probeSourceSrid).toHaveBeenCalledTimes(1);
        expect(sqlText(queryRaw.mock.calls[0][0])).toContain('32635');
    });

    it('WGS84 already (no .prj, degrees): repaired, not transformed', async () => {
        await cached([{ cadnum: `${EK}.1.1` }]);
        await runCadastreLookupIndex({ ekatte: EK });
        expect(sqlText(queryRaw.mock.calls[0][0])).not.toContain('ST_Transform');
        expect(probeSourceSrid).not.toHaveBeenCalled();
    });

    it('reprojects in batches, and keeps every row with its own id', async () => {
        const many = Array.from({ length: 450 }, (_, i) => ({ cadnum: `${EK}.7.${i + 1}`, dx: (i % 30) * 0.003 }));
        await cached(many);
        const result = await runCadastreLookupIndex({ ekatte: EK });
        expect(result.parcels).toBe(450);
        expect(queryRaw).toHaveBeenCalledTimes(3); // 200 + 200 + 50
        const rows = ops()[1].args.data as Array<{ cadastralId: string }>;
        expect(rows.map((r) => r.cadastralId)).toEqual(many.map((m) => m.cadnum));
    });

    it('an outline PostGIS cannot make usable is stored WITHOUT geometry — the lookup says unavailable, not notFound', async () => {
        await cached([{ cadnum: `${EK}.1.1` }, { cadnum: `${EK}.1.2` }]);
        reproject = (g) => (JSON.stringify(g).includes('25.51') ? null : g);
        const result = await runCadastreLookupIndex({ ekatte: EK });
        expect(result).toMatchObject({ parcels: 2, unusable: 1 });
        const rows = ops()[1].args.data as Array<{ cadastralId: string; geometry: unknown }>;
        expect(rows[0].geometry).toEqual(expect.objectContaining({ type: 'MultiPolygon' }));
        expect(rows[1].geometry).toBe(Prisma.DbNull);
    });

    it('an outline that comes back out of the WGS84 range is unusable too', async () => {
        await cached([{ cadnum: `${EK}.1.1` }]);
        reproject = () => ({ type: 'MultiPolygon', coordinates: [[[[400000, 4700000], [400100, 4700000], [400100, 4700100], [400000, 4700000]]]] });
        expect(await runCadastreLookupIndex({ ekatte: EK })).toMatchObject({ unusable: 1 });
    });
});

describe('a settlement КАИС does not publish', () => {
    it('is an ABSENT marker — a definite answer, not a failure', async () => {
        fetchArchive.mockRejectedValue(new CadastreOpenDataError(`ЕКАТТЕ ${EK} not found in the КАИС index`, 'not_found'));
        await claimed();
        await redis().set(cadastreLookupFailureKey(EK), 'opendata-http');

        const result = await runCadastreLookupIndex({ ekatte: EK });

        expect(result).toMatchObject({ outcome: 'absent', parcels: 0, archiveCached: null });
        const [del, marker] = ops();
        expect(del).toEqual({ op: 'parcel.deleteMany', args: { where: { ekatte: EK } } });
        expect(marker.args.create).toMatchObject({ ekatte: EK, absent: true, archiveFetchedAt: null, parcelCount: 0 });
        expect(await redis().get(cadastreLookupFailureKey(EK))).toBeNull();
        expect(await redis().zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual([]);
        // At WARN: a portal whose folder names changed would make every
        // settlement absent, and the log is the only place that would show.
        expect(logger.warn).toHaveBeenCalledWith('cadastre.lookup_index_absent', expect.objectContaining({ ekatte: EK }));
    });
});

describe('a failure is the negative cache — never an index that says "not found"', () => {
    async function expectFailure(reason: string) {
        await claimed();
        await expect(runCadastreLookupIndex({ ekatte: EK })).rejects.toThrow();
        expect(transaction).not.toHaveBeenCalled();
        expect(await redis().get(cadastreLookupFailureKey(EK))).toBe(reason);
        const ttl = await redis().ttl(cadastreLookupFailureKey(EK));
        expect(ttl).toBeGreaterThan(CADASTRE_LOOKUP_FAILURE_TTL_SECONDS - 5);
        expect(ttl).toBeLessThanOrEqual(CADASTRE_LOOKUP_FAILURE_TTL_SECONDS);
        // The claim is released even though the job failed.
        expect(await redis().zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith('cadastre.lookup_index_failed', expect.objectContaining({ ekatte: EK, reason }));
    }

    it.each([
        ['http', 'opendata-http'],
        ['protocol', 'opendata-protocol'],
        ['too_large', 'opendata-too_large'],
        ['walk_budget', 'opendata-walk_budget'],
    ] as const)('the portal fails with %s', async (code, reason) => {
        fetchArchive.mockRejectedValue(new CadastreOpenDataError('portal says no', code));
        await expectFailure(reason);
    });

    it('a network error or timeout from the portal', async () => {
        fetchArchive.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        await expectFailure('internal');
    });

    it('an archive that cannot be parsed', async () => {
        storedArchive = Buffer.from('this is not a zip');
        archiveFindUnique.mockResolvedValue({ ekatte: EK, storageKey: 'k', fetchedAt: FRESH });
        await expectFailure('archive-unreadable');
    });

    it('an archive with no parcel of this settlement — a reading problem, not an empty settlement', async () => {
        await cached([{ cadnum: `${OTHER}.1.1` }, { cadnum: '' }]);
        await expectFailure('archive-empty');
    });

    it('projected metres whose CRS the probe cannot resolve', async () => {
        await cached([{ cadnum: `${EK}.1.1` }], { metres: true });
        probeSourceSrid.mockResolvedValue(null);
        await expectFailure('source-crs-unresolved');
    });

    it('КАИС OpenData not configured on the worker', async () => {
        delete mockEnv.CADASTRE_OPENDATA_INDEX_URL;
        await expectFailure('not-configured');
        expect(fetchArchive).not.toHaveBeenCalled();
    });

    it('a payload that is not a five-digit ЕКАТТЕ is refused before anything is read', async () => {
        await expect(runCadastreLookupIndex({ ekatte: '9001' })).rejects.toThrow(/ЕКАТТЕ/);
        await expect(runCadastreLookupIndex({ ekatte: "90001'" })).rejects.toThrow();
        expect(archiveFindUnique).not.toHaveBeenCalled();
        expect(await redis().keys('*')).toEqual([]);
    });
});
