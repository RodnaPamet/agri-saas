/**
 * Beekeepers' notices for ЕПОРД (#3620), against a real PostGIS: a field
 * split between two fake МЗХ blocks, a sliver of a third, and a parcel with
 * no outline; prepared, kept, marked submitted, deleted, and isolated.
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
import {
    createEpordNotice,
    deleteEpordNotice,
    getEpordNotice,
    listEpordNotices,
    markEpordBlockSubmitted,
    previewEpordNotice,
} from '@/app-layer/usecases/epord-notices';
import type { OrthoBlocks } from '@/app-layer/usecases/ortho-imagery';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `epn-a-${TAG}`;
const TENANT_B = `epn-b-${TAG}`;

// The field: 24.600–24.606 E, 43.400–43.404 N (~485 × 445 m, ~216 дка).
const W = 24.6, S = 43.4, E = 24.606, N = 43.404;
const box = (w: number, s: number, e: number, n: number) => ({
    type: 'Polygon',
    coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
});
/** West half, east half (overrunning the field), and a 2 m sliver past the east edge. */
const BLOCKS: OrthoBlocks = {
    year: 2025,
    truncated: false,
    features: [
        { id: '20898-149-1', usage: null, usageCode: null, geometry: box(24.6, 43.399, 24.603, 43.405) },
        { id: '20898-149-2', usage: null, usageCode: null, geometry: box(24.603, 43.399, 24.61, 43.405) },
        { id: '20898-149-3', usage: null, usageCode: null, geometry: box(24.60597, 43.399, 24.62, 43.405) },
    ],
};

const NOW = new Date('2026-12-20T10:00:00Z');
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();

describe('ЕПОРД notices — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[epord-notices] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(BLOCKS.features).toHaveLength(3);
    });
});

