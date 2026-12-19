/**
 * Surface water near a parcel and the no-fertiliser strips (roadmap step 2,
 * #3521), against a real PostGIS: a cadastre river beside one field, an OSM
 * stream across another, a quarry that must NOT count, and what each source
 * says it looked at.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { insertOsmWaterFeaturesSql, waterZoneSql } from '@/lib/db/geo';
import { KKKR_WATER_CODE_LIST } from '@/lib/regulatory/surface-water';
import { getParcelWaterStrips } from '@/app-layer/usecases/water-strips';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `ws-a-${TAG}`;
const TENANT_B = `ws-b-${TAG}`;
// A settlement code no real archive uses, unique per run.
const EK = String(90000 + Math.floor(Math.random() * 9999));
const D = 0.002; // ≈ 165 m × 222 m
const M_PER_DEG_LON = 82_700; // at 42°N
const metresToLon = (m: number) => m / M_PER_DEG_LON;

const square = (lon: number, lat: number, dLon = D, dLat = D) =>
    `POLYGON((${lon} ${lat}, ${lon + dLon} ${lat}, ${lon + dLon} ${lat + dLat}, ${lon} ${lat + dLat}, ${lon} ${lat}))`;
const geo = (lon: number, lat: number, dLon: number, dLat: number) => ({
    type: 'Polygon' as const,
    coordinates: [[[lon, lat], [lon + dLon, lat], [lon + dLon, lat + dLat], [lon, lat + dLat], [lon, lat]]],
});

describe('water strips — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[water-strips] SKIPPED — no database reachable.\n'
                + '  NOT verified: the strip areas on real geometry, the cadastre code filter,\n'
                + '  OSM attribution, or tenant isolation of the raw read.\n',
            );
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('water strips — real PostGIS', () => {
    const READER_A = makeRequestContext('READER', { tenantId: TENANT_A });
    const READER_B = makeRequestContext('READER', { tenantId: TENANT_B });
    const ids: Record<string, string> = {};
    let previousOsm: string[] = [];

    async function parcel(locationId: string, key: string, name: string, wkt: string | null) {
        const id = randomUUID();
        ids[key] = id;
        if (wkt === null) {
            await globalPrisma.parcel.create({ data: { id, tenantId: TENANT_A, locationId, name } });
            return;
        }
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4, 3.7, ST_Multi(ST_SetSRID(ST_GeomFromText($5), 4326)), NOW(), NOW())`,
            id, TENANT_A, locationId, name, wkt,
        );
    }

    async function cadastreRow(cadastralId: string, nusetype: string, g: ReturnType<typeof geo>) {
        const lons = g.coordinates[0]!.map((p) => p[0]!);
        const lats = g.coordinates[0]!.map((p) => p[1]!);
        await globalPrisma.cadastreLookupParcel.create({
            data: {
                cadastralId, ekatte: EK, nusetype, geometry: g,
                minLon: Math.min(...lons), maxLon: Math.max(...lons), minLat: Math.min(...lats), maxLat: Math.max(...lats),
            },
        });
    }

    beforeAll(async () => {
        previousOsm = (await globalPrisma.osmWaterLoad.findMany({ where: { current: true }, select: { id: true } })).map((l) => l.id);
        await globalPrisma.osmWaterLoad.updateMany({ where: { current: true }, data: { current: false } });

        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });

        // Field A, named after its settlement so the cadastre is consulted.
        await parcel(loc.id, 'nearRiver', `${EK}.1.1`, square(25.0, 42.0));
        // A cadastre river 3 m east of field A's east edge, 15 m wide.
        await cadastreRow(`${EK}.1.900`, '3100', geo(25.0 + D + metresToLon(3), 42.0, metresToLon(15), D));
        // A quarry 1 m WEST of field A — land, not water; it must not count.
        await cadastreRow(`${EK}.1.901`, '3540', geo(25.0 - metresToLon(21), 42.0, metresToLon(20), D));
        await globalPrisma.cadastreLookupSettlement.create({ data: { ekatte: EK, absent: false, parcelCount: 2 } });

        // Field B, no settlement in its name; an OSM stream crosses it.
        await parcel(loc.id, 'osmStream', 'Поле при потока', square(25.1, 42.0));
        // Field C, nothing near.
        await parcel(loc.id, 'far', 'Далечно поле', square(25.3, 42.0));
        await parcel(loc.id, 'noOutline', 'Без очертание', null);

        const load = await globalPrisma.osmWaterLoad.create({ data: { fileSha256: `test-${TAG}`, current: true, featureCount: 1 } });
        await globalPrisma.$executeRaw(insertOsmWaterFeaturesSql(load.id, [{
            osmId: '777', kind: 'stream', name: 'Тестов поток',
            geometry: { type: 'LineString', coordinates: [[25.1 + D / 2, 41.99], [25.1 + D / 2, 42.01]] },
        }]));
    });

    afterAll(async () => {
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: EK } });
        await globalPrisma.cadastreLookupSettlement.deleteMany({ where: { ekatte: EK } });
        await globalPrisma.osmWaterLoad.deleteMany({ where: { fileSha256: `test-${TAG}` } });
        if (previousOsm.length) await globalPrisma.osmWaterLoad.updateMany({ where: { id: { in: previousOsm } }, data: { current: true } });
        await globalPrisma.$disconnect();
    });

    it('a cadastre river 3 m away: found, and the strips grow with the width', async () => {
        const r = await getParcelWaterStrips(READER_A, ids.nearRiver!);
        expect(r.status).toBe('measured');
        expect(r.sources.cadastre).toBe('checked');
        expect(r.nearest[0]).toMatchObject({ source: 'kkkr', kind: 'river' });
        expect(r.nearest[0]!.distanceM).toBeGreaterThan(2);
        expect(r.nearest[0]!.distanceM).toBeLessThan(4);
        const [s5, s10, s50] = r.strips.map((s) => s.areaHa * 10_000);
        // ~2 m, ~7 m and ~47 m deep along a 222 m edge.
        expect(s5).toBeGreaterThan(300);
        expect(s5).toBeLessThan(600);
        expect(s10).toBeGreaterThan(1_300);
        expect(s10).toBeLessThan(1_800);
        expect(s50).toBeGreaterThan(9_500);
        expect(s50).toBeLessThan(11_500);
        expect(r.widthPending).toBe('slope');
        expect(r.osmAttribution).toBe(false);
    });

    it('the shut-off zone (#3540 step 7) is the same strip, as a polygon inside the parcel', async () => {
        const osm = await globalPrisma.osmWaterLoad.findFirst({ where: { current: true }, select: { id: true } });
        const zone = (metres: number, parcelId: string) => globalPrisma.$queryRaw<Array<{ geojson: string; areaM2: number }>>(
            waterZoneSql({ tenantId: TENANT_A, parcelId, kkkrCodes: KKKR_WATER_CODE_LIST, osmLoadId: osm?.id ?? null, metres }),
        );
        const strips = await getParcelWaterStrips(READER_A, ids.nearRiver!);
        const s10 = strips.strips.find((s) => s.metres === 10)!.areaHa * 10_000;
        const [z] = await zone(10, ids.nearRiver!);
        expect(Math.abs(Number(z!.areaM2) - s10)).toBeLessThan(1);
        const g = JSON.parse(z!.geojson) as { type: string; coordinates: number[][][][] };
        expect(g.type).toBe('MultiPolygon');
        // Along the east edge, where the river is: every point within the parcel's box.
        const lons = g.coordinates.flat(2).map((p) => p[0]!);
        expect(Math.min(...lons)).toBeGreaterThan(25.0 + D - metresToLon(8));
        expect(Math.max(...lons)).toBeLessThanOrEqual(25.0 + D + 1e-9);
        // No water within 50 m: no zone.
        expect(await zone(10, ids.far!)).toEqual([]);
    });

    it('a quarry beside the field is land, not water', async () => {
        const r = await getParcelWaterStrips(READER_A, ids.nearRiver!);
        expect(r.nearest.every((n) => n.kind === 'river')).toBe(true);
        expect(r.nearest).toHaveLength(1);
    });

    it('an OSM stream across a field: distance 0, attribution owed, cadastre not consulted', async () => {
        const r = await getParcelWaterStrips(READER_A, ids.osmStream!);
        expect(r.nearest[0]).toMatchObject({ source: 'osm', kind: 'stream', name: 'Тестов поток', distanceM: 0 });
        expect(r.osmAttribution).toBe(true);
        expect(r.sources).toMatchObject({ cadastre: 'no-settlement', osm: 'checked' });
        // A 10 m band each side of a line through the middle: ~20 m × 222 m.
        expect(r.strips[1]!.areaHa * 10_000).toBeGreaterThan(4_000);
    });

    it('nothing near: no water found, and the sources say what was looked at', async () => {
        const r = await getParcelWaterStrips(READER_A, ids.far!);
        expect(r.nearest).toEqual([]);
        expect(r.strips.every((s) => s.areaHa === 0)).toBe(true);
        expect(r.sources).toMatchObject({ cadastre: 'no-settlement', osm: 'checked' });
    });

    it('no outline is unknown', async () => {
        const r = await getParcelWaterStrips(READER_A, ids.noOutline!);
        expect(r).toMatchObject({ status: 'unknown', unknownReason: 'no-outline', strips: [] });
    });

    it('with no OSM loaded the source says so', async () => {
        await globalPrisma.osmWaterLoad.updateMany({ where: { fileSha256: `test-${TAG}` }, data: { current: false } });
        try {
            const r = await getParcelWaterStrips(READER_A, ids.osmStream!);
            expect(r.sources.osm).toBe('not-loaded');
            expect(r.nearest).toEqual([]);
        } finally {
            await globalPrisma.osmWaterLoad.updateMany({ where: { fileSha256: `test-${TAG}` }, data: { current: true } });
        }
    });

    it("another farm cannot read this farm's parcel", async () => {
        await expect(getParcelWaterStrips(READER_B, ids.nearRiver!)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
    });
});
