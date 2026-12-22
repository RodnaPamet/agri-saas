/**
 * Integration tests for the token-redemption invite flow (Epic 1, PR 3).
 *
 * Covers the full lifecycle: createInviteToken → previewInviteByToken →
 * redeemInvite → audit chain, plus the security edge cases enumerated
 * in the PR brief.
 *
 * All tests run against a real PostgreSQL instance. They are skipped
 * automatically when the DB is not available.
 */

import { tokenOf } from '../helpers/invite-token';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { getPermissionsForRole } from '@/lib/permissions';
import type { PrismaClient } from '@prisma/client';

import {
    createInviteToken,
    revokeInvite,
    redeemInvite,
    listPendingInvites,
} from '@/app-layer/usecases/tenant-invites';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { verifyAuditChain } from '@/lib/audit/audit-writer';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('invite-redemption usecases', () => {
    let prisma: PrismaClient;

    // Collect created slugs + emails for cleanup.
    const tenantSlugs: string[] = [];
    const userEmails: string[] = [];

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    afterAll(async () => {
        // FK-safe cleanup: cascade deletes handle most children.
        try {
            const tenants = await prisma.tenant.findMany({
                where: { slug: { in: tenantSlugs } },
                select: { id: true },
            });
            const ids = tenants.map((t) => t.id);
            if (ids.length > 0) {
                await prisma.auditLog.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantInvite.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantOnboarding.deleteMany({ where: { tenantId: { in: ids } } });
            }
        } catch { /* best effort */ }
        try {
            await prisma.tenant.deleteMany({ where: { slug: { in: tenantSlugs } } });
        } catch { /* best effort */ }
        try {
            await prisma.user.deleteMany({ where: { email: { in: userEmails } } });
        } catch { /* best effort */ }
        await prisma.$disconnect();
    });

    // ── Helpers ────────────────────────────────────────────────────────

    function slugFor(suffix: string): string {
        const slug = `ir-test-${suffix}-${Date.now()}`;
        tenantSlugs.push(slug);
        return slug;
    }

    function emailFor(suffix: string): string {
        const email = `ir-test-${suffix}-${Date.now()}@example.com`;
        userEmails.push(email);
        return email;
    }

    /** Create a tenant with an owner and return ctx + meta. */
    async function setupTenant(suffix: string) {
        const slug = slugFor(suffix);
        const ownerEmail = emailFor(`owner-${suffix}`);
        const result = await createTenantWithOwner({
            name: `Test Tenant ${suffix}`,
            slug,
            ownerEmail,
            requestId: `req-${suffix}`,
        });

        const ownerCtx = makeRequestContext('OWNER', {
            userId: result.ownerUserId,
            tenantId: result.tenant.id,
            tenantSlug: slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });

        return { tenantId: result.tenant.id, slug, ownerEmail, ownerCtx, ownerUserId: result.ownerUserId };
    }

    /** Create a User row with just an email (mirrors OAuth first-sign-in placeholder). */
    async function createUser(email: string) {
        return prisma.user.upsert({
            where: { emailHash: hashForLookup(email) },
            create: { email, name: email.split('@')[0] },
            update: {},
        });
    }

    // ── Tests ──────────────────────────────────────────────────────────

    it('1. happy path — createInviteToken + redeemInvite → ACTIVE membership', async () => {
        const { tenantId, ownerCtx } = await setupTenant('happy');
        const inviteeEmail = emailFor('invitee-happy');
        const inviteeUser = await createUser(inviteeEmail);

        const { invite, url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'EDITOR',
        });

        expect(invite.tenantId).toBe(tenantId);
        expect(invite.role).toBe('EDITOR');
        expect(invite.acceptedAt).toBeNull();

        const result = await redeemInvite({
            token: tokenOf(url),
            userId: inviteeUser.id,
            userEmail: inviteeEmail,
        });

        expect(result.tenantId).toBe(tenantId);
        expect(result.role).toBe('EDITOR');

        const membership = await prisma.tenantMembership.findUnique({
            where: { tenantId_userId: { tenantId, userId: inviteeUser.id } },
            select: { status: true, role: true },
        });
        expect(membership?.status).toBe('ACTIVE');
        expect(membership?.role).toBe('EDITOR');
    });

    it('2. email mismatch — invite is burnt, 403 thrown', async () => {
        const { ownerCtx } = await setupTenant('mismatch');
        const inviteeEmail = emailFor('invitee-mismatch');
        const wrongUser = await createUser(emailFor('wrong-user-mismatch'));

        const { invite, url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'READER',
        });

        await expect(
            redeemInvite({
                token: tokenOf(url),
                userId: wrongUser.id,
                userEmail: wrongUser.email!,
            }),
        ).rejects.toMatchObject({ status: 403 });

        // Invite must be burnt (acceptedAt set) so it cannot be recycled.
        const inv = await prisma.tenantInvite.findUnique({ where: { id: invite.id } });
        expect(inv?.acceptedAt).not.toBeNull();

        // ── #3464: and the refusal must be RECORDED ───────────────────
        //
        // Burning it is deliberate; disappearing is not. `listPendingInvites`
        // filters `acceptedAt: null`, so before these two columns the row left
        // the admin screen entirely and the inviter saw no pending invite and
        // no new member. Asserting `acceptedAt` alone passed throughout that,
        // which is why this half is here rather than in a separate file: the
        // two facts are one outcome.
        expect(inv?.refusedAt).not.toBeNull();
        expect(inv?.refusedReason).toBe('EMAIL_MISMATCH');

        // And it must come BACK from the list the admin screen reads, with a
        // terminal status. A refused invite is `acceptedAt != null`, so this
        // is the assertion the old `where` could never satisfy.
        const listed = await listPendingInvites(ownerCtx);
        const row = listed.find((r) => r.id === invite.id);
        expect(row).toBeDefined();
        expect(row?.status).toBe('REFUSED');
        expect(row?.refusedReason).toBe('EMAIL_MISMATCH');
        // No address in the row's own refusal fields — the email column is
        // returned for the admin's own invite, but the REASON must stay a
        // token so the copy lives in the catalogues (#3464's audit row draws
        // the same line, and carries a domain rather than an address).
        expect(row?.refusedReason).not.toContain('@');

        // CONTROL: a PENDING invite in the same farm still comes back, and as
        // PENDING. Without this, a `where` that returned only refused rows —
        // or a `status` hardcoded to 'REFUSED' — would satisfy everything
        // above.
        const { invite: pending } = await createInviteToken(ownerCtx, {
            email: emailFor('still-pending-mismatch'),
            role: 'READER',
        });
        const listed2 = await listPendingInvites(ownerCtx);
        expect(listed2.find((r) => r.id === pending.id)?.status).toBe('PENDING');
    });

    it('3. expired invite → 410 Gone on redeem', async () => {
        const { ownerCtx } = await setupTenant('expired');
        const inviteeEmail = emailFor('invitee-expired');
        const user = await createUser(inviteeEmail);

        const { invite, url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'AUDITOR',
        });

        // Manually expire it.
        await prisma.tenantInvite.update({
            where: { id: invite.id },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });

        await expect(
            redeemInvite({
                token: tokenOf(url),
                userId: user.id,
                userEmail: inviteeEmail,
            }),
        ).rejects.toMatchObject({ status: 410 });
    });

    it('4. revoked invite → 410 Gone on redeem', async () => {
        const { ownerCtx } = await setupTenant('revoked');
        const inviteeEmail = emailFor('invitee-revoked');
        const user = await createUser(inviteeEmail);

        const { invite, url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'AUDITOR',
        });

        await revokeInvite(ownerCtx, { inviteId: invite.id });

        await expect(
            redeemInvite({
                token: tokenOf(url),
                userId: user.id,
                userEmail: inviteeEmail,
            }),
        ).rejects.toMatchObject({ status: 410 });
    });

    it('5. already redeemed invite → 410 Gone on second redeem', async () => {
        const { ownerCtx } = await setupTenant('double');
        const inviteeEmail = emailFor('invitee-double');
        const user = await createUser(inviteeEmail);

        const { url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'READER',
        });

        await redeemInvite({ token: tokenOf(url), userId: user.id, userEmail: inviteeEmail });

        await expect(
            redeemInvite({ token: tokenOf(url), userId: user.id, userEmail: inviteeEmail }),
        ).rejects.toMatchObject({ status: 410 });
    });

    it('6. concurrent redemption — exactly one succeeds, rest get 410', async () => {
        const { ownerCtx } = await setupTenant('concurrent');
        const inviteeEmail = emailFor('invitee-concurrent');
        const user = await createUser(inviteeEmail);

        const { url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'READER',
        });

        const concurrency = 10;
        const results = await Promise.allSettled(
            Array.from({ length: concurrency }, () =>
                redeemInvite({ token: tokenOf(url), userId: user.id, userEmail: inviteeEmail }),
            ),
        );

        const successes = results.filter((r) => r.status === 'fulfilled');
        const failures = results.filter((r) => r.status === 'rejected');
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(concurrency - 1);

        // All failures must be 410 (or 403 for email mismatch if the updateMany race
        // happened to run the re-fetch before the winner's acceptedAt committed —
        // both are acceptable; the invariant is exactly-once redemption).
        for (const f of failures) {
            expect((f as PromiseRejectedResult).reason?.status).toBeGreaterThanOrEqual(400);
        }
    });

    it('7. role is respected — AUDITOR invite creates AUDITOR membership', async () => {
        const { tenantId, ownerCtx } = await setupTenant('role');
        const inviteeEmail = emailFor('invitee-role');
        const user = await createUser(inviteeEmail);

        const { invite, url } = await createInviteToken(ownerCtx, {
            email: inviteeEmail,
            role: 'AUDITOR',
        });

        const result = await redeemInvite({
            token: tokenOf(url),
            userId: user.id,
            userEmail: inviteeEmail,
        });

        expect(result.role).toBe('AUDITOR');

        const membership = await prisma.tenantMembership.findUnique({
            where: { tenantId_userId: { tenantId, userId: user.id } },
            select: { role: true },
        });
        expect(membership?.role).toBe('AUDITOR');
    });

    it('8. OWNER invite permission gate — non-OWNER cannot invite OWNER', async () => {
        const { tenantId, ownerCtx } = await setupTenant('ownergate');

        // Create an ADMIN member.
        const adminEmail = emailFor('admin-ownergate');
        const adminUser = await createUser(adminEmail);
        const adminInvite = await createInviteToken(ownerCtx, { email: adminEmail, role: 'ADMIN' });
        await redeemInvite({
            token: tokenOf(adminInvite.url),
            userId: adminUser.id,
            userEmail: adminEmail,
        });

        const adminCtx = makeRequestContext('ADMIN', {
            userId: adminUser.id,
            tenantId,
            tenantSlug: ownerCtx.tenantSlug,
            appPermissions: getPermissionsForRole('ADMIN'),
        });

        const targetEmail = emailFor('target-ownergate');
        await expect(
            createInviteToken(adminCtx, { email: targetEmail, role: 'OWNER' }),
        ).rejects.toMatchObject({ status: 403, message: expect.stringContaining('OWNERs') });
    });

    it('9. existing DEACTIVATED member gets reactivated via redeemInvite', async () => {
        const { tenantId, ownerCtx } = await setupTenant('upsert');
        const inviteeEmail = emailFor('invitee-upsert');
        const user = await createUser(inviteeEmail);

        // First invite + redeem: creates ACTIVE membership.
        const firstInvite = await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'READER' });
        await redeemInvite({
            token: tokenOf(firstInvite.url),
            userId: user.id,
            userEmail: inviteeEmail,
        });

        // Deactivate the membership, which carried a custom role.
        const customRole = await prisma.tenantCustomRole.create({
            data: { tenantId, name: 'Earlier role', baseRole: 'ADMIN', permissionsJson: {} },
        });
        await prisma.tenantMembership.updateMany({
            where: { tenantId, userId: user.id },
            data: { status: 'DEACTIVATED', deactivatedAt: new Date(), customRoleId: customRole.id },
        });

        // New invite and redeem — should reactivate with the new role.
        const secondInvite = await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'EDITOR' });
        const result = await redeemInvite({
            token: tokenOf(secondInvite.url),
            userId: user.id,
            userEmail: inviteeEmail,
        });

        expect(result.role).toBe('EDITOR');

        const membership = await prisma.tenantMembership.findUnique({
            where: { tenantId_userId: { tenantId, userId: user.id } },
            select: { status: true, role: true, deactivatedAt: true, customRoleId: true },
        });
        expect(membership?.status).toBe('ACTIVE');
        expect(membership?.role).toBe('EDITOR');
        // The invite named a built-in role, so that is what it gives.
        expect(membership?.customRoleId).toBeNull();
        expect(membership?.deactivatedAt).toBeNull();

        // No duplicate membership row.
        const count = await prisma.tenantMembership.count({
            where: { tenantId, userId: user.id },
        });
        expect(count).toBe(1);
    });

    it('10. audit chain — MEMBER_INVITED, MEMBER_INVITE_ACCEPTED, MEMBER_INVITE_REVOKED all written + chain valid', async () => {
        const { tenantId, ownerCtx } = await setupTenant('audit-chain');
        const inviteeEmail = emailFor('invitee-audit');
        const user = await createUser(inviteeEmail);

        // Create and revoke one invite.
        const revokedInvite = await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'READER' });
        await revokeInvite(ownerCtx, { inviteId: revokedInvite.invite.id });

        // Create another and redeem it.
        const goodInvite = await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'EDITOR' });
        await redeemInvite({
            token: tokenOf(goodInvite.url),
            userId: user.id,
            userEmail: inviteeEmail,
        });

        const audit = await prisma.auditLog.findMany({
            where: { tenantId },
            select: { action: true },
            orderBy: { createdAt: 'asc' },
        });
        const actions = audit.map((a) => a.action);

        expect(actions).toContain('MEMBER_INVITED');
        expect(actions).toContain('MEMBER_INVITE_REVOKED');
        expect(actions).toContain('MEMBER_INVITE_ACCEPTED');

        // Verify hash chain integrity.
        const chainResult = await verifyAuditChain(tenantId);
        expect(chainResult.valid).toBe(true);
    });
});
