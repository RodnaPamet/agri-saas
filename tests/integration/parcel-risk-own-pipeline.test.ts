/**
 * «Риск» from our own Sentinel-2 pipeline (#3585), against a real PostGIS:
 * the footprint query hands over the parcel in both UTM zones with its nine
 * cells; the analysis reads a synthetic scene placed under a real parcel; and
 * a new scene-selection version REPLACES Earth Engine's stored passes rather
 * than mixing with them — but only when the new read was complete.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { tiledTiff } from '../helpers/tiled-tiff';
import { parcelFootprintsSql } from '@/lib/db/geo';
import type { Sentinel2Scene } from '@/lib/imagery/sentinel2';
import { SCENE_SELECTION_VERSION, type ParcelImageryDeps } from '@/lib/imagery/parcel-indices';
import { analyzeParcelRisk, getParcelRiskHistory } from '@/app-layer/usecases/parcel-risk';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT = `rsk-${TAG}`;

// UTM 35N. The scene's corner is (X0, Y0 + 640); the parcel sits 100 m in,
// 200 × 200 m, so it covers 20 m rows and columns 5–14.
const X0 = 305_000, Y0 = 4_807_800;
const SCENE_TOP = Y0 + 640;
const parcelWkt = `POLYGON((${X0 + 100} ${Y0 + 340}, ${X0 + 300} ${Y0 + 340}, ${X0 + 300} ${Y0 + 540}, ${X0 + 100} ${Y0 + 540}, ${X0 + 100} ${Y0 + 340}))`;

function imagery(dates: string[], opts: { fail?: boolean } = {}): ParcelImageryDeps {
    const files = new Map<string, ReturnType<typeof tiledTiff>>();
    const scenes: Sentinel2Scene[] = dates.map((date) => {
        const band = (name: string, t: ReturnType<typeof tiledTiff>) => { files.set(`${date}/${name}`, t); return `${date}/${name}`; };
        return {
            id: `S2_${date}`, datetime: `${date}T09:20:00Z`, cloudCover: 5, epsg: 32635,
            transform10: [10, 0, X0, 0, -10, SCENE_TOP], transform20: [20, 0, X0, 0, -20, SCENE_TOP],
            red: band('red', tiledTiff({ W: 64, H: 64, tile: 32, bits: 16, predictor: 2, value: () => 500 })),
            // West of the parcel's middle the crop is lusher: NDVI 0.75 against 0.5.
            nir: band('nir', tiledTiff({ W: 64, H: 64, tile: 32, bits: 16, predictor: 2, value: (_r, c) => (c < 20 ? 3500 : 1500) })),
            scl: band('scl', tiledTiff({ W: 32, H: 32, tile: 16, bits: 8, predictor: 1, value: () => 4 })),
            swir16: band('swir', tiledTiff({ W: 32, H: 32, tile: 16, bits: 16, predictor: 2, value: () => 1500 })),
            dnOffset: 0,
        };
    });
    return {
        searchScenes: async () => {
            if (opts.fail) throw new Error('STAC unreachable');
            return scenes;
        },
        fetchRange: (url, s, e) => files.get(url)!.fetchRange(url, s, e),
    };
}

describe('«Риск» own pipeline — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[parcel-risk-own-pipeline] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('«Риск» own pipeline — real PostGIS', () => {
    const READER = makeRequestContext('READER', { tenantId: TENANT });
    let locationId = '';

    async function parcel(): Promise<string> {
        const id = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'field', 4, ST_Multi(ST_Transform(ST_GeomFromText($4, 32635), 4326)), NOW(), NOW())`,
            id, TENANT, locationId, parcelWkt,
        );
        return id;
    }

    /** Earth Engine's record: one pass our rules do not produce, under version 2. */
    async function earthEngineHistory(parcelId: string) {
        await globalPrisma.parcelIndexReading.create({ data: { tenantId: TENANT, parcelId, acquiredOn: new Date('2026-06-02T00:00:00Z'), ndvi: 0.41, ndmi: 0.1 } });
        await globalPrisma.parcel.update({ where: { id: parcelId }, data: { indexReadingsAlgo: 2, indexReadingsFrom: new Date('2026-05-01T00:00:00Z'), indexReadingsThrough: new Date('2026-06-30T00:00:00Z') } });
    }

    const stored = (parcelId: string) => globalPrisma.parcelIndexReading.findMany({ where: { parcelId }, orderBy: { acquiredOn: 'asc' } });

    beforeAll(async () => {
        await globalPrisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
        locationId = (await globalPrisma.location.create({ data: { tenantId: TENANT, name: 'Loc' } })).id;
    });

    afterAll(async () => {
        await globalPrisma.parcelIndexReading.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.location.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.tenant.deleteMany({ where: { id: TENANT } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('the footprint: both UTM zones, nine cells each, the outline back in metres', async () => {
        const id = await parcel();
        const rows = await globalPrisma.$queryRaw<Array<{ epsg: number; geojson: string; cells: unknown[]; west: number }>>(parcelFootprintsSql(TENANT, id));
        expect(rows.map((r) => Number(r.epsg)).sort()).toEqual([32634, 32635]);
        for (const r of rows) expect(r.cells).toHaveLength(9);
        const z35 = rows.find((r) => Number(r.epsg) === 32635)!;
        const ring = (JSON.parse(z35.geojson) as { coordinates: number[][][][] }).coordinates[0]![0]!;
        expect(Math.min(...ring.map((p) => p[0]!))).toBeCloseTo(X0 + 100, 1);
        // Another farm sees no footprint at all.
        expect(await globalPrisma.$queryRaw<unknown[]>(parcelFootprintsSql('someone-else', id))).toEqual([]);
    });

    it('the analysis reads the scene under the parcel', async () => {
        const id = await parcel();
        const r = await analyzeParcelRisk(READER, id, { now: new Date('2026-06-30T10:00:00Z'), imagery: imagery(['2026-06-10', '2026-06-20']) });
        expect(r).toMatchObject({ configured: true, ndvi: 0.625, ndmi: 0.2, acquiredDate: '2026-06-20' });
        expect(r.withinField).toMatchObject({ ndviP10: 0.5, ndviP50: 0.625, ndviP90: 0.75, coverage: 1 });
    });

    it('a complete read under the new version REPLACES Earth Engine\'s passes', async () => {
        const id = await parcel();
        await earthEngineHistory(id);
        const h = await getParcelRiskHistory(READER, id, 60, { now: new Date('2026-06-30T10:00:00Z'), imagery: imagery(['2026-06-10']), skipCache: true });
        expect(h.passes.map((p) => [p.date, p.source])).toEqual([['2026-06-10', 'computed']]);
        expect((await stored(id)).map((r) => r.acquiredOn.toISOString().slice(0, 10))).toEqual(['2026-06-10']);
        const p = await globalPrisma.parcel.findUniqueOrThrow({ where: { id }, select: { indexReadingsAlgo: true } });
        expect(p.indexReadingsAlgo).toBe(SCENE_SELECTION_VERSION);
    });

    it('a FAILED read keeps them, so the chart is not emptied by an outage', async () => {
        const id = await parcel();
        await earthEngineHistory(id);
        await getParcelRiskHistory(READER, id, 60, { now: new Date('2026-06-30T10:00:00Z'), imagery: imagery([], { fail: true }), skipCache: true });
        expect((await stored(id)).map((r) => r.acquiredOn.toISOString().slice(0, 10))).toEqual(['2026-06-02']);
        const p = await globalPrisma.parcel.findUniqueOrThrow({ where: { id }, select: { indexReadingsAlgo: true } });
        expect(p.indexReadingsAlgo).toBe(2);
    });
});

describeFn('the briefing\'s block reading (#3594) — real PostGIS', () => {
    const READER = makeRequestContext('READER', { tenantId: `${TENANT}-b` });
    let locationId = '';

    beforeAll(async () => {
        await globalPrisma.tenant.create({ data: { id: `${TENANT}-b`, name: 'b', slug: `${TENANT}-b` } });
        locationId = (await globalPrisma.location.create({ data: { tenantId: `${TENANT}-b`, name: 'Block' } })).id;
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'west half', 2, ST_Multi(ST_Transform(ST_GeomFromText($4, 32635), 4326)), NOW(), NOW())`,
            randomUUID(), `${TENANT}-b`, locationId, parcelWkt,
        );
    });

    afterAll(async () => {
        await globalPrisma.parcel.deleteMany({ where: { tenantId: `${TENANT}-b` } });
        await globalPrisma.location.deleteMany({ where: { tenantId: `${TENANT}-b` } });
        await globalPrisma.tenant.deleteMany({ where: { id: `${TENANT}-b` } }).catch(() => undefined);
    });

    it('reads one composite over the union of the block\'s parcels', async () => {
        const { readBlockIndexMeans } = await import('@/app-layer/usecases/block-imagery');
        const r = await readBlockIndexMeans(READER, locationId, '2026-06-01', '2026-06-30', imagery(['2026-06-10']));
        expect(r).toEqual({ ndvi: 0.625, ndmi: 0.2, acquiredDate: '2026-06-10', source: 'sentinel2' });
        // A block with no parcels reads nothing.
        const empty = (await globalPrisma.location.create({ data: { tenantId: `${TENANT}-b`, name: 'Empty' } })).id;
        expect(await readBlockIndexMeans(READER, empty, '2026-06-01', '2026-06-30', imagery(['2026-06-10'])))
            .toEqual({ ndvi: null, ndmi: null, acquiredDate: null, source: null });
    });
});
