/**
 * The per-farm storage ceiling and the clean-up around it, against Postgres.
 *
 * The lock is the part a mocked database cannot show: two uploads that each
 * fit, and do not fit together, must not both be admitted.
 */
process.env.STORAGE_PROVIDER = 'local';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const mockLimit: { bytes: number | undefined } = { bytes: undefined };
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    // `env` is a Proxy with no own keys, so it is wrapped rather than spread.
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, key) =>
                key === 'TENANT_STORAGE_LIMIT_BYTES' ? mockLimit.bytes : Reflect.get(target, key),
        }),
    };
});

import { DB_AVAILABLE } from './db-helper';
import { prisma } from '@/lib/prisma';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { getStorageProvider } from '@/lib/storage';
import { getPermissionsForRole } from '@/lib/permissions';
import { computePermissions } from '@/lib/tenant-context';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import { uploadEvidenceFile } from '@/app-layer/usecases/evidence';
import { uploadLogEntryPhoto } from '@/app-layer/usecases/journal';
import { uploadCostInvoice } from '@/app-layer/usecases/cost-entry';
import {
    DEFAULT_TENANT_STORAGE_LIMIT_BYTES,
    assertTenantStorageRoom,
    recordingStoredObjects,
    tenantStorageLimitBytes,
} from '@/lib/upload/storage-quota';
import type { RequestContext } from '@/app-layer/types';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const RUN = `quota-${Date.now()}`;

let counter = 0;
/** A text file of exactly `size` bytes, different from every other one. */
function textFile(size: number): File {
    return new File([`${++counter}`.padEnd(size, 'x')], `note-${counter}.txt`, { type: 'text/plain' });
}

