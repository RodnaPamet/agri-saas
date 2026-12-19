/**
 * Low scrub on arable land (#3584, roadmap step 6c) against a real PostGIS,
 * on synthetic NDVI months: a 400 × 300 m field, green in June, bare in
 * August and September.
 *
 * Suggested: a 40 × 40 m patch green in BOTH bare months. Not suggested: a
 * patch green in one bare month only (a weed flush), a 20 × 20 m patch (under
 * the 0.1 ha floor), a strip along the field's edge, and the inside of a tree
 * group the landscape scan already knows.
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
import { scanParcelLowScrub } from '@/app-layer/usecases/low-scrub';
import { decideLandscapeFeature, getParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-features';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT = `lscrub-${TAG}`;
const USER_ID = `lscrub-user-${TAG}`;

// UTM 35N metres.
const X0 = 305000, Y0 = 4807800;
type R = { x: number; y: number; w: number; h: number };
const rect = (r: R) => `POLYGON((${r.x} ${r.y}, ${r.x + r.w} ${r.y}, ${r.x + r.w} ${r.y + r.h}, ${r.x} ${r.y + r.h}, ${r.x} ${r.y}))`;
const inside = (r: R, x: number, y: number) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
const FIELD: R = { x: X0, y: Y0, w: 400, h: 300 };
const SCRUB: R = { x: X0 + 100, y: Y0 + 100, w: 40, h: 40 };
const FLUSH: R = { x: X0 + 200, y: Y0 + 100, w: 40, h: 40 };
const SMALL: R = { x: X0 + 300, y: Y0 + 200, w: 20, h: 20 };
const EDGE: R = { x: X0, y: Y0 + 290, w: 400, h: 10 };
const GROUP: R = { x: X0 + 250, y: Y0 + 20, w: 50, h: 50 };
// 120 × 100 m = 1.2 ha: a PART of the field, not a scrub patch.
const PART: R = { x: X0 + 20, y: Y0 + 160, w: 120, h: 100 };

describe('low scrub — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[low-scrub] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('low scrub — real PostGIS', () => {
    const ADMIN = makeRequestContext('ADMIN', { tenantId: TENANT, userId: USER_ID });
    let parcelId = '';
    let sparseId = '';

    async function parcel(name: string): Promise<string> {
        const id = randomUUID();
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT, name } });
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4, 12, ST_Multi(ST_Transform(ST_GeomFromText($5, 32635), 4326)), NOW(), NOW())`,
            id, TENANT, loc.id, name, rect(FIELD),
        );
        return id;
    }

    /** One month: the field at `field`; each listed patch at 0.65. */
    async function month(pid: string, first: string, field: number, green: R[]) {
        const width = 40, height = 30;
        const ndvi = new Float32Array(width * height);
        for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
            const x = X0 + c * 10 + 5, y = Y0 + 300 - r * 10 - 5;
            ndvi[r * width + c] = green.some((g) => inside(g, x, y)) ? 0.65 : field;
        }
        const hex = ndviRasterHex({ sceneId: `S2_${first}`, acquiredOn: first, epsg: 32635, originX: X0, originY: Y0 + 300, pixelM: 10, width, height, ndvi, clearShare: 1 });
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "ParcelNdviMonth" ("id","tenantId","parcelId","month","sceneId","acquiredOn","clearShare","rast","checkedAt")
             VALUES ($1,$2,$3,$4::date,$5,$4::date,1,$6::raster,NOW())`,
            randomUUID(), TENANT, pid, first, `S2_${first}`, hex,
        );
    }

    beforeAll(async () => {
        await globalPrisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        parcelId = await parcel('field');
        // The tree group the canopy scan found, confirmed.
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "LandscapeFeature" ("id","tenantId","parcelId","kind","status","geometry","areaM2","lengthM","widthM","maxHeightM","source","createdAt","updatedAt")
             VALUES ($1,$2,$3,'TREE_GROUP','CONFIRMED', ST_Multi(ST_Transform(ST_GeomFromText($4, 32635), 4326)), 2500, 50, 50, 9, 'meta-chm-v1', NOW(), NOW())`,
            randomUUID(), TENANT, parcelId, rect(GROUP),
        );
        await month(parcelId, '2026-06-01', 0.7, []);
        await month(parcelId, '2026-08-01', 0.2, [SCRUB, FLUSH, SMALL, EDGE, GROUP, PART]);
        await month(parcelId, '2026-09-01', 0.22, [SCRUB, SMALL, EDGE, GROUP, PART]);
        // A second parcel with ONE bare month: not judged.
        sparseId = await parcel('sparse');
        await month(sparseId, '2026-06-01', 0.7, []);
        await month(sparseId, '2026-08-01', 0.2, [SCRUB]);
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

    const scrub = async (pid: string) => (await getParcelLandscapeFeatures(ADMIN, pid)).features.filter((f) => f.kind === 'LOW_SCRUB');

    it('suggests only the patch green in both bare months', async () => {
        const r = await scanParcelLowScrub(ADMIN, parcelId);
        // The scrub patch, and the 1.2 ha part (next test).
        expect(r).toEqual({ status: 'scanned', bareMonths: 2, suggested: 2 });
        const [s] = await scrub(parcelId);
        expect(s).toMatchObject({ status: 'SUGGESTED', source: 'sentinel2-ndvi-v1', maxHeightM: 0 });
        // 4 × 4 pixels of 10 m.
        expect(s!.areaM2).toBeGreaterThan(1400);
        expect(s!.areaM2).toBeLessThan(1800);
        expect(s!.lengthM).toBeCloseTo(40, 0);
    });

    it('over 1 ha is a GREEN_PART of the field, not scrub (owner 2026-12-19)', async () => {
        const parts = (await getParcelLandscapeFeatures(ADMIN, parcelId)).features.filter((f) => f.kind === 'GREEN_PART');
        expect(parts).toHaveLength(1);
        expect(parts[0]!.areaM2).toBeGreaterThan(10_000);
        expect(parts[0]!.areaM2).toBeLessThan(13_000);
    });

    it('a rescan replaces the suggestions rather than adding more', async () => {
        await scanParcelLowScrub(ADMIN, parcelId);
        expect(await scrub(parcelId)).toHaveLength(1);
        expect((await getParcelLandscapeFeatures(ADMIN, parcelId)).features.filter((f) => f.kind === 'GREEN_PART')).toHaveLength(1);
    });

    it('a deleted area never comes back', async () => {
        const [s] = await scrub(parcelId);
        await decideLandscapeFeature(ADMIN, s!.id, 'DELETED');
        // The part is still suggested; the deleted scrub patch is not.
        expect((await scanParcelLowScrub(ADMIN, parcelId)).suggested).toBe(1);
        expect(await scrub(parcelId)).toHaveLength(0);
    });

    it('a parcel with one bare month is not judged', async () => {
        expect(await scanParcelLowScrub(ADMIN, sparseId)).toEqual({ status: 'too-few-bare-months', bareMonths: 1, suggested: 0 });
        expect(await scrub(sparseId)).toHaveLength(0);
    });
});
