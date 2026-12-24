/**
 * `logEvent` on a real Prisma transaction, against Postgres.
 *
 * Its unit test can only hand it a fake client, and the fake is what hid this:
 * it had no `$transaction`, while Prisma 7.10's transaction client does. Every
 * audited write therefore opened a nested Prisma transaction, which
 *   - rolled a failed FAIL-CLOSED insert back to a savepoint, so a caller that
 *     caught the error went on to commit its write with no audit row, and
 *   - refused a second `logEvent` started before the first had finished.
 *
 * `AuditLog` is immutable, so these rows stay; every assertion is scoped to a
 * tenant of this run.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { hashForLookup } from '@/lib/security/encryption';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { verifyTenantChain } from '@/lib/audit/verify';
import { logEvent } from '@/app-layer/events/audit';
import { closeAssetMaintenance } from '@/app-layer/usecases/asset-maintenance';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('logEvent on a real transaction', () => {
    const prisma: PrismaClient = prismaTestClient();
    const run = randomUUID().slice(0, 8);
    const TENANT = `t-logevent-${run}`;
    const USER = `u-logevent-${run}`;
    const ctx = makeRequestContext('ADMIN', { tenantId: TENANT, userId: USER });

    beforeAll(async () => {
        await createTenantWithDek({ id: TENANT, name: 'logevent', slug: TENANT });
        const email = `${USER}@example.test`;
        await prisma.user.create({ data: { id: USER, email, emailHash: hashForLookup(email, 'email') } });
    });
    afterAll(() => prisma.$disconnect());

    const auditedAs = (entityType: string, entityId: string) => ({
        action: 'UPDATE',
        entityType,
        entityId,
        detailsJson: { category: 'custom' as const, probe: entityId },
    });
    const storedIds = async (ids: string[]) =>
        (await prisma.auditLog.findMany({
            where: { tenantId: TENANT, entityId: { in: ids }, actorType: 'USER' },
            select: { entityId: true },
        })).map((r) => r.entityId).sort();

    it('a transaction client carries $transaction, so its shape says nothing', async () => {
        // The premise. When this stops holding, nothing here needs to change.
        await runInTenantContext(ctx, async (db) => {
            expect('$transaction' in db).toBe(true);
        });
    });

    it('writes on the given transaction, with the writer\'s own savepoint and no nested transaction', async () => {
        const sql: string[] = [];
        let nested = 0;
        await runInTenantContext(ctx, async (db) => {
            const watched = new Proxy(db as object, {
                get(target, key) {
                    const value = Reflect.get(target, key) as unknown;
                    if (key === '$transaction') nested++;
                    if (key !== '$executeRawUnsafe') return value;
                    return (q: string, ...values: unknown[]) => {
                        sql.push(q);
                        return db.$executeRawUnsafe(q, ...values);
                    };
                },
            }) as PrismaTx;
            await logEvent(watched, ctx, auditedAs('Location', `sp-${run}`));
        });
        expect(nested).toBe(0);
        expect(sql.filter((q) => /SAVEPOINT audit_sp_/.test(q))).toHaveLength(2);
        expect(await storedIds([`sp-${run}`])).toEqual([`sp-${run}`]);
    });

    it('a FAIL-CLOSED failure that somebody catches still takes the write with it', async () => {
        // `AuditLog.userId` is a real foreign key: an actor that does not exist
        // makes the insert fail, with nothing mocked.
        const ghost = makeRequestContext('ADMIN', { tenantId: TENANT, userId: `ghost-${run}` });
        const id = `loc-swallowed-${run}`;
        let caught = false;
        await runInTenantContext(ctx, async (db) => {
            await db.location.create({ data: { id, tenantId: TENANT, name: 'x' } });
            await logEvent(db, ghost, auditedAs('TenantMembership', `m-${run}`)).catch(() => {
                caught = true;
            });
        }).catch(() => undefined);

        expect(caught).toBe(true);
        expect(await prisma.location.findUnique({ where: { id } })).toBeNull();
    });

    it.each(['Location', 'TenantMembership'])('two %s rows started together both land, in one chain', async (entity) => {
        const ids = [`a-${entity}-${run}`, `b-${entity}-${run}`];
        await runInTenantContext(ctx, async (db) => {
            await Promise.all(ids.map((id) => logEvent(db, ctx, auditedAs(entity, id))));
        });
        expect(await storedIds(ids)).toEqual(ids);
        expect((await verifyTenantChain(TENANT)).valid).toBe(true);
    });

    it('closing a maintenance record leaves a chain that verifies', async () => {
        const assetId = `asset-${run}`;
        const recordId = `maint-${run}`;
        await prisma.asset.create({ data: { id: assetId, tenantId: TENANT, name: 'Трактор', type: 'TRACTOR' } });
        await prisma.assetMaintenance.create({ data: { id: recordId, tenantId: TENANT, assetId, kind: 'REPAIR' } });

        await closeAssetMaintenance(ctx, assetId, recordId, '2026-12-20T08:00:00.000Z');

        // The control: the row this is about was written, with the date in it.
        const row = await prisma.auditLog.findFirstOrThrow({
            where: { tenantId: TENANT, entityId: recordId, actorType: 'USER' },
            select: { detailsJson: true },
        });
        expect(row.detailsJson).toMatchObject({ after: { closedAt: '2026-12-20T08:00:00.000Z' } });

        const verdict = await verifyTenantChain(TENANT);
        expect(verdict.valid).toBe(true);
        expect(verdict.totalEntries).toBeGreaterThan(0);
    });
});
