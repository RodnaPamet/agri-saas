/**
 * What a map import leaves behind in the farm's storage: only the file the
 * location shows.
 */
process.env.STORAGE_PROVIDER = 'local';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const mockEnqueue = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: (...args: unknown[]) => mockEnqueue(...args),
}));
const mockSoil = jest.fn();
jest.mock('@/app-layer/usecases/soil', () => ({ enqueueParcelSoilFetch: (...a: unknown[]) => mockSoil(...a) }));

import type { PrismaClient } from '@prisma/client';

import type { SpatialImportJobPayload } from '@/app-layer/jobs/types';
import { runLocationSpatialImport } from '@/app-layer/jobs/spatial-import';
import type { RequestContext } from '@/app-layer/types';
import { stageLocationSpatialImport } from '@/app-layer/usecases/spatial-import';
import { registerEncryptionMiddleware } from '@/lib/db/encryption-middleware';
import { getPermissionsForRole } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { getStorageProvider } from '@/lib/storage';
import { computePermissions } from '@/lib/tenant-context';
import { readTenantStorageBytes } from '@/lib/upload/storage-quota';

import { prismaTestClient } from '../helpers/db';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const square = (ox: number, oy: number) => [[[ox, oy], [ox, oy + 0.01], [ox + 0.01, oy + 0.01], [ox + 0.01, oy], [ox, oy]]];
const bowtie = [[[0, 0], [0.01, 0.01], [0.01, 0], [0, 0.01], [0, 0]]];
const geojson = (coordinates: unknown) => Buffer.from(JSON.stringify({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { name: 'Test field' }, geometry: { type: 'Polygon', coordinates } }],
}));

