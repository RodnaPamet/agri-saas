import { randomUUID } from 'crypto';
/**
 * Integration — handing a farm over before deleting the account
 * (owner decision 2026-12-22). Real database; only the mailer is mocked.
 *
 * What it holds:
 *   - the list shows ONLY farms the caller is the sole active owner of, with
 *     the colleague count and the eligible candidates;
 *   - a МЕХАНИЗАТОР, a suspended account, one awaiting deletion and an erased
 *     one are never candidates — on the list AND at the handover;
 *   - the handover promotes the candidate to OWNER and the caller to ADMIN,
 *     audits it, and tells the new owner in their language;
 *   - a caller can hand over only a farm they own NOW: a non-owner, a farm
 *     already handed over, and a slug naming nothing are the same refusal.
 */
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient, Role } from '@prisma/client';

jest.mock('@/lib/mailer', () => ({
    ...jest.requireActual('@/lib/mailer'),
    sendEmail: jest.fn().mockResolvedValue(undefined),
}));

import { sendEmail } from '@/lib/mailer';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import {
    handOverFarm,
    listFarmsLeftWithoutOwner,
    NEW_OWNER_MAIL_WAIT_MS,
} from '@/app-layer/usecases/sole-owner-handover';
import { getAccountDeletionState, requestAccountDeletion } from '@/app-layer/usecases/account-erasure';
import { resolveTenantContext } from '@/lib/tenant-context';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const sendEmailMock = sendEmail as jest.MockedFunction<typeof sendEmail>;

