/**
 * Nitrate zone coverage per parcel (#3525), against a real PostGIS: one test
 * zone, parcels on every side of its line, the farmer's statement, tenant
 * isolation, and the loader's swap.
 *
 * The release check #3525 names: two parcels in one municipality on opposite
 * sides, one straddling, one sliver, one with no outline — and none of the last
 * three may read as cleared.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { insertNitrateZonePolygonSql } from '@/lib/db/geo';
import { hashForLookup } from '@/lib/security/encryption';
import {
    declareParcelNitrateZone,
    getParcelNitrateZoneCoverage,
} from '@/app-layer/usecases/nitrate-zone-coverage';
import { loadNitrateZones } from '@/lib/regulatory/nitrate-zone-load';
import { squareRing, tinyShapefileZip } from '../helpers/tiny-shapefile';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `nvz-a-${TAG}`;
const TENANT_B = `nvz-b-${TAG}`;

// The test zone: lon 25.0–25.1, lat 42.0–42.1.
const ZONE = { type: 'Polygon' as const, coordinates: [[[25.0, 42.0], [25.1, 42.0], [25.1, 42.1], [25.0, 42.1], [25.0, 42.0]]] };
const D = 0.002; // ≈ 165 m × 222 m, ≈ 3.7 ha

const square = (lon: number, lat: number, d = D) =>
    `POLYGON((${lon} ${lat}, ${lon + d} ${lat}, ${lon + d} ${lat + d}, ${lon} ${lat + d}, ${lon} ${lat}))`;

describe('nitrate zone coverage — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[nitrate-zone-coverage] SKIPPED — no database reachable.\n'
                + '  NOT verified: the PostGIS overlap measurement, the sliver tolerance on\n'
                + '  real geometry, tenant isolation of the raw read, or the loader swap.\n',
            );
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('nitrate zone coverage — real PostGIS', () => {
    const USER_A = `nvz-user-a-${TAG}`;
    const USER_B = `nvz-user-b-${TAG}`;
    const CTX_A = makeRequestContext('EDITOR', { tenantId: TENANT_A, userId: USER_A });
    const CTX_B = makeRequestContext('EDITOR', { tenantId: TENANT_B, userId: USER_B });
    const READER_A = makeRequestContext('READER', { tenantId: TENANT_A, userId: USER_A });
    const ids: Record<string, string> = {};
    let designationId = '';
    let previouslyCurrent: string[] = [];

    async function parcel(tenantId: string, locationId: string, key: string, wkt: string | null) {
        const id = randomUUID();
        ids[key] = id;
        if (wkt === null) {
            await globalPrisma.parcel.create({ data: { id, tenantId, locationId, name: key } });
        } else {
            await globalPrisma.$executeRawUnsafe(
                `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
                 VALUES ($1,$2,$3,$4, 3.7, ST_Multi(ST_SetSRID(ST_GeomFromText($5), 4326)), NOW(), NOW())`,
                id, tenantId, locationId, key, wkt,
            );
        }
    }

    beforeAll(async () => {
        previouslyCurrent = (
            await globalPrisma.nitrateZoneDesignation.findMany({ where: { current: true }, select: { id: true } })
        ).map((d) => d.id);
        await globalPrisma.nitrateZoneDesignation.updateMany({ where: { current: true }, data: { current: false } });
        const d = await globalPrisma.nitrateZoneDesignation.create({
            data: {
                orderRef: `TEST-${TAG}`,
                sourceUrl: 'https://example.test/nvz',
                fileSha256: 'test',
                validFrom: new Date('2024-10-21T00:00:00Z'),
                validUntil: new Date('2028-10-21T00:00:00Z'),
                current: true,
            },
        });
        designationId = d.id;
        await globalPrisma.$queryRaw(
            insertNitrateZonePolygonSql({ designationId, zoneName: 'Тестова зона', polygon: ZONE, sourceSrid: 4326 }),
        );

        for (const id of [TENANT_A, TENANT_B]) {
            await globalPrisma.tenant.create({ data: { id, name: `Tenant ${id}`, slug: id } });
        }
        // Real users, so the statement's audit row has someone to name.
        for (const id of [USER_A, USER_B]) {
            const email = `${id}@example.test`;
            await globalPrisma.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
        }
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc A' } });
        await parcel(TENANT_A, loc.id, 'inside', square(25.05, 42.05));
        await parcel(TENANT_A, loc.id, 'outside', square(25.2, 42.05));
        await parcel(TENANT_A, loc.id, 'straddle', square(25.1 - D / 2, 42.05));
        // 0.000003° of longitude ≈ 0.25 m: about 55 m² over the line, 0.15% of the parcel.
        await parcel(TENANT_A, loc.id, 'sliver', square(25.1 - 0.000003, 42.05));
        await parcel(TENANT_A, loc.id, 'noOutline', null);
    });

    afterAll(async () => {
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.nitrateZoneDesignation.deleteMany({ where: { orderRef: { startsWith: `TEST-${TAG}` } } });
        if (previouslyCurrent.length) {
            await globalPrisma.nitrateZoneDesignation.updateMany({ where: { id: { in: previouslyCurrent } }, data: { current: true } });
        }
        await globalPrisma.$disconnect();
    });

    it('two parcels in one municipality on opposite sides of the line', async () => {
        const inside = await getParcelNitrateZoneCoverage(READER_A, ids.inside!);
        const outside = await getParcelNitrateZoneCoverage(READER_A, ids.outside!);
        expect(inside).toMatchObject({ status: 'inside', insideShare: 1, nearBoundary: false, zoneNames: ['Тестова зона'] });
        expect(inside.parcelAreaHa).toBeGreaterThan(3);
        // Wholly inside is drawn too, so every zone parcel looks the same on the map.
        expect(inside.insideGeometry).not.toBeNull();
        expect(outside.insideGeometry).toBeNull();
        expect(outside).toMatchObject({ status: 'outside', insideShare: 0, zoneNames: [] });
        expect(inside.designation).toMatchObject({ orderRef: `TEST-${TAG}`, expired: false });
    });

    it('a straddling parcel is partial, with the inside part to draw', async () => {
        const r = await getParcelNitrateZoneCoverage(READER_A, ids.straddle!);
        expect(r.status).toBe('partial');
        expect(r.insideShare).toBeGreaterThan(0.45);
        expect(r.insideShare).toBeLessThan(0.55);
        expect(r.insideGeometry?.type).toMatch(/Polygon/);
    });

    it('a sliver over the line stays outside, flagged near the boundary, and is drawn', async () => {
        const r = await getParcelNitrateZoneCoverage(READER_A, ids.sliver!);
        expect(r).toMatchObject({ status: 'outside', nearBoundary: true });
        expect(r.insideAreaHa! * 10_000).toBeLessThan(100);
        expect(r.insideAreaHa! * 10_000).toBeGreaterThan(0);
        expect(r.insideGeometry).not.toBeNull();
    });

    it('no outline is unknown — never outside — and names why', async () => {
        const r = await getParcelNitrateZoneCoverage(READER_A, ids.noOutline!);
        expect(r).toMatchObject({ status: 'unknown', unknownReason: 'no-outline', declaration: null });
    });

    it('the farmer can state the answer the map cannot give, and withdraw it', async () => {
        const said = await declareParcelNitrateZone(CTX_A, ids.noOutline!, true);
        expect(said.status).toBe('unknown');
        expect(said.declaration).toMatchObject({ inZone: true });
        // A statement against the map is kept but does not change the computed answer.
        const overruled = await declareParcelNitrateZone(CTX_A, ids.outside!, true);
        expect(overruled).toMatchObject({ status: 'outside', declaration: { inZone: true } });
        const withdrawn = await declareParcelNitrateZone(CTX_A, ids.noOutline!, null);
        expect(withdrawn.declaration).toBeNull();
        await declareParcelNitrateZone(CTX_A, ids.outside!, null);
    });

    it('a reader cannot record a statement', async () => {
        await expect(declareParcelNitrateZone(READER_A, ids.noOutline!, true)).rejects.toThrow();
    });

    it("another farm cannot read or write this farm's parcel", async () => {
        await expect(getParcelNitrateZoneCoverage(CTX_B, ids.inside!)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
        await expect(declareParcelNitrateZone(CTX_B, ids.inside!, false)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
    });

    it('an expired designation still answers and says it has run out', async () => {
        const r = await getParcelNitrateZoneCoverage(READER_A, ids.inside!, new Date('2029-01-01T00:00:00Z'));
        expect(r).toMatchObject({ status: 'inside', designation: { expired: true } });
    });

    it('with no zone data the answer is unknown, never outside', async () => {
        await globalPrisma.nitrateZoneDesignation.update({ where: { id: designationId }, data: { current: false } });
        try {
            const r = await getParcelNitrateZoneCoverage(READER_A, ids.inside!);
            expect(r).toMatchObject({ status: 'unknown', unknownReason: 'no-zone-data', designation: null });
            // With neither, the outline is what the farmer can fix.
            const both = await getParcelNitrateZoneCoverage(READER_A, ids.noOutline!);
            expect(both.unknownReason).toBe('no-outline');
        } finally {
            await globalPrisma.nitrateZoneDesignation.update({ where: { id: designationId }, data: { current: true } });
        }
    });

    it('the loader swaps a new boundary in, and the same file again is a no-op', async () => {
        // A 2 km square of UTM 35N metres around lon 25.0, lat 42.6 — away from the test zone.
        const zip = await tinyShapefileZip([{ name: 'Северна зона', polygons: [[squareRing(335_000, 4_717_000, 2_000)]] }]);
        const ref = { orderRef: `TEST-${TAG}-load`, sourceUrl: 'https://example.test/nvz', validFrom: new Date('2024-10-21'), validUntil: new Date('2028-10-21') };
        try {
            const first = await loadNitrateZones(globalPrisma, zip, ref);
            expect(first).toMatchObject({ skipped: false, zones: 1, polygons: 1 });
            expect(first.areaKm2).toBeGreaterThan(3.9);
            expect(first.areaKm2).toBeLessThan(4.1);
            const current = await globalPrisma.nitrateZoneDesignation.findMany({ where: { current: true } });
            expect(current.map((d) => d.orderRef)).toEqual([ref.orderRef]);
            const parts = await globalPrisma.nitrateZonePart.findMany({ where: { designationId: current[0]!.id } });
            expect(parts[0]?.zoneName).toBe('Северна зона');

            const again = await loadNitrateZones(globalPrisma, zip, ref);
            expect(again.skipped).toBe(true);
            expect(await globalPrisma.nitrateZoneDesignation.count({ where: { orderRef: { startsWith: ref.orderRef } } })).toBe(1);
        } finally {
            await globalPrisma.nitrateZoneDesignation.deleteMany({ where: { orderRef: { startsWith: ref.orderRef } } });
            await globalPrisma.nitrateZoneDesignation.update({ where: { id: designationId }, data: { current: true } });
        }
    });
});
