/**
 * A farm's own map markers (#3661), against a real database: added, listed
 * newest first, edited, moved and removed; the note encrypted at rest; a
 * point off the globe refused; a READER refused the writes; and another farm
 * seeing none of them and unable to change or remove one.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import {
    createFarmMarker,
    deleteFarmMarker,
    listFarmMarkers,
    updateFarmMarker,
} from '@/app-layer/usecases/farm-markers';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `fm-a-${TAG}`;
const TENANT_B = `fm-b-${TAG}`;

describe('farm markers — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[farm-markers] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('farm markers — real database', () => {
    const A = makeRequestContext('EDITOR', { tenantId: TENANT_A });
    const B = makeRequestContext('EDITOR', { tenantId: TENANT_B });
    /** A synthetic point — not anybody's field. */
    const POINT = { lat: 42.0, lon: 25.0 };

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
    });

    afterAll(async () => {
        await globalPrisma.farmMarker.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('adds markers and lists them newest first, with an empty note allowed', async () => {
        await createFarmMarker(A, { ...POINT, note: 'Синтетична бележка: мокро петно' });
        const second = await createFarmMarker(A, { lat: 42.001, lon: 25.001 });
        const list = await listFarmMarkers(A);
        expect(list.map((m) => m.id)[0]).toBe(second.id);
        expect(list).toHaveLength(2);
        expect(second.note).toBe('');
        expect(second.hasPhoto).toBe(false);
        expect(list[1]).toMatchObject({ lat: 42.0, lon: 25.0, note: 'Синтетична бележка: мокро петно' });
    });

    it('stores the note encrypted, as farm free text', async () => {
        const rows = await globalPrisma.$queryRawUnsafe<{ note: string }[]>(
            `SELECT "note" FROM "FarmMarker" WHERE "tenantId" = $1 AND "note" <> ''`,
            TENANT_A,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].note).toMatch(/^v[12]:/);
    });

    it('edits the note and moves the point', async () => {
        const [newest] = await listFarmMarkers(A);
        const edited = await updateFarmMarker(A, newest.id, { note: 'Камък', lat: 42.002, lon: 25.002 });
        expect(edited).toMatchObject({ note: 'Камък', lat: 42.002, lon: 25.002 });
        await expect(updateFarmMarker(A, newest.id, { lat: 42.003 })).rejects.toMatchObject({ code: 'MARKER_POINT_INVALID' });
    });

    it('refuses a point off the globe, and a reader', async () => {
        await expect(createFarmMarker(A, { lat: 91, lon: 25 })).rejects.toMatchObject({ code: 'MARKER_POINT_INVALID' });
        await expect(createFarmMarker(A, { lat: Number.NaN, lon: 25 })).rejects.toMatchObject({ code: 'MARKER_POINT_INVALID' });
        const reader = makeRequestContext('READER', { tenantId: TENANT_A });
        await expect(createFarmMarker(reader, POINT)).rejects.toThrow();
        expect((await listFarmMarkers(reader)).length).toBeGreaterThan(0);
    });

    it('lets a mechanisator read the markers and change none (#833)', async () => {
        const mech = makeRequestContext('MECHANISATOR', { tenantId: TENANT_A });
        expect((await listFarmMarkers(mech)).length).toBeGreaterThan(0);
        const [mine] = await listFarmMarkers(A);
        await expect(createFarmMarker(mech, POINT)).rejects.toThrow();
        await expect(updateFarmMarker(mech, mine.id, { note: 'x' })).rejects.toThrow();
        await expect(deleteFarmMarker(mech, mine.id)).rejects.toThrow();
        expect((await listFarmMarkers(A)).find((m) => m.id === mine.id)?.note).toBe(mine.note);
    });

    it('shows another farm none of them and lets it change none', async () => {
        expect(await listFarmMarkers(B)).toEqual([]);
        const [mine] = await listFarmMarkers(A);
        await expect(updateFarmMarker(B, mine.id, { note: 'x' })).rejects.toMatchObject({ code: 'MARKER_NOT_FOUND' });
        await expect(deleteFarmMarker(B, mine.id)).rejects.toMatchObject({ code: 'MARKER_NOT_FOUND' });
        expect((await listFarmMarkers(A)).map((m) => m.id)).toContain(mine.id);
    });

    it('removes a marker', async () => {
        const [mine] = await listFarmMarkers(A);
        await deleteFarmMarker(A, mine.id);
        expect((await listFarmMarkers(A)).map((m) => m.id)).not.toContain(mine.id);
    });
});