describeFn('sole-owner handover before account deletion', () => {
    let prisma: PrismaClient;
    const tenantSlugs: string[] = [];
    const userEmails: string[] = [];
    let seq = 0;
    const uniq = (p: string): string => `${p}-${Date.now()}-${seq++}`;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    beforeEach(() => sendEmailMock.mockClear());

    afterAll(async () => {
        try {
            const ids = (await prisma.tenant.findMany({ where: { slug: { in: tenantSlugs } }, select: { id: true } }))
                .map((t) => t.id);
            if (ids.length) {
                await prisma.auditLog.deleteMany({ where: { tenantId: { in: ids } } });
                // The last-OWNER trigger refuses deleting the last owner row,
                // so demote every owner first.
                await prisma.$executeRawUnsafe(
                    `ALTER TABLE "TenantMembership" DISABLE TRIGGER tenant_membership_last_owner_guard`,
                );
                await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.$executeRawUnsafe(
                    `ALTER TABLE "TenantMembership" ENABLE TRIGGER tenant_membership_last_owner_guard`,
                );
                await prisma.tenantOnboarding.deleteMany({ where: { tenantId: { in: ids } } });
            }
        } catch { /* best effort */ }
        try { await prisma.tenant.deleteMany({ where: { slug: { in: tenantSlugs } } }); } catch { /* noop */ }
        try { await prisma.user.deleteMany({ where: { email: { in: userEmails } } }); } catch { /* noop */ }
        await prisma.$disconnect();
    });

    async function farm(name = 'Ферма Изгрев') {
        const slug = uniq('soh'); tenantSlugs.push(slug);
        const ownerEmail = `${uniq('owner')}@example.com`; userEmails.push(ownerEmail);
        const r = await createTenantWithOwner({ name, slug, ownerEmail, requestId: `req-${slug}` });
        return { slug, tenantId: r.tenant.id, ownerId: r.ownerUserId };
    }

    async function member(
        tenantId: string,
        role: Role,
        user: { suspended?: boolean; deletionPending?: boolean; erased?: boolean; uiLanguage?: string } = {},
    ) {
        const email = `${uniq('m')}@example.com`; userEmails.push(email);
        const u = await prisma.user.create({
            data: {
                email,
                name: `Член ${seq}`,
                uiLanguage: user.uiLanguage ?? 'bg',
                suspendedAt: user.suspended ? new Date() : null,
                deletionRequestedAt: user.deletionPending ? new Date() : null,
                pseudonymisedAt: user.erased ? new Date() : null,
            },
        });
        await prisma.tenantMembership.create({ data: { tenantId, userId: u.id, role, status: 'ACTIVE' } });
        return u;
    }

    const ctx = (userId: string) => ({ userId, requestId: `req-${uniq('h')}` });

    it('lists a farm left without an owner, its colleague count and only the eligible candidates', async () => {
        const f = await farm();
        const editor = await member(f.tenantId, 'EDITOR');
        await member(f.tenantId, 'MECHANISATOR');
        await member(f.tenantId, 'READER', { suspended: true });
        await member(f.tenantId, 'ADMIN', { deletionPending: true });
        await member(f.tenantId, 'READER', { erased: true });

        const farms = await listFarmsLeftWithoutOwner({ userId: f.ownerId });
        const row = farms.find((x) => x.tenantSlug === f.slug);
        expect(row).toBeDefined();
        expect(row!.farmName).toBe('Ферма Изгрев');
        // Every other ACTIVE member counts as a person on the farm — except the
        // erased one, who is nobody any more…
        expect(row!.otherActiveMembers).toBe(4);
        expect(row!.excludedMechanisators).toBe(1);
        expect(row!.needsSecondFactor).toBe(false);
        // …but only one of them may become owner.
        expect(row!.candidates).toEqual([
            { userId: editor.id, name: editor.name, email: editor.email, role: 'EDITOR' },
        ]);
    });

    it('mentions a farm where the caller is alone, with no candidates', async () => {
        const f = await farm('Сам');
        const row = (await listFarmsLeftWithoutOwner({ userId: f.ownerId })).find((x) => x.tenantSlug === f.slug);
        expect(row).toMatchObject({ otherActiveMembers: 0, excludedMechanisators: 0, candidates: [] });
    });

    it('leaves out a farm with a second active owner, and farms the caller does not own', async () => {
        const f = await farm();
        await member(f.tenantId, 'OWNER');
        const editor = await member(f.tenantId, 'EDITOR');

        expect((await listFarmsLeftWithoutOwner({ userId: f.ownerId })).map((x) => x.tenantSlug)).not.toContain(f.slug);
        // An EDITOR owns nothing, so has nothing to hand over.
        expect(await listFarmsLeftWithoutOwner({ userId: editor.id })).toEqual([]);
    });

    it('hands the farm over: candidate OWNER, caller ADMIN, audited, and the new owner is told in their language', async () => {
        const f = await farm('Ферма Слънце');
        const next = await member(f.tenantId, 'EDITOR', { uiLanguage: 'en' });

        const result = await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });
        expect(result).toEqual({ tenantSlug: f.slug, newOwnerUserId: next.id, previousOwnerRole: 'ADMIN' });

        const roles = await prisma.tenantMembership.findMany({
            where: { tenantId: f.tenantId, userId: { in: [f.ownerId, next.id] } },
            select: { userId: true, role: true },
        });
        expect(Object.fromEntries(roles.map((r) => [r.userId, r.role]))).toEqual({
            [f.ownerId]: 'ADMIN',
            [next.id]: 'OWNER',
        });

        const audit = await prisma.auditLog.findFirst({
            where: { tenantId: f.tenantId, action: 'TENANT_OWNERSHIP_TRANSFERRED' },
            select: { userId: true, detailsJson: true },
        });
        expect(audit?.userId).toBe(f.ownerId);
        expect(audit?.detailsJson).toMatchObject({ toUserId: next.id, reason: 'account-deletion-handover' });

        expect(sendEmailMock).toHaveBeenCalledTimes(1);
        const mail = sendEmailMock.mock.calls[0][0];
        expect(mail).toMatchObject({ purpose: 'ownership-handover', to: next.email });
        expect(mail.subject).toBe('You are now the owner of “Ферма Слънце”');
        expect(mail.text).toContain('has handed the farm “Ферма Слънце” on Agrent over to you');
        // The handover comes before any deletion is asked for, and may outlive
        // a cancel: the mail must not say the sender is leaving.
        expect(mail.text).not.toMatch(/clos|delet|leav/i);

        // Handed over once, the farm is no longer the caller's to hand over.
        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id }),
        ).rejects.toMatchObject({ code: 'FARM_NOT_OWNED' });
        expect((await listFarmsLeftWithoutOwner({ userId: f.ownerId })).map((x) => x.tenantSlug)).not.toContain(f.slug);
    });

    it('writes the Bulgarian email for a Bulgarian new owner', async () => {
        const f = await farm('Ферма Роса');
        const next = await member(f.tenantId, 'ADMIN', { uiLanguage: 'bg' });
        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });
        const mail = sendEmailMock.mock.calls[0][0];
        expect(mail.subject).toBe('Вече сте собственик на „Ферма Роса“');
        expect(mail.text).toContain('Ви предаде собствеността на стопанството „Ферма Роса“ в Agrent');
        expect(mail.text).not.toMatch(/закрива|изтри|профила си/);
    });

    it.each([
        ['a МЕХАНИЗАТОР', 'MECHANISATOR' as Role, {}],
        ['a suspended account', 'EDITOR' as Role, { suspended: true }],
        ['an account awaiting deletion', 'EDITOR' as Role, { deletionPending: true }],
        ['an erased account', 'EDITOR' as Role, { erased: true }],
    ])('refuses %s as the new owner and changes nothing', async (_label, role, user) => {
        const f = await farm();
        const target = await member(f.tenantId, role, user);

        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: target.id }),
        ).rejects.toMatchObject({ code: 'HANDOVER_CANDIDATE_INELIGIBLE' });

        const owner = await prisma.tenantMembership.findFirst({
            where: { tenantId: f.tenantId, userId: f.ownerId },
            select: { role: true },
        });
        expect(owner?.role).toBe('OWNER');
        expect(sendEmailMock).not.toHaveBeenCalled();
    });

    it('refuses the caller themself, and somebody who is not a member of that farm', async () => {
        const f = await farm();
        const other = await farm();
        const stranger = await member(other.tenantId, 'EDITOR');

        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: f.ownerId }),
        ).rejects.toMatchObject({ code: 'HANDOVER_CANDIDATE_INELIGIBLE' });
        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: stranger.id }),
        ).rejects.toMatchObject({ code: 'HANDOVER_CANDIDATE_INELIGIBLE' });
    });

    it('gives one answer for a farm the caller does not own and a slug naming nothing', async () => {
        const f = await farm();
        const editor = await member(f.tenantId, 'EDITOR');
        const someone = await member(f.tenantId, 'READER');

        const notOwner = await handOverFarm(ctx(editor.id), { tenantSlug: f.slug, newOwnerUserId: someone.id })
            .catch((e: unknown) => e);
        const nothing = await handOverFarm(ctx(f.ownerId), { tenantSlug: `nope-${uniq('x')}`, newOwnerUserId: editor.id })
            .catch((e: unknown) => e);
        expect(notOwner).toMatchObject({ code: 'FARM_NOT_OWNED' });
        expect(nothing).toMatchObject({ code: 'FARM_NOT_OWNED' });
        expect((notOwner as Error).message).toBe((nothing as Error).message);
    });

    /** Turn the farm's Entra group gate on (a provider with the gate set, plus a mapping) or off. */
    async function entraGate(tenantId: string, on: boolean) {
        const configJson = {
            aadTenantId: randomUUID(), clientId: randomUUID(), groupClaimMode: 'securityGroup',
            enforceGroupGate: on, allowedDomains: [],
        };
        await prisma.tenantIdentityProvider.upsert({
            where: { tenantId_name: { tenantId, name: 'Entra' } },
            update: { configJson },
            create: { tenantId, type: 'ENTRA_ID', name: 'Entra', isEnabled: true, configJson },
        });
        if (on && (await prisma.tenantEntraGroupMapping.count({ where: { tenantId } })) === 0) {
            await prisma.tenantEntraGroupMapping.create({ data: { tenantId, aadGroupId: randomUUID(), role: 'READER' } });
        }
    }

    it('a member the farm\'s Entra gate refuses is not a candidate, in the list or under the lock', async () => {
        const f = await farm();
        await entraGate(f.tenantId, true);
        const passed = await member(f.tenantId, 'EDITOR');
        const refused = await member(f.tenantId, 'EDITOR');
        await prisma.tenantMembership.updateMany({
            where: { tenantId: f.tenantId, userId: refused.id },
            data: { entraGateDeniedAt: new Date() },
        });
        const row = (await listFarmsLeftWithoutOwner({ userId: f.ownerId })).find((x) => x.tenantSlug === f.slug);
        // Control: the colleague who passed IS offered, so the absence is the gate.
        expect(row?.candidates.map((c) => c.userId)).toEqual([passed.id]);
        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: refused.id }),
        ).rejects.toMatchObject({ code: 'HANDOVER_CANDIDATE_INELIGIBLE' });
    });

    it('once the farm switches its gate off, an old stamp excludes nobody', async () => {
        const f = await farm();
        await entraGate(f.tenantId, true);
        const stamped = await member(f.tenantId, 'EDITOR');
        await prisma.tenantMembership.updateMany({
            where: { tenantId: f.tenantId, userId: stamped.id },
            data: { entraGateDeniedAt: new Date() },
        });
        await entraGate(f.tenantId, false);
        const row = (await listFarmsLeftWithoutOwner({ userId: f.ownerId })).find((x) => x.tenantSlug === f.slug);
        expect(row?.candidates.map((c) => c.userId)).toEqual([stamped.id]);
        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: stamped.id });
        const now = await prisma.tenantMembership.findFirstOrThrow({ where: { tenantId: f.tenantId, userId: stamped.id } });
        expect(now.role).toBe('OWNER');
    });

    it('a candidate suspended after the list was read cannot become owner', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        const listed = await listFarmsLeftWithoutOwner({ userId: f.ownerId });
        expect(listed.find((x) => x.tenantSlug === f.slug)?.candidates.map((c) => c.userId)).toContain(next.id);

        await prisma.user.update({ where: { id: next.id }, data: { suspendedAt: new Date() } });
        await expect(
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id }),
        ).rejects.toMatchObject({ code: 'HANDOVER_CANDIDATE_INELIGIBLE' });
    });

    it('a mailer failure does not undo a handover that has happened', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        sendEmailMock.mockRejectedValueOnce(new Error('smtp down'));

        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });
        const role = await prisma.tenantMembership.findFirst({
            where: { tenantId: f.tenantId, userId: next.id },
            select: { role: true },
        });
        expect(role?.role).toBe('OWNER');
    });

    it('a mailer that never answers does not hold the answer past the bound', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        sendEmailMock.mockImplementationOnce(() => new Promise<void>(() => undefined));

        const started = Date.now();
        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });
        const waited = Date.now() - started;

        expect(waited).toBeGreaterThanOrEqual(NEW_OWNER_MAIL_WAIT_MS - 50);
        expect(waited).toBeLessThan(NEW_OWNER_MAIL_WAIT_MS + 2_000);
        const role = await prisma.tenantMembership.findFirst({
            where: { tenantId: f.tenantId, userId: next.id },
            select: { role: true },
        });
        expect(role?.role).toBe('OWNER');
    }, 15_000);

    it.each([
        ['suspended', { suspended: true }],
        ['awaiting deletion', { deletionPending: true }],
        ['erased', { erased: true }],
    ])('still lists the farm when the only other owner is %s — nobody can act as them', async (_l, state) => {
        const f = await farm();
        await member(f.tenantId, 'OWNER', state);
        const row = (await listFarmsLeftWithoutOwner({ userId: f.ownerId })).find((x) => x.tenantSlug === f.slug);
        expect(row).toBeDefined();
        // That owner is no candidate either.
        expect(row!.candidates).toEqual([]);
    });

    it('clears a custom role on promotion, so the new owner holds an owner’s rights', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        const role = await prisma.tenantCustomRole.create({
            data: { tenantId: f.tenantId, name: `Агроном ${uniq('r')}`, baseRole: 'EDITOR', permissionsJson: {} },
        });
        await prisma.tenantMembership.updateMany({
            where: { tenantId: f.tenantId, userId: next.id },
            data: { customRoleId: role.id },
        });

        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });

        // Through the resolver every request uses, not the column: a custom role
        // left in place would read OWNER here and grant an EDITOR's rights.
        const resolved = await resolveTenantContext({ tenantSlug: f.slug }, next.id);
        expect(resolved.role).toBe('OWNER');
        expect(resolved.appPermissions.admin.owner_management).toBe(true);

        const audit = await prisma.auditLog.findFirst({
            where: { tenantId: f.tenantId, action: 'TENANT_OWNERSHIP_TRANSFERRED' },
            select: { detailsJson: true },
        });
        expect(audit?.detailsJson).toMatchObject({ newOwnerClearedCustomRoleId: role.id });
        await prisma.tenantMembership.updateMany({ where: { customRoleId: role.id }, data: { customRoleId: null } });
        await prisma.tenantCustomRole.delete({ where: { id: role.id } });
    });

    it('a session that owes the farm’s second factor cannot hand over, and sees no candidates', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        const owing = [f.tenantId];

        const row = (await listFarmsLeftWithoutOwner({ userId: f.ownerId, mfaPendingTenantIds: owing }))
            .find((x) => x.tenantSlug === f.slug);
        // Flagged, so a client asks for the code instead of reading the empty
        // list as "nobody here can take over".
        expect(row).toMatchObject({ otherActiveMembers: 1, needsSecondFactor: true, candidates: [] });
        // Control: the same farm with nothing owed lists the candidate.
        const clear = (await listFarmsLeftWithoutOwner({ userId: f.ownerId, mfaPendingTenantIds: [] }))
            .find((x) => x.tenantSlug === f.slug);
        expect(clear).toMatchObject({ needsSecondFactor: false });
        expect(clear!.candidates.map((c) => c.userId)).toEqual([next.id]);

        await expect(
            handOverFarm({ ...ctx(f.ownerId), mfaPendingTenantIds: owing }, { tenantSlug: f.slug, newOwnerUserId: next.id }),
        ).rejects.toMatchObject({ code: 'MFA_REQUIRED' });

        const owner = await prisma.tenantMembership.findFirst({
            where: { tenantId: f.tenantId, userId: f.ownerId },
            select: { role: true },
        });
        expect(owner?.role).toBe('OWNER');

        // Control: a factor owed for ANOTHER farm does not hold this one.
        await handOverFarm(
            { ...ctx(f.ownerId), mfaPendingTenantIds: ['some-other-farm'] },
            { tenantSlug: f.slug, newOwnerUserId: next.id },
        );
    });

    it('two handovers of one farm at once leave exactly one new owner', async () => {
        const f = await farm();
        const a = await member(f.tenantId, 'EDITOR');
        const b = await member(f.tenantId, 'ADMIN');

        const results = await Promise.allSettled([
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: a.id }),
            handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: b.id }),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({ code: 'FARM_NOT_OWNED' });

        const owners = await prisma.tenantMembership.findMany({
            where: { tenantId: f.tenantId, role: 'OWNER', status: 'ACTIVE' },
            select: { userId: true },
        });
        expect(owners).toHaveLength(1);
        expect([a.id, b.id]).toContain(owners[0].userId);
        expect(
            await prisma.auditLog.count({ where: { tenantId: f.tenantId, action: 'TENANT_OWNERSHIP_TRANSFERRED' } }),
        ).toBe(1);
    });

    it('a caller whose deletion is pending can still hand over — the freeze is what the step is for', async () => {
        const f = await farm();
        const next = await member(f.tenantId, 'EDITOR');
        await requestAccountDeletion(f.ownerId);

        await handOverFarm(ctx(f.ownerId), { tenantSlug: f.slug, newOwnerUserId: next.id });
        const role = await prisma.tenantMembership.findFirst({
            where: { tenantId: f.tenantId, userId: next.id },
            select: { role: true },
        });
        expect(role?.role).toBe('OWNER');
    });

    it('getAccountDeletionState: nothing pending, then the date the sweep will use', async () => {
        const f = await farm();
        expect(await getAccountDeletionState(f.ownerId)).toBeNull();

        await requestAccountDeletion(f.ownerId);
        const state = await getAccountDeletionState(f.ownerId);
        const row = await prisma.user.findUnique({ where: { id: f.ownerId }, select: { deletionRequestedAt: true } });
        expect(state?.requestedAt).toBe(row!.deletionRequestedAt!.toISOString());
        expect(new Date(state!.erasesAt).getTime() - row!.deletionRequestedAt!.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    });
});
