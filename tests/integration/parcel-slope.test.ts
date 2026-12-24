/**
 * Slope per parcel from elevation held in our own database (#3521), against a
 * real PostGIS with postgis_raster: a synthetic hillside rising 20% to the
 * east (atan 0.2 = 11.3°), a flat field, a field off every loaded tile, and
 * tenant isolation.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { getParcelSlope } from '@/app-layer/usecases/parcel-slope';
import { getParcelContourLine } from '@/app-layer/usecases/contour-line';
import { buildTerminalExport } from '@/app-layer/usecases/terminal-export';
import { loadShpjs } from '@/lib/spatial/parse';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `slope-a-${TAG}`;
const TENANT_B = `slope-b-${TAG}`;
const PX = 1 / 3600; // one arc-second, as GLO-30
// 1 arc-second of longitude at 43.03°N, in metres.
const PX_LON_M = PX * 111_320 * Math.cos((43.03 * Math.PI) / 180);

const square = (lon: number, lat: number, d = 0.004) =>
    `POLYGON((${lon} ${lat}, ${lon + d} ${lat}, ${lon + d} ${lat + d}, ${lon} ${lat + d}, ${lon} ${lat}))`;

describe('parcel slope — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn('\n[parcel-slope] SKIPPED — no database reachable.\n  NOT verified: the raster slope pipeline.\n');
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('parcel slope — real PostGIS raster', () => {
    const AUDITOR_A = makeRequestContext('AUDITOR', { tenantId: TENANT_A });
    const AUDITOR_B = makeRequestContext('AUDITOR', { tenantId: TENANT_B });
    const ids: Record<string, string> = {};

    async function parcel(locationId: string, key: string, wkt: string | null) {
        const id = randomUUID();
        ids[key] = id;
        if (wkt === null) {
            await globalPrisma.parcel.create({ data: { id, tenantId: TENANT_A, locationId, name: key } });
            return;
        }
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4, 10, ST_Multi(ST_SetSRID(ST_GeomFromText($5), 4326)), NOW(), NOW())`,
            id, TENANT_A, locationId, key, wkt,
        );
    }

    beforeAll(async () => {
        await globalPrisma.demTile.deleteMany({ where: { tileKey: 'N43_E024' } });
        const tile = await globalPrisma.demTile.create({ data: { tileKey: 'N43_E024', sourceUrl: 'test', fileSha256: TAG } });
        // A 300×300 hillside from 24.00°E, 43.06°N down: elevation rises 0.2 m
        // per metre eastward. [rast.x] is the 1-based column.
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "DemRaster" ("id","tileId","rast")
             SELECT gen_random_uuid()::text, $1,
                    ST_MapAlgebra(ST_AddBand(ST_MakeEmptyRaster(300, 300, 24.0, 43.06, $2::float8, -($2::float8), 0, 0, 4326), '32BF'::text, 0, -9999),
                                  1, '32BF', '[rast.x] * ${PX_LON_M} * 0.2 + 200')`,
            tile.id, PX,
        );
        // A flat 300×300 piece at 24.2°E.
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "DemRaster" ("id","tileId","rast")
             SELECT gen_random_uuid()::text, $1,
                    ST_AddBand(ST_MakeEmptyRaster(300, 300, 24.2, 43.06, $2::float8, -($2::float8), 0, 0, 4326), '32BF'::text, 300, -9999)`,
            tile.id, PX,
        );

        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        await parcel(loc.id, 'hill', square(24.03, 43.02));
        await parcel(loc.id, 'flat', square(24.23, 43.02));
        await parcel(loc.id, 'smallHill', square(24.03, 43.03, 0.0006));
        // A thin L on the flat piece: its centroid falls in the empty corner.
        await parcel(loc.id, 'ell', 'POLYGON((24.21 43.01, 24.218 43.01, 24.218 43.0105, 24.2105 43.0105, 24.2105 43.018, 24.21 43.018, 24.21 43.01))');
        // In tile N42_E024, which is not loaded.
        await parcel(loc.id, 'offTile', square(24.03, 42.5));
        await parcel(loc.id, 'noOutline', null);
    });

    afterAll(async () => {
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.demTile.deleteMany({ where: { fileSha256: TAG } });
        await globalPrisma.$disconnect();
    });

    it('a 20% hillside measures ~11.3°, over 10% and within 6–12°', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.hill!);
        expect(s.status).toBe('measured');
        expect(s.medianDeg!).toBeGreaterThan(10.5);
        expect(s.medianDeg!).toBeLessThan(12);
        expect(s.medianPct!).toBeGreaterThan(18);
        expect(s.medianPct!).toBeLessThan(22);
        expect(s.bands!.percent.over10).toBeGreaterThan(0.9);
        expect(s.bands!.degrees.from6to12).toBeGreaterThan(0.9);
        expect(s.pixelM!).toBeGreaterThan(20);
        expect(s.pixelM!).toBeLessThan(32);
        expect(s.lowConfidence).toBe(false);
        expect(s.attribution).toMatch(/COPERNICUS/);
    });

    it('the label point is inside the outline — even an L-shaped one', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.hill!);
        expect(s.labelPoint!.lon).toBeGreaterThan(24.03);
        expect(s.labelPoint!.lon).toBeLessThan(24.034);
        expect(s.labelPoint!.lat).toBeGreaterThan(43.02);
        expect(s.labelPoint!.lat).toBeLessThan(43.024);

        const l = await getParcelSlope(AUDITOR_A, ids.ell!);
        const inside = await globalPrisma.$queryRawUnsafe<Array<{ inside: boolean; centroidInside: boolean }>>(
            `SELECT ST_Contains("geometry", ST_SetSRID(ST_MakePoint($1, $2), 4326)) AS inside,
                    ST_Contains("geometry", ST_Centroid("geometry")) AS "centroidInside"
             FROM "Parcel" WHERE "id" = $3`,
            l.labelPoint!.lon, l.labelPoint!.lat, ids.ell!,
        );
        // CONTROL: the centroid of this L really is outside, so the assertion
        // below is about the choice of point and not about an easy shape.
        expect(inside[0]!.centroidInside).toBe(false);
        expect(inside[0]!.inside).toBe(true);
    });

    it('a flat field is flat in both schemes', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.flat!);
        expect(s.medianDeg!).toBeLessThan(0.5);
        expect(s.bands!.degrees.under3).toBe(1);
        expect(s.bands!.percent.upTo5).toBe(1);
    });

    it('a parcel of a few pixels says it is low confidence', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.smallHill!);
        expect(s.status).toBe('measured');
        expect(s.lowConfidence).toBe(true);
    });

    it('a tile not fetched yet is pending, never flat', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.offTile!);
        expect(s).toMatchObject({ status: 'unknown', unknownReason: 'elevation-pending', bands: null, medianDeg: null });
        expect(s.box).toMatchObject({ west: 24.03, south: 42.5 });
    });

    it('a tile the model does not have (open sea) is no-elevation, not pending', async () => {
        await globalPrisma.demTile.deleteMany({ where: { tileKey: 'N42_E024' } });
        await globalPrisma.demTile.create({ data: { tileKey: 'N42_E024', sourceUrl: 'test', fileSha256: TAG, absent: true } });
        try {
            const s = await getParcelSlope(AUDITOR_A, ids.offTile!);
            expect(s).toMatchObject({ status: 'unknown', unknownReason: 'no-elevation', medianDeg: null });
        } finally {
            await globalPrisma.demTile.deleteMany({ where: { tileKey: 'N42_E024', fileSha256: TAG } });
        }
    });

    it('no outline is unknown', async () => {
        const s = await getParcelSlope(AUDITOR_A, ids.noOutline!);
        expect(s).toMatchObject({ status: 'unknown', unknownReason: 'no-outline', box: null, labelPoint: null });
    });

    it("another farm cannot read this farm's parcel", async () => {
        await expect(getParcelSlope(AUDITOR_B, ids.hill!)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
    });

    it('the contour line (#3615) on the eastward-rising hill runs north–south, across the slope', async () => {
        const line = await getParcelContourLine(AUDITOR_A, ids.hill!);
        expect(line).not.toBeNull();
        // Rising east means downhill is west.
        expect(Math.abs(line!.downhillDeg - 270)).toBeLessThan(3);
        expect([0, 180]).toContainEqual(Math.round(line!.headingDeg / 10) * 10 % 360);
        expect(line!.medianPct).toBeGreaterThan(15);
        // The field is 0.004° high, ~445 m; the line crosses all of it.
        expect(line!.lengthM).toBeGreaterThan(400);
        expect(Math.abs(line!.a[0] - line!.b[0])).toBeLessThan(0.0002);
    });

    it('no contour line on flat ground, nor for another farm', async () => {
        expect(await getParcelContourLine(AUDITOR_A, ids.flat!)).toBeNull();
        expect(await getParcelContourLine(AUDITOR_B, ids.hill!)).toBeNull();
    });

    it('the GPS pack gives the sloped parcel both lines, the flat one only the edge line', async () => {
        const pack = await buildTerminalExport(AUDITOR_A, null);
        const shp = await loadShpjs();
        const layers = (await shp(pack.zip)) as unknown as Array<{ fileName: string; features: Array<{ properties: Record<string, unknown> }> }>;
        const ab = layers.find((l) => l.fileName === 'ab_lines')!.features.map((f) => f.properties);
        const of = (name: string) => ab.filter((p) => p.name === name).map((p) => p.kind).sort();
        expect(of('hill')).toEqual(['CONTOUR', 'EDGE']);
        expect(of('flat')).toEqual(['EDGE']);
        expect(ab.find((p) => p.name === 'hill' && p.kind === 'CONTOUR')!.label).toBe('AB по хоризонтала');
    });
});