describeFn('spatial import keeps only the file the location shows', () => {
    let db: PrismaClient;
    let ctx: RequestContext;
    let locationId = '';

    beforeAll(async () => {
        db = prismaTestClient();
        await db.$connect();
        registerEncryptionMiddleware(prisma);
    });
    beforeEach(async () => {
        mockSoil.mockReset();
        mockEnqueue.mockReset();
        mockEnqueue.mockResolvedValue({ id: 'job-1' });
        const s = `spclean-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const tenant = await createTenantWithDek({ name: 'Test', slug: s });
        const user = await db.user.create({ data: { email: `${s}@example.com`, name: 'Test' } });
        await db.tenantMembership.create({ data: { userId: user.id, tenantId: tenant.id, role: 'EDITOR', status: 'ACTIVE' } });
        locationId = (await db.location.create({ data: { tenantId: tenant.id, name: 'Test' } })).id;
        ctx = {
            requestId: s, userId: user.id, tenantId: tenant.id, role: 'EDITOR',
            permissions: computePermissions('EDITOR'), appPermissions: getPermissionsForRole('EDITOR'),
        };
    });
    afterAll(async () => { await db.$disconnect(); });

    async function stage(coordinates: unknown, askAboutMissing?: boolean): Promise<SpatialImportJobPayload> {
        await stageLocationSpatialImport(ctx, locationId, { filename: 'f.geojson', buffer: geojson(coordinates), askAboutMissing });
        return mockEnqueue.mock.calls.at(-1)![1] as SpatialImportJobPayload;
    }
    /** The rows the farm's quota counts, read as the quota reads them. */
    const rows = async () => (await db.fileRecord.findMany({
        where: { tenantId: ctx.tenantId, status: { notIn: ['DELETED', 'FAILED'] } },
    })).map((r) => r.id);
    const usedBytes = () => readTenantStorageBytes(db as never, ctx.tenantId);
    const stored = (p: SpatialImportJobPayload) => getStorageProvider().head(p.stagingPathKey).then(() => true, () => false);
    const shown = async () => (await db.location.findUniqueOrThrow({ where: { id: locationId } })).spatialFileId;

    it('a failed import leaves neither the object nor the row', async () => {
        const p = await stage(bowtie);
        // The control: it was there to be deleted.
        expect(await stored(p)).toBe(true);
        expect(await rows()).toEqual([p.stagingFileRecordId]);
        expect(await usedBytes()).toBeGreaterThan(0);

        await expect(runLocationSpatialImport(p)).rejects.toMatchObject({ code: 'SPATIAL_GEOMETRY_INVALID' });
        expect(await stored(p)).toBe(false);
        expect(await rows()).toEqual([]);
        expect(await usedBytes()).toBe(0);
    });

    it('a second import replaces the first file, and a later failure keeps the one shown', async () => {
        const first = await stage(square(0, 0));
        await runLocationSpatialImport(first);
        expect(await stored(first)).toBe(true);

        const second = await stage(square(0, 0.02));
        await runLocationSpatialImport(second);
        expect(await stored(first)).toBe(false);
        expect(await stored(second)).toBe(true);
        expect(await rows()).toEqual([second.stagingFileRecordId]);

        const bad = await stage(bowtie);
        await expect(runLocationSpatialImport(bad)).rejects.toBeDefined();
        expect(await shown()).toBe(second.stagingFileRecordId);
        expect(await stored(second)).toBe(true);
    });

    it('stops before it marks a field as missing, when asked to, and changes nothing (#3973)', async () => {
        const first = await stage(square(0, 0));
        await runLocationSpatialImport(first);
        const fields = () => db.parcel.findMany({
            where: { tenantId: ctx.tenantId, locationId }, orderBy: { id: 'asc' }, select: { id: true, absentFromImportAt: true },
        });
        const before = await fields();
        expect(before).toHaveLength(1);

        // Another block's file: it holds none of this one's fields.
        const wrong = await stage(square(1, 1), true);
        await expect(runLocationSpatialImport(wrong)).rejects.toMatchObject({
            code: 'SPATIAL_IMPORT_LEAVES_OUT', params: { count: 1, total: 1 },
        });
        expect(await fields()).toEqual(before);
        expect(await shown()).toBe(first.stagingFileRecordId);
        expect(await stored(wrong)).toBe(false);

        // The same field again leaves nothing out, so nobody is asked.
        await runLocationSpatialImport(await stage(square(0, 0), true));
        expect(await fields()).toEqual(before);

        // The person said yes, or the app is one that cannot ask.
        await runLocationSpatialImport(await stage(square(1, 1)));
        const after = await fields();
        expect(after).toHaveLength(2);
        expect(after.filter((field) => field.absentFromImportAt !== null).map(({ id }) => id)).toEqual([before[0]!.id]);
        // What is marked already is not asked about again.
        await runLocationSpatialImport(await stage(square(1, 1), true));
    });

    it('a file another location shows is not deleted', async () => {
        const first = await stage(square(0, 0));
        await runLocationSpatialImport(first);
        await db.location.create({ data: { tenantId: ctx.tenantId, name: 'Copy', spatialFileId: first.stagingFileRecordId } });
        await runLocationSpatialImport(await stage(square(0, 0.02)));
        expect(await stored(first)).toBe(true);
        expect(await rows()).toHaveLength(2);
    });

    it('an error after the import was saved does not delete the file it saved', async () => {
        mockSoil.mockRejectedValue(new Error('queue is down'));
        const p = await stage(square(0, 0));
        await expect(runLocationSpatialImport(p)).rejects.toThrow('queue is down');
        expect(await shown()).toBe(p.stagingFileRecordId);
        expect(await stored(p)).toBe(true);
    });

    it('a file that could not be queued does not stay', async () => {
        mockEnqueue.mockRejectedValue(new Error('no redis'));
        await expect(stage(square(0, 0))).rejects.toThrow('no redis');
        expect(await rows()).toEqual([]);
        expect(await stored({ stagingPathKey: mockEnqueue.mock.calls[0][1].stagingPathKey } as SpatialImportJobPayload)).toBe(false);
    });
});
