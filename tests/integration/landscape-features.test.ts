/**
 * Landscape features from canopy heights (#3575), against a real PostGIS: a
 * synthetic field painted into a fake Meta tile — one tree, a row of four
 * crowns 2 m apart, a hedge, a woodland block and a speck — scanned, then
 * confirmed, deleted, redrawn and rescanned, with tenant isolation.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { fakeChmTile } from '../helpers/fake-chm-tile';
import { hashForLookup } from '@/lib/security/encryption';
import { CHM_PIXEL_M, chmTileKey, chmTileOrigin, toMercator } from '@/lib/terrain/canopy-height';
import {
    createLandscapeFeature,
    decideLandscapeFeature,
    getParcelLandscapeFeatures,
    setLandscapeFeatureKind,
    reshapeLandscapeFeature,
    scanParcelLandscapeFeatures,
} from '@/app-layer/usecases/landscape-features';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(180_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `lsf-a-${TAG}`;
const TENANT_B = `lsf-b-${TAG}`;

// The field: 24.600–24.606 E, 43.400–43.404 N (~485 × 445 m).
const W = 24.6, S = 43.4, E = 24.606, N = 43.404;
const KEY = chmTileKey(W, S);
const O = chmTileOrigin(KEY);
/** Ground metres per mercator metre at this latitude. */
const k = Math.cos((43.402 * Math.PI) / 180);
/** A ground point `dx`,`dy` metres east/north of the field's SW corner → pixel row/col. */
const [sx, sy] = toMercator(W, S);
const px = (dx: number, dy: number) => ({
    col: (sx + dx / k - O.x) / CHM_PIXEL_M,
    row: (O.y - (sy + dy / k)) / CHM_PIXEL_M,
});
const groundM = CHM_PIXEL_M * k; // ~0.87 m

/** Height at a pixel: the painted field. */
function height(row: number, col: number): number {
    // Back to ground metres from the SW corner.
    const dx = (O.x + col * CHM_PIXEL_M - sx) * k;
    const dy = (O.y - row * CHM_PIXEL_M - sy) * k;
    const near = (x: number, y: number, r: number) => (dx - x) ** 2 + (dy - y) ** 2 <= r * r;
    // A single tree: crown 10 m across. Classified, never suggested.
    if (near(100, 100, 5)) return 12;
    // A row of four crowns, 9 m across, centres 11 m apart (gaps of 2 m):
    // ~250 m² of canopy, over the 200 m² a suggestion needs.
    for (let i = 0; i < 4; i++) if (near(200 + i * 11, 300, 4.5)) return 9;
    // A hedge: 80 × 4 m.
    if (dx >= 300 && dx <= 380 && dy >= 100 && dy <= 104) return 3;
    // Woodland: 70 × 70 m = 0.49 ha.
    if (dx >= 380 && dx <= 450 && dy >= 300 && dy <= 370) return 15;
    // A speck: one ~1 m patch.
    if (near(50, 400, 0.6)) return 6;
    return 0;
}

describe('landscape features — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[landscape-features] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(groundM).toBeGreaterThan(0.8);
    });
});

