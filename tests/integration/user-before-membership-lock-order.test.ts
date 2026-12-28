/**
 * Integration — one lock order for a person's `User` row and their farm
 * memberships: `User` first (#3815). Real database, real verbs.
 *
 * The account erasure locks the person, then writes their memberships. The
 * sole-owner handover and the redemption of an invitation used to go the other
 * way round, so running beside an erasure Postgres could abort one of the two
 * (40P01).
 *
 * The interleaving is FORCED, not hoped for. A separate connection (the gate)
 * holds the membership row both verbs need; the verb under test is started and
 * seen to block, then the erasure is started and seen to block, then the gate
 * lets go. With the old order the verb holds the membership and wants the
 * person while the erasure holds the person and wants the membership.
 *
 * The CONTROL runs the old order through the same harness and does deadlock:
 * without it, two green cases could equally mean the harness never made the
 * two overlap.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

jest.mock('@/lib/mailer', () => ({
    ...jest.requireActual('@/lib/mailer'),
    sendEmail: jest.fn().mockResolvedValue(undefined),
}));

import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { createOrgInviteToken, redeemOrgInvite } from '@/app-layer/usecases/org-invites';
import { createTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import { handOverFarm } from '@/app-layer/usecases/sole-owner-handover';
import { createInviteToken, redeemInvite } from '@/app-layer/usecases/tenant-invites';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { appendOrgAuditEntry, verifyOrgAuditChain } from '@/lib/audit/org-audit-writer';
import { getPermissionsForRole } from '@/lib/permissions';
import { hashForLookup } from '@/lib/security/encryption';

import { blockedSessions } from '../helpers/blocked-sessions';
import { makeRequestContext } from '../helpers/make-context';
import { tokenOf } from '../helpers/invite-token';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `ubm-${randomUUID().slice(0, 8)}`;
let seq = 0;

/** Every trace of a deadlock abort, whichever layer reported it. */
const isDeadlock = (r: PromiseSettledResult<unknown>): boolean => {
    if (r.status === 'fulfilled') return false;
    const e = r.reason as { message?: string; code?: string; meta?: unknown; cause?: unknown };
    return /40P01|deadlock/i.test(`${e.code} ${e.message} ${JSON.stringify(e.meta ?? {})} ${String(e.cause ?? '')}`);
};

/**
 * Start `verb`, then the erasure of `personId`, both stuck behind the gate
 * row (a membership, unless another table is named); let go; settle.
 * `erasureFirst` starts them the other way round, so the erasure already holds
 * the person when the verb arrives.
 */
