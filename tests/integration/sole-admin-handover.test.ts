/**
 * Integration — giving an organisation a second administrator before its only
 * one deletes their account (#3797). Real database; only the mailer is mocked.
 *
 * The farm handover's suite (`sole-owner-handover.test.ts`) is the model. What
 * differs is asserted here: the caller keeps their role, and a repeated request
 * is a success that tells nobody twice.
 */
import { randomUUID } from 'crypto';

import type { PrismaClient } from '@prisma/client';

jest.mock('@/lib/mailer', () => ({
    ...jest.requireActual('@/lib/mailer'),
    sendEmail: jest.fn().mockResolvedValue(undefined),
}));

import { handOverOrg, listOrgsLeftWithoutAdmin } from '@/app-layer/usecases/sole-admin-handover';
import { verifyOrgAuditChain } from '@/lib/audit/org-audit-writer';
import { sendEmail } from '@/lib/mailer';
import { hashForLookup } from '@/lib/security/encryption';

import { blockedSessions } from '../helpers/blocked-sessions';
import { prismaTestClient } from '../helpers/db';
import { eraseDue } from '../helpers/erase-due';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const mail = sendEmail as jest.MockedFunction<typeof sendEmail>;
const T = `sah-${randomUUID().slice(0, 8)}`;
let seq = 0;

const STATES = [
    ['suspended', { suspendedAt: new Date() }],
    ['awaiting deletion', { deletionRequestedAt: new Date() }],
    ['erased', { pseudonymisedAt: new Date() }],
] as const;