describeFn('ЕПОРД notices — real PostGIS', () => {
    const USER_ID = `epn-user-${TAG}`;
    const ADMIN_A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const ADMIN_B = makeRequestContext('ADMIN', { tenantId: TENANT_B, userId: USER_ID });
    let fieldId = '';
    let bareId = '';
    let farId = '';
    const asked: unknown[] = [];
    const deps = {
        now: NOW,
        fetchBlocks: async (_ctx: unknown, bbox: unknown) => {
            asked.push(bbox);
            return BLOCKS;
        },
    } as never;

    const input = () => ({
        startAt: hours(5 * 24),
        endAt: hours(5 * 24 + 4),
        parcelIds: [fieldId, bareId],
        products: [{ productName: 'Децис 100 ЕК', dosePerDka: 7.5, doseUnit: 'мл' }],
    });

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        fieldId = randomUUID();
        bareId = randomUUID();
        farId = randomUUID();
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","cropType","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'Нива 1','Пшеница', 21.6, ST_Multi(ST_MakeEnvelope($4,$5,$6,$7,4326)), NOW(), NOW())`,
            fieldId, TENANT_A, loc.id, W, S, E, N,
        );
        // A second field, 8 km east: inside none of the blocks above.
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","cropType","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,'Нива 2','Пшеница', 21.6, ST_Multi(ST_MakeEnvelope(24.7,43.4,24.706,43.404,4326)), NOW(), NOW())`,
            farId, TENANT_A, loc.id,
        );
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","createdAt","updatedAt")
             VALUES ($1,$2,$3,'Без очертание', 1, NOW(), NOW())`,
            bareId, TENANT_A, loc.id,
        );
    });

    afterAll(async () => {
        await globalPrisma.epordNotice.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('says when part of the time is outside the hours for insecticides (#4120)', async () => {
        const at = async (startAt: string, endAt: string) => (await previewEpordNotice(ADMIN_A, { ...input(), startAt, endAt }, deps)).insecticideHours;
        // 28 December in Sofia: UTC+2, and the sun sets a little before five.
        expect(await at('2026-12-28T10:00:00Z', '2026-12-28T12:00:00Z')).toMatchObject({ sunset: expect.stringMatching(/^1[67]:\d\d$/) });
        expect(await at('2026-12-28T04:00:00Z', '2026-12-28T08:00:00Z')).toBeNull();
        // From 17:00 the sun is down over the field, and the one with no outline may lie where it is not (#4136).
        expect(await at('2026-12-28T15:00:00Z', '2026-12-29T08:00:00Z')).toMatchObject({ unverified: true });
        const mapped = { ...input(), parcelIds: [farId, fieldId], startAt: '2026-12-28T15:00:00Z', endAt: '2026-12-29T08:00:00Z' };
        expect((await previewEpordNotice(ADMIN_A, mapped, deps)).insecticideHours).toBeNull();
    });

    it('splits the field by ФБ, drops the sliver, and names the parcel it could not place', async () => {
        asked.length = 0;
        const p = await previewEpordNotice(ADMIN_A, input(), deps);
        expect(p.window.state).toBe('open');
        expect(p.timeProblem).toBeNull();
        expect(p.blocks.map((b) => b.blockId)).toEqual(['20898-149-1', '20898-149-2']);
        const total = p.blocks.reduce((s, b) => s + b.areaDka, 0);
        expect(total).toBeGreaterThan(205);
        expect(total).toBeLessThan(225);
        for (const b of p.blocks) {
            expect(b.areaDka).toBeGreaterThan(100);
            expect(b.crops).toEqual(['Пшеница']);
            expect(b.parcels).toEqual([{ id: fieldId, name: 'Нива 1' }]);
        }
        expect(p.unplaced).toEqual([{ id: bareId, name: 'Без очертание' }]);
        expect(p.blocksUnavailable).toBe(false);
        expect(p.epordUrl).toBe('https://epord.bfsa.bg');
        // Asked once, for the placed parcel only.
        expect(asked).toHaveLength(1);
    });

    it('refuses a start within 72 hours, and times ЕПОРД would refuse', async () => {
        await expect(createEpordNotice(ADMIN_A, { ...input(), startAt: hours(48), endAt: hours(50) }, deps))
            .rejects.toMatchObject({ code: 'EPORD_TOO_LATE' });
        await expect(createEpordNotice(ADMIN_A, { ...input(), endAt: hours(5 * 24 + 30) }, deps))
            .rejects.toMatchObject({ code: 'EPORD_TIME_INVALID' });
    });

    it('says МЗХ did not answer rather than "no block"', async () => {
        const failing = { now: NOW, fetchBlocks: async () => { throw new Error('upstream 503'); } } as never;
        const p = await previewEpordNotice(ADMIN_A, input(), failing);
        expect(p.blocks).toEqual([]);
        expect(p.blocksUnavailable).toBe(true);
        await expect(createEpordNotice(ADMIN_A, input(), failing)).rejects.toMatchObject({ code: 'EPORD_BLOCKS_UNAVAILABLE' });
    });

    it('refuses to keep a notice when МЗХ answered for only some of the parcels', async () => {
        const before = await globalPrisma.epordNotice.count({ where: { tenantId: TENANT_A } });
        // The west parcel's lookup fails, the main field's is complete.
        const partial = {
            now: NOW,
            fetchBlocks: async (_ctx: unknown, bbox: { west: number }) => {
                if (bbox.west > 24.65) throw new Error('upstream 503');
                return BLOCKS;
            },
        } as never;
        const two = { ...input(), parcelIds: [fieldId, farId] };
        const p = await previewEpordNotice(ADMIN_A, two, partial);
        expect(p.blocks).toHaveLength(2);
        expect(p.blocksUnavailable).toBe(true);
        // Not read is not the same as "in no block".
        expect(p.outsideBlocks).toEqual([]);
        await expect(createEpordNotice(ADMIN_A, two, partial)).rejects.toMatchObject({ code: 'EPORD_BLOCKS_UNAVAILABLE' });
        const cut = { now: NOW, fetchBlocks: async () => ({ ...BLOCKS, truncated: true }) } as never;
        await expect(createEpordNotice(ADMIN_A, input(), cut)).rejects.toMatchObject({ code: 'EPORD_BLOCKS_UNAVAILABLE' });
        expect(await globalPrisma.epordNotice.count({ where: { tenantId: TENANT_A } })).toBe(before);
        expect(await globalPrisma.auditLog.count({ where: { tenantId: TENANT_A, action: 'EPORD_NOTICE_PREPARED' } })).toBe(0);
    });

    it('names a parcel that lies in no ФБ when МЗХ answered for all of them', async () => {
        const p = await previewEpordNotice(ADMIN_A, { ...input(), parcelIds: [fieldId, farId] }, deps);
        expect(p.blocksUnavailable).toBe(false);
        expect(p.outsideBlocks).toEqual([{ id: farId, name: 'Нива 2' }]);
        expect(p.unplaced).toEqual([]);
    });

    it('keeps the notice, marks one ФБ submitted and back, and lists it', async () => {
        const created = await createEpordNotice(ADMIN_A, input(), deps);
        expect(created.blocks).toHaveLength(2);
        expect(created.blocks.every((b) => b.submittedAt === null)).toBe(true);
        expect(created.products).toEqual([{ productName: 'Децис 100 ЕК', pppRegistrationNo: null, dosePerDka: 7.5, doseUnit: 'мл' }]);

        const marked = await markEpordBlockSubmitted(ADMIN_A, created.id, '20898-149-2', true, { now: NOW });
        expect(marked.blocks.find((b) => b.blockId === '20898-149-2')!.submittedAt).toBe(NOW.toISOString());
        expect(marked.blocks.find((b) => b.blockId === '20898-149-1')!.submittedAt).toBeNull();
        const unmarked = await markEpordBlockSubmitted(ADMIN_A, created.id, '20898-149-2', false, { now: NOW });
        expect(unmarked.blocks.every((b) => b.submittedAt === null)).toBe(true);
        await expect(markEpordBlockSubmitted(ADMIN_A, created.id, 'not-a-block', true))
            .rejects.toMatchObject({ code: 'EPORD_BLOCK_NOT_FOUND' });

        const listed = await listEpordNotices(ADMIN_A, { now: NOW });
        expect(listed.map((n) => n.id)).toContain(created.id);
    });

    it('another farm sees none of it — and a positive control that the farm itself does', async () => {
        const created = await createEpordNotice(ADMIN_A, input(), deps);
        expect((await getEpordNotice(ADMIN_A, created.id)).id).toBe(created.id);
        await expect(getEpordNotice(ADMIN_B, created.id)).rejects.toMatchObject({ code: 'EPORD_NOTICE_NOT_FOUND' });
        expect(await listEpordNotices(ADMIN_B, { now: NOW })).toEqual([]);
        await expect(deleteEpordNotice(ADMIN_B, created.id)).rejects.toMatchObject({ code: 'EPORD_NOTICE_NOT_FOUND' });
        await expect(previewEpordNotice(ADMIN_B, input(), deps)).rejects.toMatchObject({ code: 'EPORD_PARCEL_NOT_FOUND' });
        await deleteEpordNotice(ADMIN_A, created.id);
        await expect(getEpordNotice(ADMIN_A, created.id)).rejects.toMatchObject({ code: 'EPORD_NOTICE_NOT_FOUND' });
    });
});