async function race(
    gate: string | { organizationId: string } | { orgLog: string }, personId: string, verb: () => Promise<unknown>, erasureFirst = false,
): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<Awaited<ReturnType<typeof eraseAccount>>>]> {
    let both!: ReturnType<typeof settle>;
    const settle = (a: Promise<unknown>, b: ReturnType<typeof eraseAccount>) => Promise.allSettled([a, b]);
    await db.$transaction(async (tx) => {
        if (typeof gate === 'string') {
            await tx.$queryRaw`SELECT 1 FROM "TenantMembership" WHERE "id" = ${gate} FOR UPDATE`;
        } else if ('orgLog' in gate) {
            // The lock `appendOrgAuditEntry` takes on an organisation's log.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'org:' + gate.orgLog}))`;
        } else {
            await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${gate.organizationId} FOR UPDATE`;
        }
        if (erasureFirst) {
            const erasure = eraseAccount(personId);
            erasure.catch(() => undefined);
            await blockedSessions(db, 1);
            both = settle(verb(), erasure);
        } else {
            const first = verb();
            first.catch(() => undefined);
            await blockedSessions(db, 1);
            both = settle(first, eraseAccount(personId));
        }
        await blockedSessions(db, 2);
    }, { timeout: 30_000 });
    return both;
}

async function farm() {
    const slug = `${T}-${seq++}`;
    const r = await createTenantWithOwner({
        name: slug, slug, ownerEmail: `${slug}-owner@example.test`, requestId: `req-${slug}`,
    });
    return { slug, tenantId: r.tenant.id, ownerId: r.ownerUserId };
}

async function person(tenantId: string, status: 'ACTIVE' | 'DEACTIVATED' = 'ACTIVE') {
    const email = `${T}-p${seq++}@example.test`;
    const u = await db.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await db.tenantMembership.create({ data: { tenantId, userId: u.id, role: 'EDITOR', status } });
    return { id: u.id, email };
}

/** Asked to leave 40 days ago, so the erasure applies. */
const makeDue = (userId: string) =>
    db.$executeRaw`UPDATE "User" SET "deletionRequestedAt" = NOW() - INTERVAL '40 days' WHERE id = ${userId}`;

const membership = (tenantId: string, userId: string) =>
    db.tenantMembership.findFirstOrThrow({
        where: { tenantId, userId }, select: { id: true, role: true, status: true },
    });

/**
 * An organisation with one farm, and an ORG_ADMIN invitation to it for somebody
 * due for erasure. Their own farm membership elsewhere is what the gate holds.
 */
async function orgAdminInvitation() {
    const f = await farm();
    const org = await db.organization.create({ data: { name: f.slug, slug: `${f.slug}-org` } });
    await db.tenant.update({ where: { id: f.tenantId }, data: { organizationId: org.id } });
    const elsewhere = await farm();
    const invitee = await person(elsewhere.tenantId);
    const orgCtx = {
        organizationId: org.id, orgSlug: org.slug, orgRole: 'ORG_ADMIN',
        userId: f.ownerId, requestId: `req-${T}`,
    } as Parameters<typeof createOrgInviteToken>[0];
    const { url } = await createOrgInviteToken(orgCtx, { email: invitee.email, role: 'ORG_ADMIN' });
    await makeDue(invitee.id);
    return {
        orgId: org.id, orgCtx, orgFarmId: f.tenantId, invitee,
        gateId: (await membership(elsewhere.tenantId, invitee.id)).id,
        redeem: () => redeemOrgInvite({ token: tokenOf(url), userId: invitee.id, userEmail: invitee.email }),
        leftOver: async () => ({
            org: await db.orgMembership.count({ where: { userId: invitee.id } }),
            farms: await db.tenantMembership.count({ where: { userId: invitee.id, status: 'ACTIVE' } }),
        }),
    };
}

describeFn('a person is locked before their memberships', () => {
    jest.setTimeout(60_000);
    afterAll(async () => { await db.$disconnect(); });

    it('a handover TO somebody being erased: both finish', async () => {
        const f = await farm();
        const next = await person(f.tenantId);
        await makeDue(next.id);
        const m = await membership(f.tenantId, next.id);

        const [handover, erasure] = await race(m.id, next.id, () =>
            handOverFarm({ userId: f.ownerId, requestId: `req-${T}` }, { tenantSlug: f.slug, newOwnerUserId: next.id }));

        expect([handover, erasure].filter(isDeadlock)).toEqual([]);
        // The handover's own answer: somebody leaving cannot take a farm over.
        expect(handover).toMatchObject({ status: 'rejected', reason: { code: 'HANDOVER_CANDIDATE_INELIGIBLE' } });
        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(await membership(f.tenantId, f.ownerId)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
    });

    // The half the issue does not name: the handover's audit entry references
    // the CALLER, so their row is locked too — last, until #3815.
    it('a handover BY somebody being erased: both finish, and the farm has its new owner', async () => {
        const f = await farm();
        const next = await person(f.tenantId);
        await makeDue(f.ownerId);
        const m = await membership(f.tenantId, f.ownerId);

        const [handover, erasure] = await race(m.id, f.ownerId, () =>
            handOverFarm({ userId: f.ownerId, requestId: `req-${T}` }, { tenantSlug: f.slug, newOwnerUserId: next.id }));

        expect([handover, erasure].filter(isDeadlock)).toEqual([]);
        expect(handover.status).toBe('fulfilled');
        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(await membership(f.tenantId, next.id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
        expect(await membership(f.tenantId, f.ownerId)).toMatchObject({ role: 'ADMIN', status: 'REMOVED' });
    });

    // Its audit entry is written after the redemption commits, while the erasure
    // runs: the person's row, then the farm's audit chain, in both (#3836).
    it('a returning machine operator accepting an invitation while being erased: both finish', async () => {
        const f = await farm();
        const back = await person(f.tenantId, 'DEACTIVATED');
        const ownerCtx = makeRequestContext('OWNER', {
            userId: f.ownerId, tenantId: f.tenantId, tenantSlug: f.slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });
        const invite = await createInviteToken(ownerCtx, { email: back.email, role: 'MECHANISATOR' });
        await makeDue(back.id);
        const m = await membership(f.tenantId, back.id);

        const [redemption, erasure] = await race(m.id, back.id, () =>
            redeemInvite({ token: tokenOf(invite.url), userId: back.id, userEmail: back.email }));

        expect([redemption, erasure].filter(isDeadlock)).toEqual([]);
        expect(redemption.status).toBe('fulfilled');
        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
    });

    // The other order: the erasure holds the person, the verb waits it out. The
    // erasure has already ended their memberships, so a verb that then went on
    // would leave the erased account an ACTIVE one for good.
    it('a redemption that waited out the erasure grants nothing', async () => {
        const f = await farm();
        const back = await person(f.tenantId, 'DEACTIVATED');
        const ownerCtx = makeRequestContext('OWNER', {
            userId: f.ownerId, tenantId: f.tenantId, tenantSlug: f.slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });
        const invite = await createInviteToken(ownerCtx, { email: back.email, role: 'MECHANISATOR' });
        await makeDue(back.id);
        const m = await membership(f.tenantId, back.id);

        const [redemption, erasure] = await race(m.id, back.id, () =>
            redeemInvite({ token: tokenOf(invite.url), userId: back.id, userEmail: back.email }), true);

        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(redemption).toMatchObject({ status: 'rejected', reason: { code: 'ACCOUNT_SUSPENDED' } });
        expect(await db.tenantMembership.count({ where: { userId: back.id, status: 'ACTIVE' } })).toBe(0);
        // Gone with the address it was sent to, so nobody can use it either.
        expect(await db.tenantInvite.count({ where: { tenantId: f.tenantId, email: back.email } })).toBe(0);
    });

    it('an organisation invitation that waited out the erasure grants nothing (#3839)', async () => {
        const o = await orgAdminInvitation();

        const [redemption, erasure] = await race(o.gateId, o.invitee.id, o.redeem, true);

        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(await o.leftOver()).toEqual({ org: 0, farms: 0 });
        expect(redemption).toMatchObject({ status: 'rejected', reason: { code: 'ACCOUNT_SUSPENDED' } });
    });

    // The erasure is already waiting when the organisation membership commits,
    // so it runs before the farms are granted. Granted without locking and
    // checking the person again, they would land behind it.
    it('an erasure between the organisation membership and its farms leaves neither', async () => {
        const o = await orgAdminInvitation();

        const [redemption, erasure] = await race({ organizationId: o.orgId }, o.invitee.id, o.redeem);

        expect([redemption, erasure].filter(isDeadlock)).toEqual([]);
        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(await o.leftOver()).toEqual({ org: 0, farms: 0 });
        expect(redemption).toMatchObject({ status: 'rejected', reason: { code: 'ACCOUNT_SUSPENDED' } });
    });

    // No erasure here: the farms must be read AFTER the organisation membership
    // is committed. A farm created meanwhile looks for the organisation's
    // admins once it has committed itself, so one of the two always sees the
    // other. Read before, neither does, and nothing repairs it.
    it('a farm created while an ORG_ADMIN invitation is being accepted is not missed', async () => {
        const o = await orgAdminInvitation();
        const slug = `${T}-new-${seq++}`;

        let redemption!: ReturnType<typeof o.redeem>;
        await db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE "id" = ${o.orgFarmId} FOR UPDATE`;
            redemption = o.redeem();
            redemption.catch(() => undefined);
            await blockedSessions(db, 1);
            await createTenantUnderOrg(o.orgCtx, { name: slug, slug });
        }, { timeout: 30_000 });
        await redemption;

        const farms = await db.tenantMembership.findMany({
            where: { userId: o.invitee.id, provisionedByOrgId: o.orgId },
            select: { tenantId: true, role: true },
        });
        const { id: newFarmId } = await db.tenant.findUniqueOrThrow({ where: { slug }, select: { id: true } });
        expect(farms).toHaveLength(2);
        expect(farms).toEqual(expect.arrayContaining([
            { tenantId: o.orgFarmId, role: 'AUDITOR' }, { tenantId: newFarmId, role: 'AUDITOR' },
        ]));
    });

    // The erasure KEEPS a sole owner's row ACTIVE (the last-owner trigger), so
    // here the property is that the handover changes nothing at all.
    it('a handover that waited out the erasure of its caller moves nothing', async () => {
        const f = await farm();
        const next = await person(f.tenantId);
        await makeDue(f.ownerId);
        const m = await membership(f.tenantId, f.ownerId);

        const [handover, erasure] = await race(m.id, f.ownerId, () =>
            handOverFarm({ userId: f.ownerId, requestId: `req-${T}` }, { tenantSlug: f.slug, newOwnerUserId: next.id }), true);

        expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true } });
        expect(handover).toMatchObject({ status: 'rejected', reason: { code: 'ACCOUNT_SUSPENDED' } });
        expect(await membership(f.tenantId, f.ownerId)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
        expect(await membership(f.tenantId, next.id)).toMatchObject({ role: 'EDITOR', status: 'ACTIVE' });
    });

    // An organisation's log names two people, and the erasure writes to it while
    // holding one of them (#3924): people first, then the log, in both.
    it.each(['actorUserId', 'targetUserId'] as const)(
        'an entry in an organisation\'s log whose %s is being erased: both finish', async (who) => {
            const f = await farm();
            const leaving = await person(f.tenantId);
            const org = await db.organization.create({ data: { name: f.slug, slug: `${f.slug}-org` } });
            await db.orgMembership.create({ data: { organizationId: org.id, userId: leaving.id, role: 'ORG_READER' } });
            await makeDue(leaving.id);

            const [entry, erasure] = await race({ orgLog: org.id }, leaving.id, () =>
                appendOrgAuditEntry({
                    organizationId: org.id, actorUserId: f.ownerId, targetUserId: f.ownerId,
                    [who]: leaving.id, action: 'ORG_MEMBER_ROLE_CHANGED',
                }));

            expect([entry, erasure].filter(isDeadlock)).toEqual([]);
            expect(entry.status).toBe('fulfilled');
            expect(erasure).toMatchObject({ status: 'fulfilled', value: { applied: true, orgsAudited: 1 } });
            expect(await verifyOrgAuditChain(org.id)).toMatchObject({ valid: true, totalEntries: 2 });
        });

    it('CONTROL: memberships first, then the person, deadlocks with the erasure here', async () => {
        const f = await farm();
        const next = await person(f.tenantId);
        await makeDue(next.id);
        const m = await membership(f.tenantId, next.id);

        const settled = await race(m.id, next.id, () =>
            db.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT 1 FROM "TenantMembership" WHERE "id" = ${m.id} FOR UPDATE`;
                await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${next.id} FOR SHARE`;
            }, { timeout: 30_000 }));

        expect(settled.filter(isDeadlock)).toHaveLength(1);
    });
});
