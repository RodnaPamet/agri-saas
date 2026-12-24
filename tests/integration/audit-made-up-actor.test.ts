/**
 * An audited write by a background job keeps its audit row (#3880).
 *
 * A job runs as `system` or `system:<job>`, which names no `User` row, and
 * `AuditLog.userId` is a foreign key: the insert failed with 23503 and the row
 * was lost while the write it describes committed. Every path that reaches the
 * writer is run twice, once as a job and once as a real person. The person is
 * the control: without it, a writer that dropped every actor would pass.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createHash, randomUUID } from 'crypto';

import { logEvent } from '@/app-layer/events/audit';
import { ingestReadings } from '@/app-layer/usecases/data-stream';
import { appendAuditEntry, verifyAuditChain } from '@/lib/audit/audit-writer';
import { AuditDetailsSchema } from '@/lib/audit/event-schema';
import { runWithAuditContext } from '@/lib/audit-context';
import { runInTenantContext } from '@/lib/db-context';
import { prisma } from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE, DB_URL } from './db-helper';

// No extensions: what this reads and creates writes no audit rows of its own.
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `t-mua-${randomUUID()}`;
const PERSON = `u-mua-${randomUUID()}`;
const JOB = 'system:memory-extract';

const ctxOf = (userId: string) => makeRequestContext('ADMIN', { tenantId: T, userId });

const rowsFor = (entityId: string) =>
    db.auditLog.findMany({
        where: { tenantId: T, entityId },
        select: { userId: true, actorType: true, detailsJson: true },
    });

describeFn('an actor id that names no person', () => {
    beforeAll(async () => {
        await createTenantWithDek({ id: T, name: 'mua', slug: T });
        const email = `${PERSON}@example.test`;
        await db.user.create({ data: { id: PERSON, email, emailHash: hashForLookup(email) } });
    });
    afterAll(async () => { await db.$disconnect(); });

    /** Each path writes about `entityId` as `userId`. */
    const PATHS: Array<[string, (userId: string, entityId: string) => Promise<unknown>]> = [
        ['logEvent, best effort', (userId, entityId) =>
            runInTenantContext(ctxOf(userId), (tx) => logEvent(tx, ctxOf(userId), {
                action: 'AI_COMPLETION', entityType: 'AiCall', entityId,
                detailsJson: { category: 'entity_lifecycle', entityName: 'AiCall', operation: 'created' },
            }))],
        ['logEvent, an entity whose row must not be lost', (userId, entityId) =>
            runInTenantContext(ctxOf(userId), (tx) => logEvent(tx, ctxOf(userId), {
                action: 'UPDATE', entityType: 'TenantMembership', entityId,
                detailsJson: { category: 'status_change', entityName: 'TenantMembership', toStatus: 'ACTIVE' },
            }))],
        ['the client extension, queued on the open transaction', (userId, entityId) =>
            runInTenantContext(ctxOf(userId), (tx) =>
                tx.location.create({ data: { id: entityId, tenantId: T, name: 'queued' } }))],
        ['the client extension, outside a transaction', async (userId, entityId) =>
            runWithAuditContext({ tenantId: T, actorUserId: userId }, () =>
                prisma.location.create({ data: { id: entityId, tenantId: T, name: 'alone' } }))],
        ['the writer itself, with prose and no structured details', (userId, entityId) =>
            appendAuditEntry({ tenantId: T, userId, entity: 'Task', entityId, action: 'UPDATE', details: 'prose' })],
    ];

    it.each(PATHS)('%s: the job keeps its row, and a person stays a person', async (_name, write) => {
        const byJob = `e-${randomUUID()}`;
        const byPerson = `e-${randomUUID()}`;
        await write(JOB, byJob);
        await write(PERSON, byPerson);

        const [job, ...moreJob] = await rowsFor(byJob);
        const [person, ...morePerson] = await rowsFor(byPerson);
        expect([moreJob, morePerson]).toEqual([[], []]);
        expect(job).toMatchObject({ userId: null, actorType: 'SYSTEM', detailsJson: { systemActor: JOB } });
        expect(person).toMatchObject({ userId: PERSON });
        expect(person!.detailsJson).not.toHaveProperty('systemActor');
        // The stored shape is still one the canonical schema accepts.
        expect(AuditDetailsSchema.safeParse(job!.detailsJson).success).toBe(true);
    });

    // One post, one chain row would let a device set the rate: a hundred posts
    // and the audit screen, which shows the newest hundred, holds no person.
    it('a device sending readings adds nothing to the audit trail, and setting it up does', async () => {
        const token = `tok-${randomUUID()}`;
        const stream = await runInTenantContext(ctxOf(PERSON), (tx) => tx.dataStream.create({
            data: {
                tenantId: T, key: 'probe', name: 'probe', kind: 'TEMPERATURE',
                ingestTokenHash: createHash('sha256').update(token).digest('hex'),
            },
        }));
        const before = await db.auditLog.count({ where: { tenantId: T } });
        for (const value of [1, 2, 3]) {
            await ingestReadings(stream.id, token, [{ recordedAt: new Date().toISOString(), value }]);
        }

        expect(await db.dataStreamReading.count({ where: { dataStreamId: stream.id } })).toBe(3);
        expect(await db.auditLog.count({ where: { tenantId: T } })).toBe(before);
        expect(await rowsFor(stream.id)).toEqual([expect.objectContaining({ userId: PERSON })]);
    });

    it('the chain verifies over both shapes, and covers which job it was', async () => {
        const chain = await verifyAuditChain(T, db);
        expect(chain).toMatchObject({ valid: true, unhashedEntries: 0 });
        expect(chain.hashedEntries).toBeGreaterThanOrEqual(PATHS.length * 2 + 1);
    });
});
