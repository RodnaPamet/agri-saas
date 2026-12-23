/**
 * The audit trail names the encrypted field that changed and never its value.
 *
 * Integration, because the thing under test is the ORDER of the Prisma
 * extensions: audit is the outermost one, so it is handed plaintext, and a
 * double cannot report that. Each case reads the audit row back with a bare
 * client and pairs the absence with two controls — `changedFields` names the
 * field, and the business column really holds ciphertext.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { runInTenantContext } from '@/lib/db-context';
import { logEvent } from '@/app-layer/events/audit';
import { recordLeasePayment } from '@/app-layer/usecases/lease-payment';
import { createTask, setTaskStatus, updateTask } from '@/app-layer/usecases/task';
import { reviewEvidence } from '@/app-layer/usecases/evidence';
import { AuditLogRepository } from '@/app-layer/repositories/AuditLogRepository';
import { computeEntryHash } from '@/lib/audit/canonical-hash';
import { AuditDetailsSchema } from '@/lib/audit/event-schema';
import { verifyTenantChain } from '@/lib/audit/verify';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';

const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `apv-${randomUUID().slice(0, 8)}`;
const MARKER = `private-${randomUUID()}`;
let userId = '';
let leaseId = '';

const ctx = () => makeRequestContext('OWNER', { userId, tenantId: TAG, tenantSlug: TAG });

const auditRows = (entity: string) =>
    raw.auditLog.findMany({ where: { tenantId: TAG, entity }, orderBy: { createdAt: 'asc' } });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await raw.tenant.create({ data: { id: TAG, name: TAG, slug: TAG } });
    const email = `${TAG}@example.test`;
    userId = (await raw.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    await raw.tenantMembership.create({ data: { tenantId: TAG, userId, role: 'OWNER', status: 'ACTIVE' } });

    // A row as it was written BEFORE this rule: the value inside the hashed
    // payload. It cannot be corrected, so the chain has to keep verifying
    // across it.
    const occurredAt = new Date(Date.now() - 60_000).toISOString();
    const detailsJson = { category: 'custom', after: { lessorName: 'Older Row' } };
    const hash = computeEntryHash({
        tenantId: TAG, actorType: 'SYSTEM', actorUserId: null, eventType: 'UPDATE',
        entityType: 'ParcelLease', entityId: 'older', occurredAt, detailsJson, previousHash: null, version: 1,
    });
    await raw.$executeRawUnsafe(
        `INSERT INTO "AuditLog" ("id","tenantId","actorType","entity","entityId","action","detailsJson","diffJson","entryHash","version","createdAt")
         VALUES ($1,$2,'SYSTEM','ParcelLease','older','UPDATE',$3::jsonb,$4::jsonb,$5,1,$6::timestamp)`,
        `older-${TAG}`, TAG, JSON.stringify(detailsJson), JSON.stringify(detailsJson), hash, occurredAt,
    );

    leaseId = await runInTenantContext(ctx(), async (db) => {
        const loc = await db.location.create({ data: { tenantId: TAG, name: 'Блок' } });
        const parcel = await db.parcel.create({ data: { tenantId: TAG, locationId: loc.id, name: 'Парцел' } });
        return (
            await db.parcelLease.create({
                data: { tenantId: TAG, parcelId: parcel.id, lessorName: MARKER, lessorEik: MARKER },
            })
        ).id;
    });
});

afterAll(async () => {
    // Users and tenants stay: their audit rows are immutable and reference them.
    await raw.$disconnect();
});

describeFn('audit rows of encrypted columns', () => {
    it('an updated lease records the field names, not the lessor', async () => {
        await runInTenantContext(ctx(), (db) =>
            db.parcelLease.update({
                where: { id: leaseId },
                data: { lessorName: `${MARKER}-2`, lessorEik: `${MARKER}-3`, documentRef: 'REF-1' },
            }),
        );
        const row = (await auditRows('ParcelLease')).filter((r) => r.action === 'UPDATE').at(-1)!;
        const diff = row.diffJson as { changedFields: string[]; after: Record<string, unknown> };
        expect(diff.changedFields).toEqual(expect.arrayContaining(['lessorName', 'lessorEik']));
        // The snapshot itself is still taken — for a column that is not encrypted.
        expect(diff.after).toMatchObject({ documentRef: 'REF-1', lessorName: '[REDACTED]' });
        expect(JSON.stringify(row)).not.toContain(MARKER);

        const [stored] = await raw.$queryRawUnsafe<Array<{ lessorName: string }>>(
            `SELECT "lessorName" FROM "ParcelLease" WHERE id = $1`,
            leaseId,
        );
        expect(stored.lessorName).toMatch(/^v[12]:/);
    });

    it('an upserted land owner and a renamed person, likewise', async () => {
        await runInTenantContext(ctx(), async (db) => {
            const owner = await db.landOwner.create({ data: { tenantId: TAG, fullName: MARKER } });
            await db.landOwner.upsert({
                where: { id: owner.id },
                create: { tenantId: TAG, fullName: MARKER },
                update: { fullName: MARKER, phone: MARKER, address: null },
            });
            await db.user.update({ where: { id: userId }, data: { name: MARKER } });
        });
        const owner = (await auditRows('LandOwner')).at(-1)!;
        expect((owner.diffJson as { after: unknown }).after).toEqual({
            fullName: '[REDACTED]', phone: '[REDACTED]', address: null,
        });
        const user = (await auditRows('User')).at(-1)!;
        expect((user.diffJson as { changedFields: string[] }).changedFields).toContain('name');
        expect(JSON.stringify([owner, user])).not.toContain(MARKER);
    });

    it('a whole patch handed to logEvent is redacted, and a rent payment names no lessor', async () => {
        await runInTenantContext(ctx(), (db) =>
            logEvent(db, ctx(), {
                action: 'TASK_UPDATED', entityType: 'Task', entityId: 'task-1',
                details: 'Updated', metadata: { description: MARKER, priority: 'P1' },
            }),
        );
        await recordLeasePayment(ctx(), leaseId, { seasonYear: 2026, amountPaid: 10 } as never);

        const task = (await auditRows('Task')).at(-1)!;
        expect(task.details).toContain('P1');
        const payment = (await auditRows('LeasePayment')).find((r) => r.action === 'LEASE_PAYMENT_RECORDED')!;
        expect(payment.details).toContain('2026');
        expect(JSON.stringify([task, payment])).not.toContain(MARKER);
        // A canonical payload (#2109): the lease id rides under `after`, which
        // the strict lifecycle schema accepts; a top-level key would not be.
        expect(AuditDetailsSchema.safeParse(payment.detailsJson).success).toBe(true);
        expect((payment.detailsJson as { after?: { leaseId?: string } }).after?.leaseId).toBe(leaseId);
    });

    it('editing and closing a task records that text exists, not the text', async () => {
        const task = await createTask(ctx(), { title: 'Оран', description: MARKER } as never);
        await updateTask(ctx(), task.id, { description: `${MARKER}-edited` } as never);
        await setTaskStatus(ctx(), task.id, 'IN_PROGRESS' as never);
        await setTaskStatus(ctx(), task.id, 'RESOLVED' as never, `${MARKER}-resolution`);

        const rows = (await auditRows('Task')).filter((r) => r.entityId === task.id);
        const updated = rows.find((r) => r.action === 'TASK_UPDATED')!;
        expect(updated.metadataJson).toEqual({ changedFields: ['description'] });
        const closed = rows.filter((r) => r.action === 'TASK_STATUS_CHANGED').at(-1)!;
        expect(closed.metadataJson).toEqual({ status: 'RESOLVED', hasResolution: true });
        expect(JSON.stringify(rows)).not.toContain(MARKER);
    });

    it('a review records the decision and that a comment was left', async () => {
        const { id } = await runInTenantContext(ctx(), (db) =>
            db.evidence.create({ data: { tenantId: TAG, title: 'Декларация', type: 'TEXT', status: 'SUBMITTED' } }),
        );
        await reviewEvidence(ctx(), id, { action: 'APPROVED', comment: MARKER } as never);
        const row = (await auditRows('Evidence')).find((r) => r.action === 'STATUS_CHANGE')!;
        expect(row.metadataJson).toEqual({ hasComment: true });
        expect(row.detailsJson).toMatchObject({ toStatus: 'APPROVED' });
        expect(JSON.stringify(row)).not.toContain(MARKER);
        // The control: the comment is on the review, where it belongs.
        const reviews = await runInTenantContext(ctx(), (db) =>
            db.evidenceReview.findMany({ where: { tenantId: TAG }, select: { comment: true } }),
        );
        expect(reviews).toEqual([{ comment: MARKER }]);
    });

    it('nothing in this farm’s trail carries a value, and the chain verifies across old and new rows', async () => {
        const all = await raw.auditLog.findMany({ where: { tenantId: TAG } });
        expect(all.length).toBeGreaterThan(6);
        expect(JSON.stringify(all)).not.toContain(MARKER);

        const verdict = await verifyTenantChain(TAG, { client: raw });
        expect(verdict).toMatchObject({ valid: true, totalEntries: all.length });
    });

    it('the audit screen’s read returns no payload column', async () => {
        const rows = await runInTenantContext(ctx(), (db) => AuditLogRepository.list(db, ctx()));
        expect(rows.length).toBeGreaterThan(0);
        for (const column of ['diffJson', 'detailsJson', 'metadataJson', 'recordIds']) {
            expect(rows[0]).not.toHaveProperty(column);
        }
        // The older row is listed; its value is not reachable through it.
        expect(rows.map((r) => r.entityId)).toContain('older');
        expect(JSON.stringify(rows)).not.toContain('Older Row');
    });

    it('a soft delete is recorded as the DELETE that was asked for, then as its UPDATE', async () => {
        // What the comments in `prisma.ts` and `soft-delete.ts` say about the
        // extension order, measured: audit sees the call before soft-delete.
        const { id } = await runInTenantContext(ctx(), (db) =>
            db.asset.create({ data: { tenantId: TAG, name: 'Трактор', type: 'OTHER' } as never }),
        );
        await runInTenantContext(ctx(), (db) => db.asset.delete({ where: { id } }));
        const actions = (await auditRows('Asset')).filter((r) => r.entityId === id).map((r) => r.action);
        const row = await raw.asset.findUnique({ where: { id }, select: { deletedAt: true } });
        expect(row?.deletedAt).toBeInstanceOf(Date);
        expect(actions).toEqual(['CREATE', 'UPDATE', 'DELETE']);
    });
});
