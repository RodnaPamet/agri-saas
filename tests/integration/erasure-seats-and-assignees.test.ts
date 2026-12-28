/**
 * An erased sole owner's membership stays ACTIVE (the last-OWNER trigger), and
 * it must not count as a person anywhere a person is counted or offered
 * (screening, 2026-12-22):
 *   - the seat count a plan limit is checked against;
 *   - the list of people a task can be assigned to.
 * And the farm's public page comes down in the same transaction: nobody is
 * left to answer for it.
 *
 * SaaS mode so the FREE plan's 3-seat limit applies: three ACTIVE rows, one of
 * them the erased owner's, is two seats, so a third live member still fits.
 */
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_seat_probe'; // pragma: allowlist secret

import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { assertWithinLimit } from '@/lib/billing/entitlements';
import { listAssignableUsers } from '@/app-layer/usecases/tenant-admin';
import { hashForLookup } from '@/lib/security/encryption';
import { appendOrgAuditEntry, verifyOrgAuditChain } from '@/lib/audit/org-audit-writer';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { eraseDue } from '../helpers/erase-due';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `esa-${randomUUID().slice(0, 8)}`;
const tenantId = `t-${T}`;
const ids: Record<string, string> = {};

describeFn('an erased sole owner holds no seat and cannot be assigned work', () => {
    beforeAll(async () => {
        for (const who of ['owner', 'a', 'b']) {
            const email = `${T}-${who}@example.test`;
            ids[who] = (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        }
        await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
        await db.tenantMembership.createMany({
            data: [
                { tenantId, userId: ids.owner!, role: Role.OWNER, status: MembershipStatus.ACTIVE },
                { tenantId, userId: ids.a!, role: Role.EDITOR, status: MembershipStatus.ACTIVE },
                { tenantId, userId: ids.b!, role: Role.EDITOR, status: MembershipStatus.ACTIVE },
            ],
        });
        const handle = `h-${T}`;
        await db.farmBrand.create({
            data: { tenantId, handle, displayName: 'Ферма', published: true, projectedHandle: handle },
        });
        await db.publicFarmProfile.create({ data: { handle, displayName: 'Ферма', crops: [] } });
        // The owner is also the only ORG_ADMIN of an organisation; another
        // organisation has a second admin.
        const solo = await db.organization.create({ data: { name: `O1 ${T}`, slug: `o1-${T}` } });
        const pair = await db.organization.create({ data: { name: `O2 ${T}`, slug: `o2-${T}` } });
        ids.solo = solo.id;
        ids.pair = pair.id;
        // Something for the erasure's entry to follow in one of the two logs.
        await appendOrgAuditEntry({
            organizationId: pair.id, actorUserId: ids.a!, actorType: 'USER',
            action: 'ORG_MEMBER_ADDED', targetUserId: ids.owner!, detailsJson: { role: 'ORG_ADMIN' },
        });
        await db.orgMembership.createMany({
            data: [
                { organizationId: solo.id, userId: ids.owner!, role: 'ORG_ADMIN' },
                { organizationId: pair.id, userId: ids.owner!, role: 'ORG_ADMIN' },
                { organizationId: pair.id, userId: ids.a!, role: 'ORG_ADMIN' },
            ],
        });
        // The owner is the farm's only OWNER: their row stays ACTIVE.
        const outcome = await eraseDue(ids.owner!);
        expect(outcome.applied).toBe(true);
        // Counted, so an organisation left without an admin is seen.
        expect(outcome.orgsLeftWithoutAdmin).toBe(1);
        expect(outcome.orgsAudited).toBe(2);
    });

    afterAll(async () => { await db.$disconnect(); });

    it('the farm\'s public page is taken down, and the handle stays reserved', async () => {
        const brand = await db.farmBrand.findUnique({
            where: { tenantId }, select: { published: true, projectedHandle: true, handle: true },
        });
        expect(brand).toEqual({ published: false, projectedHandle: null, handle: `h-${T}` });
        expect(await db.publicFarmProfile.count({ where: { handle: `h-${T}` } })).toBe(0);
        const audit = await db.auditLog.findFirst({
            where: { tenantId, action: 'MEMBER_ACCOUNT_ERASED' }, select: { detailsJson: true },
        });
        expect((audit!.detailsJson as { after: { publicPageUnpublished: boolean } }).after.publicPageUnpublished).toBe(true);
    });

    it('each organisation\'s own log says a membership ended, and its chain holds (#3924)', async () => {
        expect(await db.orgMembership.count({ where: { userId: ids.owner! } })).toBe(0);
        for (const [org, left, entries] of [[ids.solo!, true, 1], [ids.pair!, false, 2]] as const) {
            const removed = await db.orgAuditLog.findMany({
                where: { organizationId: org, action: 'ORG_MEMBER_REMOVED' },
                select: { actorUserId: true, actorType: true, targetUserId: true, detailsJson: true },
            });
            // The whole entry: a name or address in it could never be taken out.
            expect(removed).toEqual([{
                actorUserId: null, actorType: 'SYSTEM', targetUserId: ids.owner!,
                detailsJson: { previousRole: 'ORG_ADMIN', reason: 'account_erased', leftWithoutAdmin: left },
            }]);
            expect(await verifyOrgAuditChain(org)).toMatchObject({ valid: true, totalEntries: entries });
        }
    });

    it('control: the erased owner\'s membership is still ACTIVE', async () => {
        const m = await db.tenantMembership.findFirst({ where: { tenantId, userId: ids.owner! }, select: { status: true } });
        expect(m!.status).toBe('ACTIVE');
    });

    it('the seat count leaves the erased owner out (two of three, so a third fits)', async () => {
        const ctx = makeRequestContext('ADMIN', { tenantId, userId: ids.a! });
        await expect(assertWithinLimit(ctx, 'user')).resolves.toBeUndefined();
    });

    it('the assignable list leaves the erased owner out', async () => {
        const ctx = makeRequestContext('ADMIN', { tenantId, userId: ids.a!, tenantSlug: tenantId });
        const people = (await listAssignableUsers(ctx)).map((u) => u.id).sort();
        expect(people).toEqual([ids.a!, ids.b!].sort());
    });
});