describeFn('landscape features — real PostGIS', () => {
    const USER_ID = `lsf-user-${TAG}`;
    const ADMIN_A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const READER_B = makeRequestContext('READER', { tenantId: TENANT_B, userId: USER_ID });
    let parcelId = '';
    const tile = fakeChmTile(height);
    const meta = {
        type: 'FeatureCollection',
        features: [
            { type: 'Feature', properties: { acq_date: '2019-03-27' }, geometry: { type: 'Polygon', coordinates: [[[24.5, 43.3], [24.7, 43.3], [24.7, 43.5], [24.5, 43.5], [24.5, 43.3]]] } },
        ],
    };
    const deps = { fetchRange: tile.fetchRange, fetchJson: async () => meta };

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        // A real user, so the audit rows these writes produce can be written.
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        parcelId = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'field', 21, ST_Multi(ST_MakeEnvelope($4,$5,$6,$7,4326)), NOW(), NOW())`,
            parcelId, TENANT_A, loc.id, W, S, E, N,
        );
    });

    afterAll(async () => {
        await globalPrisma.landscapeFeature.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.landscapeFeatureScan.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('suggests the row and the hedge — and leaves out the single tree, the woodland and the speck', async () => {
        const r = await scanParcelLandscapeFeatures(ADMIN_A, parcelId, deps);
        expect(r.status).toBe('scanned');
        // 0.49 ha of woodland, give or take the pixel edge.
        expect(r.woodlandM2).toBeGreaterThan(4300);
        expect(r.woodlandM2).toBeLessThan(5300);

        const got = await getParcelLandscapeFeatures(ADMIN_A, parcelId);
        const kinds = got.features.map((f) => f.kind).sort();
        // No single tree (owner 2026-12-19: medium and large only).
        expect(kinds).toEqual(['HEDGEROW', 'TREE_ROW']);
        const row = got.features.find((f) => f.kind === 'TREE_ROW')!;
        expect(row.lengthM).toBeGreaterThan(38);
        expect(row.lengthM).toBeLessThan(48);
        expect(row.areaM2).toBeGreaterThanOrEqual(200);
        expect(row.maxHeightM).toBe(9);
        expect(row.imageryDate).toBe('2019-03-27');
        const hedge = got.features.find((f) => f.kind === 'HEDGEROW')!;
        expect(hedge.lengthM).toBeGreaterThan(75);
        expect(hedge.widthM).toBeLessThan(7);
        expect(got.features.every((f) => f.status === 'SUGGESTED' && f.source === 'meta-chm-v1')).toBe(true);
        expect(got.noCutting).toEqual({ from: '03-01', to: '07-31' });
        expect(got.attribution).toMatch(/Meta/);
    });

    it('reads only the rows under the field — not the tile', () => {
        const rows = [...tile.rowsRead];
        expect(rows.length).toBeGreaterThan(400);
        expect(rows.length).toBeLessThan(700);
    });

    it('an unchanged outline is not scanned again', async () => {
        expect((await scanParcelLandscapeFeatures(ADMIN_A, parcelId, deps)).status).toBe('unchanged');
    });

    it("a rescan keeps the farmer's decisions and never brings a deleted one back", async () => {
        const before = await getParcelLandscapeFeatures(ADMIN_A, parcelId);
        const row = before.features.find((f) => f.kind === 'TREE_ROW')!;
        const hedge = before.features.find((f) => f.kind === 'HEDGEROW')!;
        await decideLandscapeFeature(ADMIN_A, row.id, 'CONFIRMED');
        await decideLandscapeFeature(ADMIN_A, hedge.id, 'DELETED');

        await scanParcelLandscapeFeatures(ADMIN_A, parcelId, deps, { force: true });
        const after = await getParcelLandscapeFeatures(ADMIN_A, parcelId);
        expect(after.features.filter((f) => f.kind === 'TREE_ROW')).toEqual([expect.objectContaining({ id: row.id, status: 'CONFIRMED' })]);
        expect(after.features.some((f) => f.kind === 'HEDGEROW')).toBe(false);
    });

    it('a redrawn feature is the farmer\'s, confirmed, and measured again', async () => {
        const row = (await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features.find((f) => f.kind === 'TREE_ROW')!;
        await reshapeLandscapeFeature(ADMIN_A, row.id, {
            type: 'Polygon',
            coordinates: [[[24.6025, 43.4027], [24.6030, 43.4027], [24.6030, 43.4028], [24.6025, 43.4028], [24.6025, 43.4027]]],
        });
        const redrawn = (await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features.find((f) => f.id === row.id)!;
        expect(redrawn).toMatchObject({ status: 'CONFIRMED', source: 'farmer' });
        expect(redrawn.lengthM).toBeGreaterThan(35);
    });

    it('hides a single-tree or small suggestion written before the rule, but never a confirmed one', async () => {
        const insert = (kind: string, status: string, areaM2: number) => globalPrisma.$executeRawUnsafe(
            `INSERT INTO "LandscapeFeature" ("id","tenantId","parcelId","kind","status","geometry","areaM2","lengthM","widthM","maxHeightM","source","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4::"LandscapeFeatureKind",$5::"LandscapeFeatureStatus",ST_Multi(ST_MakeEnvelope(24.601,43.401,24.6011,43.4011,4326)),$6,10,8,7,'meta-chm-v1',NOW(),NOW())`,
            randomUUID(), TENANT_A, parcelId, kind, status, areaM2,
        );
        await insert('SINGLE_TREE', 'SUGGESTED', 80);
        await insert('TREE_GROUP', 'SUGGESTED', 150);
        await insert('SINGLE_TREE', 'CONFIRMED', 80);
        const got = await getParcelLandscapeFeatures(ADMIN_A, parcelId);
        expect(got.features.filter((f) => f.areaM2 < 200)).toEqual([expect.objectContaining({ kind: 'SINGLE_TREE', status: 'CONFIRMED' })]);
    });

    it('the farmer marks a hedge on the parcel (#3619): confirmed, theirs, measured, no height', async () => {
        // 80 × ~6 m along the field's south edge, inside it.
        const hedge = { type: 'Polygon' as const, coordinates: [[[24.6005, 43.4003], [24.6015, 43.4003], [24.6015, 43.40035], [24.6005, 43.40035], [24.6005, 43.4003]]] };
        const { id } = await createLandscapeFeature(ADMIN_A, parcelId, 'HEDGEROW', hedge);
        const f = (await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features.find((x) => x.id === id)!;
        expect(f).toMatchObject({ kind: 'HEDGEROW', status: 'CONFIRMED', source: 'farmer', maxHeightM: 0, imageryDate: null });
        expect(f.lengthM).toBeGreaterThan(75);
        expect(f.lengthM).toBeLessThan(85);
        expect(f.widthM).toBeLessThan(8);
    });

    it('a feature in the next field is refused; one 3 m outside the edge is the parcel\'s', async () => {
        const off = { type: 'Polygon' as const, coordinates: [[[24.61, 43.41], [24.611, 43.41], [24.611, 43.411], [24.61, 43.41]]] };
        await expect(createLandscapeFeature(ADMIN_A, parcelId, 'TREE_GROUP', off)).rejects.toMatchObject({ code: 'LANDSCAPE_FEATURE_OFF_PARCEL' });
        // Just south of S (43.4), ~3 m out.
        const edge = { type: 'Polygon' as const, coordinates: [[[24.602, 43.39996], [24.6022, 43.39996], [24.6022, 43.39998], [24.602, 43.39998], [24.602, 43.39996]]] };
        await expect(createLandscapeFeature(ADMIN_A, parcelId, 'SINGLE_TREE', edge)).resolves.toHaveProperty('id');
    });

    it('the kind can be changed, and the change is kept', async () => {
        const row = (await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features.find((f) => f.kind === 'TREE_ROW')!;
        await expect(setLandscapeFeatureKind(ADMIN_A, row.id, 'HEDGEROW')).resolves.toEqual({ id: row.id, kind: 'HEDGEROW' });
        expect((await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features.find((f) => f.id === row.id)!.kind).toBe('HEDGEROW');
    });

    it("another farm cannot read, decide or redraw this farm's features", async () => {
        await expect(getParcelLandscapeFeatures(READER_B, parcelId)).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
        const square = { type: 'Polygon' as const, coordinates: [[[24.601, 43.401], [24.6012, 43.401], [24.6012, 43.4012], [24.601, 43.401]]] };
        await expect(createLandscapeFeature(READER_B, parcelId, 'SINGLE_TREE', square)).rejects.toBeTruthy();
        const any = (await getParcelLandscapeFeatures(ADMIN_A, parcelId)).features[0]!;
        const ADMIN_B = makeRequestContext('ADMIN', { tenantId: TENANT_B, userId: USER_ID });
        await expect(decideLandscapeFeature(ADMIN_B, any.id, 'DELETED')).rejects.toMatchObject({ code: 'LANDSCAPE_FEATURE_NOT_FOUND' });
        await expect(reshapeLandscapeFeature(ADMIN_B, any.id, { type: 'Polygon', coordinates: [[[24.6, 43.4], [24.601, 43.4], [24.601, 43.401], [24.6, 43.4]]] }))
            .rejects.toMatchObject({ code: 'LANDSCAPE_FEATURE_NOT_FOUND' });
    });
});
