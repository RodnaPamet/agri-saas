/**
 * The 12-month cleared check (#3583) against a real PostGIS: a field in UTM
 * 35N with three features — a tree group that stays green after harvest, a
 * patch that went bare with the field, and a speck too small to judge — and
 * summer NDVI months stored as real rasters.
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
import { ndviRasterHex } from '@/lib/imagery/sentinel2';
import { checkParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-satellite-check';
import { getParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-features';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT = `lsc-${TAG}`;
const USER_ID = `lsc-user-${TAG}`;

// UTM 35N metres: a 400 × 300 m field.
const X0 = 305000, Y0 = 4807800;
const rect = (x: number, y: number, w: number, h: number) =>
    `POLYGON((${x} ${y}, ${x + w} ${y}, ${x + w} ${y + h}, ${x} ${y + h}, ${x} ${y}))`;
const GROUP = { x: X0 + 100, y: Y0 + 100, w: 40, h: 40 };
const CUT = { x: X0 + 250, y: Y0 + 100, w: 40, h: 40 };
/** As large as the group, under cloud in every month but for its first two pixels. */
const CLOUDED = { x: X0 + 100, y: Y0 + 200, w: 40, h: 40 };
const SPECK = { x: X0 + 200, y: Y0 + 220, w: 8, h: 8 };
const inside = (r: typeof GROUP, x: number, y: number) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

describe('landscape satellite check — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[landscape-satellite-check] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('landscape satellite check — real PostGIS', () => {
    const ADMIN = makeRequestContext('ADMIN', { tenantId: TENANT, userId: USER_ID });
    const ids: Record<string, string> = {};
    let parcelId = '';

    async function feature(key: string, r: typeof GROUP, kind: string) {
        ids[key] = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "LandscapeFeature" ("id","tenantId","parcelId","kind","status","geometry","areaM2","lengthM","widthM","maxHeightM","source","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4::"LandscapeFeatureKind",'CONFIRMED', ST_Multi(ST_Transform(ST_GeomFromText($5, 32635), 4326)), $6, $7, $8, 10, 'meta-chm-v1', NOW(), NOW())`,
            ids[key], TENANT, parcelId, kind, rect(r.x, r.y, r.w, r.h), r.w * r.h, r.w, r.h,
        );
    }

    /** One month: the field at `field`, the group at 0.8, the cut patch with the field. */
    async function month(first: string, field: number) {
        const width = 40, height = 30; // 10 m pixels over the field
        const ndvi = new Float32Array(width * height);
        for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
            const x = X0 + c * 10 + 5, y = Y0 + 300 - r * 10 - 5;
            const clouded = inside(CLOUDED, x, y) && !(y > CLOUDED.y + 30 && x < CLOUDED.x + 20);
            ndvi[r * width + c] = clouded ? NaN : inside(GROUP, x, y) ? 0.8 : field;
        }
        const hex = ndviRasterHex({ sceneId: `S2_${first}`, acquiredOn: first, epsg: 32635, originX: X0, originY: Y0 + 300, pixelM: 10, width, height, ndvi, clearShare: 1 });
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "ParcelNdviMonth" ("id","tenantId","parcelId","month","sceneId","acquiredOn","clearShare","rast","checkedAt")
             VALUES ($1,$2,$3,$4::date,$5,$4::date,1,$6::raster,NOW())`,
            randomUUID(), TENANT, parcelId, first, `S2_${first}`, hex,
        );
    }

    beforeAll(async () => {
        await globalPrisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT, name: 'Loc' } });
        parcelId = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'field', 12, ST_Multi(ST_Transform(ST_GeomFromText($4, 32635), 4326)), NOW(), NOW())`,
            parcelId, TENANT, loc.id, rect(X0, Y0, 400, 300),
        );
        await feature('group', GROUP, 'TREE_GROUP');
        await feature('cut', CUT, 'TREE_GROUP');
        await feature('clouded', CLOUDED, 'TREE_GROUP');
        await feature('speck', SPECK, 'SINGLE_TREE');
        await month('2026-06-01', 0.7); // crop green
        await month('2026-08-01', 0.22); // harvested
        await month('2026-09-01', 0.25);
    });

    afterAll(async () => {
        await globalPrisma.parcelNdviMonth.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.landscapeFeature.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.location.deleteMany({ where: { tenantId: TENANT } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: TENANT } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: TENANT } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('the group stays, the cut patch looks cleared, the speck is too small, the clouded one has no data', async () => {
        const r = await checkParcelLandscapeFeatures(ADMIN, parcelId);
        expect(r).toEqual({ features: 4, clearedSuspect: 1 });
        const got = await getParcelLandscapeFeatures(ADMIN, parcelId);
        const by = Object.fromEntries(got.features.map((f) => [f.id, f.satelliteCheck]));
        expect(by[ids.group!]).toBe('PRESENT');
        expect(by[ids.cut!]).toBe('CLEARED_SUSPECT');
        expect(by[ids.speck!]).toBe('TOO_SMALL');
        expect(by[ids.clouded!]).toBe('NO_DATA');
        expect(got.features.every((f) => f.satelliteCheckedAt !== null)).toBe(true);
    });
});