describeFn('sole-administrator handover before account deletion', () => {
    jest.setTimeout(60_000);
    let db: PrismaClient;
    beforeAll(() => { db = prismaTestClient(); });
    beforeEach(() => mail.mockClear());
    afterAll(async () => { await db.$disconnect(); });

    async function person(state: object = {}) {
        const email = `${T}-p${seq++}@example.test`;
        return db.user.create({ data: { email, emailHash: hashForLookup(email), name: `Член ${seq}`, uiLanguage: 'en', ...state } });
    }
    async function join(organizationId: string, role: 'ORG_ADMIN' | 'ORG_READER', state: object = {}) {
        const u = await person(state);
        await db.orgMembership.create({ data: { organizationId, userId: u.id, role } });
        return u;
    }
    /** An organisation with one farm and one administrator. */
    async function organisation() {
        const slug = `${T}-${seq++}`;
        const org = await db.organization.create({ data: { name: `Група ${slug}`, slug } });
        await db.tenant.create({ data: { id: `t-${slug}`, name: slug, slug: `f-${slug}`, organizationId: org.id } });
        return { id: org.id, slug, name: org.name, farmId: `t-${slug}`, admin: await join(org.id, 'ORG_ADMIN') };
    }
    const roles = async (organizationId: string) =>
        Object.fromEntries((await db.orgMembership.findMany({ where: { organizationId } })).map((m) => [m.userId, m.role]));
    const ctx = (userId: string, extra: object = {}) => ({ userId, requestId: `req-${T}`, ...extra });

    it('lists the organisation with the people who can take it, and nobody who cannot act', async () => {
        const o = await organisation();
        const reader = await join(o.id, 'ORG_READER');
        for (const [, state] of STATES) await join(o.id, 'ORG_READER', state);

        expect(await listOrgsLeftWithoutAdmin({ userId: o.admin.id })).toEqual([{
            orgSlug: o.slug,
            orgName: o.name,
            // Everybody else but the erased one, who is nobody any more.
            otherMembers: 3,
            needsSecondFactor: false,
            candidates: [{ userId: reader.id, name: reader.name, email: reader.email }],
        }]);
        // A reader administers nothing, so has nothing to hand over.
        expect(await listOrgsLeftWithoutAdmin({ userId: reader.id })).toEqual([]);
    });

    it('a second administrator who can act is enough; one who cannot is not', async () => {
        const o = await organisation();
        for (const [, state] of STATES) await join(o.id, 'ORG_ADMIN', state);
        expect(await listOrgsLeftWithoutAdmin({ userId: o.admin.id })).toHaveLength(1);
        await join(o.id, 'ORG_ADMIN');
        expect(await listOrgsLeftWithoutAdmin({ userId: o.admin.id })).toEqual([]);
    });

    it('makes the person an administrator beside the caller, with the farms, the log and one email', async () => {
        const o = await organisation();
        const next = await join(o.id, 'ORG_READER');
        const input = { orgSlug: o.slug, newAdminUserId: next.id };

        expect(await handOverOrg(ctx(o.admin.id), input)).toEqual(input);

        expect(await roles(o.id)).toEqual({ [o.admin.id]: 'ORG_ADMIN', [next.id]: 'ORG_ADMIN' });
        expect(await db.tenantMembership.findFirst({
            where: { tenantId: o.farmId, userId: next.id }, select: { role: true, provisionedByOrgId: true },
        })).toEqual({ role: 'AUDITOR', provisionedByOrgId: o.id });
        const entry = await db.orgAuditLog.findFirst({ where: { organizationId: o.id, action: 'ORG_MEMBER_ROLE_CHANGED' } });
        expect(entry).toMatchObject({ actorUserId: o.admin.id, targetUserId: next.id });
        expect(mail.mock.calls[0]![0]).toMatchObject({
            to: next.email, subject: `You are now an administrator of “${o.name}”`,
        });
        // The mail must not say the sender is leaving.
        expect(mail.mock.calls[0]![0].text).not.toMatch(/clos|delet|leav/i);
        expect(await listOrgsLeftWithoutAdmin({ userId: o.admin.id })).toEqual([]);

        // Repeated: still a success, and nobody is told twice.
        await handOverOrg(ctx(o.admin.id), input);
        expect(mail).toHaveBeenCalledTimes(1);

        // What it is for: the erasure now leaves an administrator behind.
        expect(await eraseDue(o.admin.id)).toMatchObject({ applied: true, orgsLeftWithoutAdmin: 0, orgsAudited: 1 });
        expect(await roles(o.id)).toEqual({ [next.id]: 'ORG_ADMIN' });
        expect(await verifyOrgAuditChain(o.id)).toMatchObject({ valid: true });
    });

    it('works while the caller\'s own deletion is pending', async () => {
        const o = await organisation();
        const next = await join(o.id, 'ORG_READER');
        await db.user.update({ where: { id: o.admin.id }, data: { deletionRequestedAt: new Date() } });
        await handOverOrg(ctx(o.admin.id), { orgSlug: o.slug, newAdminUserId: next.id });
        expect((await roles(o.id))[next.id]).toBe('ORG_ADMIN');
    });

    it('refuses the caller themself, a stranger, and an account that cannot act', async () => {
        const o = await organisation();
        const people = [o.admin, await person()];
        for (const [, state] of STATES) people.push(await join(o.id, 'ORG_READER', state));
        for (const p of people) {
            await expect(handOverOrg(ctx(o.admin.id), { orgSlug: o.slug, newAdminUserId: p.id }))
                .rejects.toMatchObject({ code: 'ORG_HANDOVER_CANDIDATE_INELIGIBLE' });
        }
        expect(Object.values(await roles(o.id)).filter((r) => r === 'ORG_ADMIN')).toHaveLength(1);
        expect(mail).not.toHaveBeenCalled();
    });

    it('one answer for an organisation the caller only reads and one that does not exist', async () => {
        const o = await organisation();
        const reader = await join(o.id, 'ORG_READER');
        const other = await join(o.id, 'ORG_READER');
        const refusals = await Promise.all([
            handOverOrg(ctx(reader.id), { orgSlug: o.slug, newAdminUserId: other.id }).catch((e: unknown) => e),
            handOverOrg(ctx(reader.id), { orgSlug: `${T}-none`, newAdminUserId: other.id }).catch((e: unknown) => e),
        ]) as { code: string; message: string }[];
        expect(refusals.map((r) => r.code)).toEqual(['ORG_NOT_ADMINISTERED', 'ORG_NOT_ADMINISTERED']);
        expect(refusals[0]!.message).toBe(refusals[1]!.message);
    });

    it('a session owing any farm its code sees no names and changes nothing', async () => {
        const o = await organisation();
        const next = await join(o.id, 'ORG_READER');
        const owing = { mfaPendingTenantIds: ['some-farm'] };
        expect(await listOrgsLeftWithoutAdmin({ userId: o.admin.id, ...owing }))
            .toMatchObject([{ needsSecondFactor: true, otherMembers: 1, candidates: [] }]);
        await expect(handOverOrg(ctx(o.admin.id, owing), { orgSlug: o.slug, newAdminUserId: next.id }))
            .rejects.toMatchObject({ code: 'MFA_REQUIRED' });
        expect((await roles(o.id))[next.id]).toBe('ORG_READER');
    });

    it.each([
        ['the person is removed', 'ORG_HANDOVER_CANDIDATE_INELIGIBLE', 'next'],
        ['the caller stops being an administrator', 'ORG_NOT_ADMINISTERED', 'admin'],
    ] as const)('decides under the lock: %s while it waits', async (_name, code, who) => {
        const o = await organisation();
        const next = await join(o.id, 'ORG_READER');
        const gone = who === 'next' ? next.id : o.admin.id;
        let running!: Promise<unknown>;
        await db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${o.id} FOR UPDATE`;
            running = handOverOrg(ctx(o.admin.id), { orgSlug: o.slug, newAdminUserId: next.id }).catch((e: unknown) => e);
            await blockedSessions(db, 1);
            await tx.orgMembership.deleteMany({ where: { organizationId: o.id, userId: gone } });
        }, { timeout: 30_000 });
        expect(await running).toMatchObject({ code });
        expect((await roles(o.id))[next.id]).not.toBe('ORG_ADMIN');
    });
});
