/**
 * Key rotation runs beside live traffic, and never writes over what somebody
 * else has just written.
 *
 * Every rotation path reads a ciphertext, re-encrypts it and writes it back.
 * Each case here puts another writer between the read and the write, with a
 * real row lock: the other transaction holds an uncommitted change, the
 * rotation reads the old value and blocks on its UPDATE, and then the change
 * commits. The committed value must be the one that stays.
 */
import type { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'crypto';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { runKeyRotation } from '@/app-layer/jobs/key-rotation';
import { runTenantDekRotation } from '@/app-layer/jobs/tenant-dek-rotation';
import { rewrapTenantDeks, sweepGlobalKeyRotation } from '@/app-layer/usecases/global-key-rotation';
import {
    _resetKeyCache, decryptField, decryptWithKey, encryptField, encryptWithKey,
} from '@/lib/security/encryption';
import { generateDek, unwrapDek, wrapDek } from '@/lib/security/tenant-keys';
import { _resetTenantDekCache } from '@/lib/security/tenant-key-manager';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('key rotation beside another writer', () => {
    const prisma: PrismaClient = prismaTestClient();
    const saved = { ...process.env };
    let userId = '';

    beforeAll(async () => {
        const user = await prisma.user.create({ data: { email: `rot-${randomUUID()}@example.test` } });
        userId = user.id;
    });
    beforeEach(() => _resetTenantDekCache());
    afterEach(() => {
        process.env = { ...saved };
        _resetKeyCache();
    });
    afterAll(async () => {
        // The worker database is shared: leave no ciphertext under keys that
        // exist only here. The tenants stay, held by their audit rows.
        await prisma.task.deleteMany({ where: { createdByUserId: userId } });
        await prisma.$executeRawUnsafe(
            `UPDATE "Tenant" SET "encryptedDek" = NULL, "previousEncryptedDek" = NULL WHERE id LIKE 't-race-%'`);
        await prisma.$disconnect();
    });

    async function tenantWith(dek: Buffer | null, previous?: Buffer): Promise<string> {
        const id = `t-race-${randomUUID()}`;
        await prisma.$executeRawUnsafe(
            `INSERT INTO "Tenant"(id, name, slug, "encryptedDek", "previousEncryptedDek", "updatedAt")
             VALUES ($1, 'Race', $1, $2, $3, NOW())`,
            id, dek ? wrapDek(dek) : null, previous ? wrapDek(previous) : null);
        return id;
    }

    /** A task whose stored `resolution` is exactly this ciphertext. */
    async function taskWith(tenantId: string, resolution: string): Promise<string> {
        const task = await prisma.task.create({
            data: { tenantId, createdByUserId: userId, title: 'race', type: 'TASK' } });
        await prisma.$executeRawUnsafe(`UPDATE "Task" SET resolution = $1 WHERE id = $2`, resolution, task.id);
        return task.id;
    }

    async function stored(table: 'Task' | 'Tenant', column: string, id: string): Promise<string> {
        const [row] = await prisma.$queryRawUnsafe<Array<{ v: string }>>(
            `SELECT "${column}" AS v FROM "${table}" WHERE id = $1`, id);
        return row.v;
    }

    /** Hold `sql` uncommitted until `rotation` is blocked behind it, then commit. */
    async function commitUnder<T>(sql: string, params: unknown[], rotation: () => Promise<T>): Promise<T> {
        let running!: Promise<T>;
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(sql, ...params);
            const [{ pid }] = await tx.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid');
            running = rotation();
            running.catch(() => undefined);
            for (let i = 0; ; i++) {
                const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
                    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, pid);
                if (n > 0) break;
                // The control: without a blocked rotation there was no race to test.
                if (i > 400) throw new Error('the rotation never reached the held row');
                await new Promise((r) => setTimeout(r, 25));
            }
        }, { timeout: 20_000 });
        return running;
    }

    it('a data key swapped in during the re-wrap stays, and is the one re-wrapped', async () => {
        const newDek = generateDek();
        const tenantId = await tenantWith(generateDek());
        const swapped = wrapDek(newDek);

        const result = await commitUnder(
            `UPDATE "Tenant" SET "encryptedDek" = $1 WHERE id = $2`, [swapped, tenantId],
            () => runKeyRotation({ tenantId, initiatedByUserId: userId }));

        expect(result).toMatchObject({ dekRewrapped: true, totalErrors: 0 });
        const now = await stored('Tenant', 'encryptedDek', tenantId);
        expect(unwrapDek(now).equals(newDek)).toBe(true);
        expect(now).not.toBe(swapped);
    }, 30_000);

    it('the deployment-wide re-wrap leaves a data key swapped in under it', async () => {
        const useKeys = (primary: string, previous?: string) => {
            process.env.DATA_ENCRYPTION_KEY = primary;
            if (previous) process.env.DATA_ENCRYPTION_KEY_PREVIOUS = previous;
            _resetKeyCache();
        };
        const [oldKek, newKek] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
        useKeys(oldKek);
        const tenantId = await tenantWith(generateDek());
        useKeys(newKek, oldKek);
        const swapped = wrapDek(generateDek());

        await commitUnder(
            `UPDATE "Tenant" SET "encryptedDek" = $1 WHERE id = $2`, [swapped, tenantId], () => rewrapTenantDeks());
        expect(await stored('Tenant', 'encryptedDek', tenantId)).toBe(swapped);
    }, 30_000);

    it('text saved during the tenant v1 pass stays', async () => {
        const tenantId = await tenantWith(null);
        const taskId = await taskWith(tenantId, encryptField('before'));
        const other = await taskWith(tenantId, encryptField('untouched'));

        const result = await commitUnder(
            `UPDATE "Task" SET resolution = $1 WHERE id = $2`, [encryptField('saved since'), taskId],
            () => runKeyRotation({ tenantId, initiatedByUserId: userId }));

        expect(decryptField(await stored('Task', 'resolution', taskId))).toBe('saved since');
        // The control: the pass did run, and rewrote the row nobody touched.
        expect(decryptField(await stored('Task', 'resolution', other))).toBe('untouched');
        expect(result).toMatchObject({ totalScanned: 2, totalRewritten: 1, totalErrors: 0 });
    }, 30_000);

    it('text saved during the tenant data-key pass stays', async () => {
        const [dek, previous] = [generateDek(), generateDek()];
        const tenantId = await tenantWith(dek, previous);
        const taskId = await taskWith(tenantId, encryptWithKey(previous, 'before'));

        await commitUnder(
            `UPDATE "Task" SET resolution = $1 WHERE id = $2`, [encryptWithKey(dek, 'saved since'), taskId],
            () => runTenantDekRotation({ tenantId, initiatedByUserId: userId }));
        expect(decryptWithKey(dek, await stored('Task', 'resolution', taskId))).toBe('saved since');
    }, 30_000);

    it('text saved during the deployment-wide sweep stays', async () => {
        const [oldKek, newKek] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
        const tenantId = await tenantWith(null);
        process.env.DATA_ENCRYPTION_KEY = oldKek;
        _resetKeyCache();
        const before = encryptField('before');
        process.env.DATA_ENCRYPTION_KEY = saved.DATA_ENCRYPTION_KEY;
        _resetKeyCache();
        const taskId = await taskWith(tenantId, before);
        process.env.DATA_ENCRYPTION_KEY = newKek;
        process.env.DATA_ENCRYPTION_KEY_PREVIOUS = oldKek;
        _resetKeyCache();

        await commitUnder(
            `UPDATE "Task" SET resolution = $1 WHERE id = $2`, [encryptField('saved since'), taskId],
            () => sweepGlobalKeyRotation({ only: [{ model: 'Task', column: 'resolution' }] }));
        expect(decryptField(await stored('Task', 'resolution', taskId))).toBe('saved since');
    }, 30_000);

    it('the tenant v1 pass ends, and visits each row once, when rows outnumber a batch', async () => {
        const tenantId = await tenantWith(null);
        const texts = ['one', 'two', 'three', 'four', 'five'];
        const ids: string[] = [];
        for (const text of texts) ids.push(await taskWith(tenantId, encryptField(text)));
        // One unreadable value, so a failed row cannot hold the cursor back.
        await taskWith(tenantId, 'v1:not-a-ciphertext');

        const result = await runKeyRotation({ tenantId, initiatedByUserId: userId, batchSize: 2 });

        expect(result).toMatchObject({ totalScanned: 6, totalRewritten: 5, totalErrors: 1 });
        for (const [i, id] of ids.entries()) {
            expect(decryptField(await stored('Task', 'resolution', id))).toBe(texts[i]);
        }
    }, 30_000);
});
