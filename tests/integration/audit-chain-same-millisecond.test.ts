/**
 * Audit entries written in one millisecond keep their order.
 *
 * The three chains are ordered by a millisecond timestamp and a random id, so
 * two entries in one millisecond have no recorded order except their links.
 * Both halves are executed against real tables: a stored tie is continued from
 * its true end, and a clock that does not move writes no new tie.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { appendAuditEntry, verifyAuditChain } from '@/lib/audit/audit-writer';
import { verifyTenantChain } from '@/lib/audit/verify';
import { appendOrgAuditEntry, verifyOrgAuditChain } from '@/lib/audit/org-audit-writer';
import { appendPlatformAuditEntry, verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import { computeEntryHash } from '@/lib/audit/canonical-hash';
import { computeOrgEntryHash } from '@/lib/audit/org-canonical-hash';
import { nextChainTimestamp } from '@/lib/audit/chain-order';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describe('nextChainTimestamp', () => {
    const now = new Date('2026-12-22T10:00:00.005Z');
    it.each([
        ['an empty chain', null, '2026-12-22T10:00:00.005Z'],
        ['an older entry', '2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.005Z'],
        ['an entry in the same millisecond', '2026-12-22T10:00:00.005Z', '2026-12-22T10:00:00.006Z'],
        ['an entry ahead of the clock', '2026-12-22T10:00:01.999Z', '2026-12-22T10:00:02.000Z'],
    ])('after %s', (_name, last, expected) => {
        expect(nextChainTimestamp(now, last)).toBe(expected);
    });
});

describeFn('audit chains under a clock that does not move', () => {
    const prisma: PrismaClient = prismaTestClient();
    const run = randomUUID().slice(0, 8);
    let tenantId = '';
    let organizationId = '';
    let actorUserId = '';

    beforeAll(async () => {
        const tenant = await prisma.tenant.create({ data: { name: `Chain ${run}`, slug: `chain-${run}` } });
        tenantId = tenant.id;
        const org = await prisma.organization.create({ data: { name: `Chain ${run}`, slug: `chain-org-${run}` } });
        organizationId = org.id;
        const user = await prisma.user.create({ data: { email: `chain-${run}@example.test` } });
        actorUserId = user.id;
    });

    afterEach(() => jest.restoreAllMocks());
    afterAll(() => prisma.$disconnect());

    /** Hold `Date.now()` / `new Date()` still; timers stay real for the driver. */
    function freezeClock(): void {
        jest.useFakeTimers({ now: Date.now(), doNotFake: [
            'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval',
            'setTimeout', 'clearTimeout', 'queueMicrotask', 'performance', 'hrtime',
        ] });
    }

    async function appendTimes(n: number, append: (i: number) => Promise<unknown>): Promise<void> {
        freezeClock();
        try {
            for (let i = 0; i < n; i++) await append(i);
        } finally {
            jest.useRealTimers();
        }
    }

    const tenantEntry = (i: number) =>
        appendAuditEntry({ tenantId, userId: null, actorType: 'SYSTEM', entity: 'Chain', entityId: `${i}`, action: 'TICK' });
    const orgEntry = (i: number) =>
        appendOrgAuditEntry({ organizationId, actorUserId, action: 'ORG_MEMBER_ADDED', detailsJson: { i } }, prisma);
    const platformEntry = (i: number) =>
        appendPlatformAuditEntry({ scope: 'feature-flags', action: 'FEATURE_FLAG_UPSERTED', detailsJson: { run, i } });

    async function distinctTimes(table: string, time: string, where: string, value: string): Promise<[number, number]> {
        const [r] = await prisma.$queryRawUnsafe<Array<{ n: number; t: number }>>(
            `SELECT count(*)::int AS n, count(DISTINCT "${time}")::int AS t FROM "${table}" WHERE ${where}`, value);
        return [r.n, r.t];
    }

    it('the tenant chain verifies and holds no tie', async () => {
        await appendTimes(8, tenantEntry);
        expect(await distinctTimes('AuditLog', 'createdAt', '"tenantId" = $1', tenantId)).toEqual([8, 8]);
        expect(await verifyAuditChain(tenantId, prisma)).toMatchObject({ valid: true, totalEntries: 8 });
        const report = await verifyTenantChain(tenantId, { client: prisma });
        expect(report).toMatchObject({ valid: true, hashedEntries: 8 });
    });

    it('the organisation chain verifies and holds no tie', async () => {
        await appendTimes(8, orgEntry);
        expect(await distinctTimes('OrgAuditLog', 'occurredAt', '"organizationId" = $1', organizationId)).toEqual([8, 8]);
        expect(await verifyOrgAuditChain(organizationId, prisma)).toMatchObject({ valid: true, totalEntries: 8 });
    });

    it('the platform chain verifies and holds no tie', async () => {
        const before = await verifyPlatformChain('feature-flags');
        await appendTimes(8, platformEntry);
        expect(await distinctTimes('PlatformAuditLog', 'occurredAt', `"detailsJson"->>'run' = $1`, run)).toEqual([8, 8]);
        // A shared scope: only claim what this case added.
        const after = await verifyPlatformChain('feature-flags');
        expect(after.entries).toBe(before.entries + 8);
        expect(after.intact).toBe(before.intact);
    });

    describe('a tie that is already stored is continued from its true end', () => {
        // The later entry's id sorts first in one case and last in the other,
        // so an id-based tie-break is wrong in one of them.
        it.each([['before', 'a'], ['after', 'z']])('tenant: later id sorts %s', async (_name, prefix) => {
            const t = await prisma.tenant.create({ data: { name: 'Tie', slug: `chain-tie-${prefix}-${run}` } });
            const entry = (action: string) => ({
                tenantId: t.id, userId: null, actorType: 'SYSTEM', entity: 'Chain', entityId: '1', action });
            const first = await appendAuditEntry(entry('FIRST'));
            const [{ at }] = await prisma.$queryRawUnsafe<Array<{ at: string }>>(
                `SELECT to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM "AuditLog" WHERE id = $1`, first.id);
            const hash = computeEntryHash({
                tenantId: t.id, actorType: 'SYSTEM', actorUserId: null, eventType: 'SECOND', entityType: 'Chain',
                entityId: '1', occurredAt: at, detailsJson: null, previousHash: first.entryHash, version: 1 });
            await prisma.$executeRawUnsafe(
                `INSERT INTO "AuditLog" (id, "tenantId", "actorType", entity, "entityId", action, "createdAt", "previousHash", "entryHash", version)
                 VALUES ($1, $2, 'SYSTEM', 'Chain', '1', 'SECOND', $3::timestamp, $4, $5, 1)`,
                `${prefix}${randomUUID()}`, t.id, at, first.entryHash, hash);

            expect((await appendAuditEntry(entry('THIRD'))).previousHash).toBe(hash);
            expect(await verifyAuditChain(t.id, prisma)).toMatchObject({ valid: true, totalEntries: 3 });
            expect(await verifyTenantChain(t.id, { client: prisma })).toMatchObject({ valid: true, hashedEntries: 3 });
        });

        it.each([['before', 'a'], ['after', 'z']])('organisation: later id sorts %s', async (_name, prefix) => {
            const o = await prisma.organization.create({ data: { name: 'Tie', slug: `chain-org-tie-${prefix}-${run}` } });
            const entry = { organizationId: o.id, actorUserId, action: 'ORG_MEMBER_ADDED' as const };
            const first = await appendOrgAuditEntry(entry, prisma);
            const [{ at }] = await prisma.$queryRawUnsafe<Array<{ at: string }>>(
                `SELECT to_char("occurredAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM "OrgAuditLog" WHERE id = $1`, first.id);
            const hash = computeOrgEntryHash({
                organizationId: o.id, actorUserId, actorType: 'USER', action: 'ORG_MEMBER_ADDED', targetUserId: null,
                detailsJson: null, previousHash: first.entryHash, occurredAt: at, version: 1 });
            await prisma.$executeRawUnsafe(
                `INSERT INTO "OrgAuditLog" (id, "organizationId", "actorUserId", "actorType", action, "occurredAt", "previousHash", "entryHash", version)
                 VALUES ($1, $2, $3, 'USER', 'ORG_MEMBER_ADDED'::"OrgAuditAction", $4::timestamp, $5, $6, 1)`,
                `${prefix}${randomUUID()}`, o.id, actorUserId, at, first.entryHash, hash);

            expect((await appendOrgAuditEntry(entry, prisma)).previousHash).toBe(hash);
            expect(await verifyOrgAuditChain(o.id, prisma)).toMatchObject({ valid: true, totalEntries: 3 });
        });
    });
});
