/**
 * Monthly Sentinel-2 NDVI per parcel (#3582), against a real PostGIS: fake
 * archive answers (one clear scene, one cloudy month), stored as 10 m rasters
 * in the scene's UTM, read back as the field's mean, not fetched twice, and
 * kept to the parcel's own farm.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { hashForLookup } from '@/lib/security/encryption';
import { getParcelNdviMonths, syncParcelNdviMonths, type NdviDeps } from '@/app-layer/usecases/parcel-ndvi-months';
import type { NdviWindow, Sentinel2Scene } from '@/lib/imagery/sentinel2';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `ndvi-a-${TAG}`;
const TENANT_B = `ndvi-b-${TAG}`;
const USER_ID = `ndvi-user-${TAG}`;
const now = new Date('2026-12-18T03:00:00Z');

describe('parcel NDVI months — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[parcel-ndvi-months] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('parcel NDVI months — real PostGIS', () => {
    const ADMIN_A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const READER_B = makeRequestContext('READER', { tenantId: TENANT_B, userId: USER_ID });
    let parcelId = '';

    const scene = (id: string, month: string): Sentinel2Scene => ({
        id, datetime: `${month.slice(0, 8)}15T09:20:00Z`, cloudCover: 5, epsg: 32635,
        transform10: [10, 0, 300000, 0, -10, 4900020], transform20: [20, 0, 300000, 0, -20, 4900020],
        red: 'r', nir: 'n', scl: 's', swir16: null, dnOffset: 0,
    });
    const searched: string[] = [];
    const deps: NdviDeps = {
        searchScenes: async (_box, from) => {
            searched.push(from);
            // November is cloudy; every other month has one clear scene.
            return [scene(`S2_${from}`, from)];
        },
        clearShareOver: async (s) => (s.id.includes('2026-11') ? 0.2 : 0.97),
        readNdvi: async (s, box): Promise<NdviWindow> => {
            const width = Math.ceil((box.maxX - box.minX) / 10);
            const height = Math.ceil((box.maxY - box.minY) / 10);
            const ndvi = new Float32Array(width * height).fill(0.5);
            ndvi[0] = Number.NaN; // one cloudy pixel
            return { sceneId: s.id, acquiredOn: s.datetime.slice(0, 10), epsg: 32635, originX: box.minX, originY: box.maxY,
                pixelM: 10, width, height, ndvi, clearShare: 1 - 1 / ndvi.length };
        },
    };

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        parcelId = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'field', 21, ST_Multi(ST_MakeEnvelope(24.600,43.400,24.606,43.404,4326)), NOW(), NOW())`,
            parcelId, TENANT_A, loc.id,
        );
    });

    afterAll(async () => {
        await globalPrisma.parcelNdviMonth.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('stores a month per scene, an empty row for the cloudy month, and reads the field mean back', async () => {
        const r = await syncParcelNdviMonths(ADMIN_A, parcelId, deps, now);
        expect(r).toEqual({ status: 'synced', fetched: 12, empty: 1 });
        const got = await getParcelNdviMonths(ADMIN_A, parcelId);
        expect(got.months).toHaveLength(13);
        const nov = got.months.find((m) => m.month === '2026-11-01')!;
        expect(nov).toMatchObject({ acquiredOn: null, meanNdvi: null });
        const jul = got.months.find((m) => m.month === '2026-07-01')!;
        expect(jul.acquiredOn).toBe('2026-07-15');
        // The masked pixel is nodata, so the mean is the clear pixels' 0.5.
        expect(jul.meanNdvi).toBe(0.5);
        expect(got.attribution).toMatch(/Copernicus Sentinel/);
    });

    it('the raster sits in the scene UTM over the field', async () => {
        const [row] = await globalPrisma.$queryRawUnsafe<Array<{ srid: number; inside: boolean }>>(
            `SELECT ST_SRID("rast") AS srid,
                    ST_Intersects(ST_Envelope("rast"), ST_Transform(ST_SetSRID(ST_MakePoint(24.603, 43.402), 4326), 32635)) AS inside
             FROM "ParcelNdviMonth" WHERE "parcelId" = $1 AND "month" = '2026-07-01'`, parcelId);
        expect(row).toEqual({ srid: 32635, inside: true });
    });

    it('a second run the same night fetches nothing', async () => {
        searched.length = 0;
        const r = await syncParcelNdviMonths(ADMIN_A, parcelId, deps, new Date('2026-12-18T05:00:00Z'));
        // November is recent and empty, so it is looked at again; nothing else.
        expect(searched).toEqual(['2026-11-01']);
        expect(r.fetched).toBe(0);
    });

    it("another farm cannot read this farm's months", async () => {
        await expect(getParcelNdviMonths(READER_B, parcelId)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
    });
});