describeFn('the per-farm storage ceiling', () => {
    let userId: string;
    const tenants: string[] = [];

    async function farm(): Promise<RequestContext> {
        const t = await createTenantWithDek({ name: RUN, slug: `${RUN}-${tenants.length}` });
        tenants.push(t.id);
        await prisma.tenantMembership.create({
            data: { tenantId: t.id, userId, role: 'ADMIN', status: 'ACTIVE' },
        });
        return {
            requestId: RUN,
            userId,
            tenantId: t.id,
            role: 'ADMIN',
            permissions: computePermissions('ADMIN'),
            appPermissions: getPermissionsForRole('ADMIN'),
        } as RequestContext;
    }

    const record = (ctx: RequestContext, pathKey: string, sizeBytes: number) =>
        runInTenantContext(ctx, (db) =>
            FileRepository.createPending(db, ctx, {
                pathKey, sizeBytes, originalName: 'a.txt', mimeType: 'text/plain', sha256: pathKey,
            }),
        );
    const rows = (ctx: RequestContext) => prisma.fileRecord.count({ where: { tenantId: ctx.tenantId } });

    beforeAll(async () => {
        const user = await prisma.user.create({ data: { email: `${RUN}@example.test`, name: 'Quota' } });
        userId = user.id;
    });

    beforeEach(() => {
        mockLimit.bytes = undefined;
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        // Rows are left to the per-worker database; only the pool is ours.
        await prisma.$disconnect();
    });

    it('defaults to 5 GiB and ignores a value that is not a ceiling', () => {
        expect(tenantStorageLimitBytes()).toBe(5 * 1024 ** 3);
        mockLimit.bytes = 0;
        expect(tenantStorageLimitBytes()).toBe(DEFAULT_TENANT_STORAGE_LIMIT_BYTES);
        mockLimit.bytes = 10;
        expect(tenantStorageLimitBytes()).toBe(10);
    });

    it('refuses a full farm before writing, with the numbers, and leaves other farms alone', async () => {
        const ctx = await farm();
        const neighbour = await farm();
        mockLimit.bytes = 1000;
        await uploadEvidenceFile(ctx, textFile(900), {});
        const write = jest.spyOn(getStorageProvider(), 'write');

        await expect(uploadEvidenceFile(ctx, textFile(200), {})).rejects.toMatchObject({
            code: 'STORAGE_QUOTA_EXCEEDED',
            status: 413,
            params: { usedBytes: '900', limitBytes: '1000', incomingBytes: '200' },
        });
        expect(write).not.toHaveBeenCalled();
        expect(await rows(ctx)).toBe(1);

        // Exactly full is allowed, and the sum is per farm.
        await uploadEvidenceFile(ctx, textFile(100), {});
        await uploadEvidenceFile(neighbour, textFile(900), {});
    });

    it('admits only what fits when uploads arrive together', async () => {
        const ctx = await farm();
        mockLimit.bytes = 1000;
        const results = await Promise.allSettled(
            [0, 1, 2, 3, 4].map((i) => record(ctx, `tenants/${ctx.tenantId}/race-${i}`, 400)),
        );
        const refused = results.filter((r) => r.status === 'rejected');
        expect(results.length - refused.length).toBe(2);
        for (const r of refused) {
            expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'STORAGE_QUOTA_EXCEEDED' });
        }
        expect(await rows(ctx)).toBe(2);
    });

    it('counts a soft-deleted file, and stops counting one whose bytes are gone', async () => {
        const ctx = await farm();
        mockLimit.bytes = 1000;
        const kept = await record(ctx, `tenants/${ctx.tenantId}/kept`, 800);
        await prisma.fileRecord.update({ where: { id: kept.id }, data: { deletedAt: new Date() } });
        await expect(assertTenantStorageRoom(ctx.tenantId, 300)).rejects.toMatchObject({
            code: 'STORAGE_QUOTA_EXCEEDED',
        });
        await prisma.$executeRaw`UPDATE "FileRecord" SET "status" = 'DELETED' WHERE "id" = ${kept.id}`;
        await expect(assertTenantStorageRoom(ctx.tenantId, 300)).resolves.toBeUndefined();
    });

    it.each<[string, string, (ctx: RequestContext) => Promise<unknown>]>([
        ['a journal entry', 'JOURNAL_ENTRY_NOT_FOUND', (c) => uploadLogEntryPhoto(c, 'missing', textFile(50))],
        ['a cost entry', 'COST_ENTRY_NOT_FOUND', (c) => uploadCostInvoice(c, 'missing', textFile(50))],
        ['an evidence task', 'INVALID_TASK', (c) => uploadEvidenceFile(c, textFile(50), { taskId: 'missing' })],
        ['an evidence asset', 'INVALID_ASSET', (c) => uploadEvidenceFile(c, textFile(50), { assetId: 'missing' })],
        [
            'an evidence owner',
            'TARGET_USER_NOT_IN_TENANT',
            (c) => uploadEvidenceFile(c, textFile(50), { ownerUserId: 'missing' }),
        ],
    ])('writes nothing for %s that is not on this farm', async (_what, code, upload) => {
        const ctx = await farm();
        const write = jest.spyOn(getStorageProvider(), 'write');
        await expect(upload(ctx)).rejects.toMatchObject({ code });
        expect(write).not.toHaveBeenCalled();
    });

    it('deletes the object when recording it fails, and keeps one a row names', async () => {
        const ctx = await farm();
        const storage = getStorageProvider();
        const orphan = `tenants/${ctx.tenantId}/evidence/orphan.txt`;
        const named = `tenants/${ctx.tenantId}/evidence/named.txt`;
        await storage.write(orphan, Buffer.from('a'));
        await storage.write(named, Buffer.from('b'));

        // The transaction rolls back.
        await expect(
            recordingStoredObjects(ctx.tenantId, [orphan], () =>
                runInTenantContext(ctx, async (db) => {
                    await FileRepository.createPending(db, ctx, {
                        pathKey: orphan, sizeBytes: 1, originalName: 'a', mimeType: 'text/plain', sha256: 'a',
                    });
                    throw new Error('later step failed');
                }),
            ),
        ).rejects.toThrow('later step failed');
        expect(await storage.head(orphan).catch(() => null)).toBeNull();

        // The write landed and only its answer was lost.
        await expect(
            recordingStoredObjects(ctx.tenantId, [named], async () => {
                await record(ctx, named, 1);
                throw new Error('connection lost');
            }),
        ).rejects.toThrow('connection lost');
        expect(await storage.head(named)).toBeTruthy();
    });

    it('a refusal decided under the lock leaves no object behind', async () => {
        const ctx = await farm();
        mockLimit.bytes = 1000;
        const written: string[] = [];
        const storage = getStorageProvider();
        const real = storage.write.bind(storage);
        jest.spyOn(storage, 'write').mockImplementation(async (key, body, opts) => {
            const out = await real(key, body, opts);
            written.push(key);
            // Another upload takes the room after this one passed the early check.
            await record(ctx, `${key}-rival`, 900);
            return out;
        });
        await expect(uploadEvidenceFile(ctx, textFile(500), {})).rejects.toMatchObject({
            code: 'STORAGE_QUOTA_EXCEEDED',
        });
        expect(written).toHaveLength(1);
        expect(await storage.head(written[0]).catch(() => null)).toBeNull();
    });
});
