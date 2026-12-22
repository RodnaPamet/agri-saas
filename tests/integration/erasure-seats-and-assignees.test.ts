/**
 * An erased sole owner's membership stays ACTIVE (the last-OWNER trigger), and
 * it must not count as a person anywhere a person is counted or offered
 * (screening, 2026-12-22):
 *   - the seat count a plan limit is checked against;
 *   - the list of people a task can be assigned to.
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
        // The owner is the farm's only OWNER: their row stays ACTIVE.
        expect((await eraseDue(ids.owner!)).applied).toBe(true);
    });

    afterAll(async () => { await db.$disconnect(); });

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
