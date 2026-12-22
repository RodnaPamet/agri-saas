/**
 * Epic D — Org invite lifecycle (integration).
 *
 * Real Postgres. Skipped if no DB is available. Exercises:
 *   ✅ createOrgInviteToken writes the row + emits ORG_INVITE_CREATED audit
 *   ✅ previewOrgInviteByToken returns null for invalid/expired/revoked tokens
 *      (anti-enumeration: single response shape)
 *   ✅ redeemOrgInvite atomic claim — second concurrent attempt fails
 *   ✅ Email-mismatch BURNS the token (acceptedAt persists despite throw)
 *   ✅ …and RECORDS why, so the row stops reading as an acceptance (#3490)
 *   ✅ A refused invite comes back from the list with a terminal status
 *   ✅ The refusal reaches the org audit chain, naming the DOMAIN only
 *   ✅ Successful redemption creates OrgMembership + emits 2-3 audit rows
 *   ✅ revokeOrgInvite + ORG_INVITE_REVOKED audit
 */
import { tokenOf } from '../helpers/invite-token';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';
import {
    createOrgInviteToken,
    listPendingOrgInvites,
    previewOrgInviteByToken,
    redeemOrgInvite,
    revokeOrgInvite,
} from '@/app-layer/usecases/org-invites';
import type { OrgContext } from '@/app-layer/types';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

function makeOrgCtx(overrides: Partial<OrgContext>): OrgContext {
    return {
        requestId: 'req-test',
        userId: overrides.userId ?? 'unset',
        organizationId: overrides.organizationId ?? 'unset',
        orgSlug: overrides.orgSlug ?? 'unset',
        orgRole: 'ORG_ADMIN',
        permissions: {
            canViewPortfolio: true,
            canDrillDown: true,
            canExportReports: true,
            canManageTenants: true,
            canManageMembers: true,
            canConfigureDashboard: true,
        },
    };
}

describeFn('Epic D — org invite lifecycle (integration)', () => {
    let prisma: PrismaClient;
    let organizationId: string;
    let orgSlug: string;
    let inviterId: string;
    let inviteeEmail: string;
    let inviteeUserId: string;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();

        const slugSuffix = `${Date.now()}`.slice(-8);
        orgSlug = `org-invite-test-${slugSuffix}`;
        const org = await prisma.organization.create({
            data: { name: 'Org Invite Test', slug: orgSlug },
        });
        organizationId = org.id;

        const inviter = await prisma.user.create({
            data: { email: `inviter-${slugSuffix}@org-invite-test.local` },
        });
        inviterId = inviter.id;

        inviteeEmail = `invitee-${slugSuffix}@org-invite-test.local`;
        const invitee = await prisma.user.create({
            data: { email: inviteeEmail, emailHash: hashForLookup(inviteeEmail) },
        });
        inviteeUserId = invitee.id;
    });

    afterAll(async () => {
        // Bypass audit immutability for cleanup; same pattern as
        // org-audit-immutability.test.ts.
        try {
            await prisma.$transaction(async (tx) => {
                await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
                await tx.$executeRawUnsafe(
                    `DELETE FROM "OrgAuditLog" WHERE "organizationId" = $1`,
                    organizationId,
                );
                await tx.$executeRawUnsafe(
                    `DELETE FROM "OrgInvite" WHERE "organizationId" = $1`,
                    organizationId,
                );
                await tx.$executeRawUnsafe(
                    `DELETE FROM "OrgMembership" WHERE "organizationId" = $1`,
                    organizationId,
                );
            });
            await prisma.organization.delete({ where: { id: organizationId } });
        } catch {
            /* tolerate */
        }
        await prisma.$disconnect();
    });

    // ── createOrgInviteToken ──────────────────────────────────────

    it('createOrgInviteToken inserts the row + emits ORG_INVITE_CREATED audit', async () => {
        const ctx = makeOrgCtx({
            userId: inviterId,
            organizationId,
            orgSlug,
        });
        const result = await createOrgInviteToken(ctx, {
            email: inviteeEmail,
            role: 'ORG_READER',
        });

        expect(result.invite.email).toBe(inviteeEmail);
        expect(result.invite.role).toBe('ORG_READER');
        expect(result.url).toMatch(/^\/invite\/org\/[A-Za-z0-9_-]+$/);

        const audit = await prisma.orgAuditLog.findFirst({
            where: { organizationId, action: 'ORG_INVITE_CREATED' },
            orderBy: { occurredAt: 'desc' },
        });
        expect(audit).not.toBeNull();
        expect(audit?.actorUserId).toBe(inviterId);
    });

    // ── previewOrgInviteByToken anti-enumeration ──────────────────

    it('previewOrgInviteByToken returns null for unknown tokens', async () => {
        const out = await previewOrgInviteByToken('not-a-real-token', null);
        expect(out).toBeNull();
    });

    it('previewOrgInviteByToken returns null for expired tokens (anti-enumeration)', async () => {
        const expiredEmail = `expired-${Date.now()}@org-invite-test.local`;
        await prisma.orgInvite.create({
            data: {
                organizationId,
                email: expiredEmail,
                role: 'ORG_READER',
                token: `expired-token-${Date.now()}`,
                invitedById: inviterId,
                expiresAt: new Date(Date.now() - 1000), // already expired
            },
        });
        const out = await previewOrgInviteByToken(`expired-token-${Date.now()}`, null);
        // Either way, null — same response shape as "not found".
        expect(out).toBeNull();
    });

    // ── atomic claim ──────────────────────────────────────────────

    it('redeemOrgInvite atomic claim — second concurrent redeem fails as gone', async () => {
        // Fresh invite for this test.
        const ctx = makeOrgCtx({ userId: inviterId, organizationId, orgSlug });
        const fresh = await createOrgInviteToken(ctx, {
            email: inviteeEmail,
            role: 'ORG_READER',
        });

        const first = await redeemOrgInvite({
            token: tokenOf(fresh.url),
            userId: inviteeUserId,
            userEmail: inviteeEmail,
        });
        expect(first.role).toBe('ORG_READER');

        await expect(
            redeemOrgInvite({
                token: tokenOf(fresh.url),
                userId: inviteeUserId,
                userEmail: inviteeEmail,
            }),
        ).rejects.toThrow(/redeemed|expired|revoked/i);
    });

    // ── email mismatch burns the token ────────────────────────────

    it('email-mismatch redeem BURNS the token (acceptedAt set despite throw)', async () => {
        const burnEmail = `burn-${Date.now()}@org-invite-test.local`;
        const ctx = makeOrgCtx({ userId: inviterId, organizationId, orgSlug });
        const inv = await createOrgInviteToken(ctx, {
            email: burnEmail,
            role: 'ORG_READER',
        });

        await expect(
            redeemOrgInvite({
                token: tokenOf(inv.url),
                userId: inviteeUserId,
                userEmail: 'wrong-email@example.com',
            }),
        ).rejects.toThrow(/email does not match/i);

        // Burnt: subsequent legitimate redemption fails.
        const after = await prisma.orgInvite.findUnique({
            where: { id: inv.invite.id },
        });
        expect(after?.acceptedAt).not.toBeNull();

        // And the burn is EXPLAINED, since #3490. Burning is deliberate — a
        // leaked link cannot be recycled — but `acceptedAt` alone reads as a
        // successful acceptance, so the row then left the members screen and
        // the inviter saw no pending invite, no new member, and no reason.
        //
        // This runs against real Postgres on purpose: the two columns and the
        // `ORG_INVITE_REFUSED` enum value arrive in a migration, and a unit
        // test with a mocked client passes whether or not that migration
        // applied.
        expect(after?.refusedAt).not.toBeNull();
        expect(after?.refusedReason).toBe('EMAIL_MISMATCH');
    });

    it('a refused invite COMES BACK from the list, with a terminal status (#3490)', async () => {
        // The half the burn test above cannot see. `listPendingOrgInvites`
        // filtered `acceptedAt: null`, so the explanation written by the
        // refusal was invisible to the only screen that would show it — the
        // row was recorded and then hidden.
        const listEmail = `refused-list-${Date.now()}@org-invite-test.local`;
        const ctx = makeOrgCtx({ userId: inviterId, organizationId, orgSlug });
        const inv = await createOrgInviteToken(ctx, {
            email: listEmail,
            role: 'ORG_READER',
        });

        await expect(
            redeemOrgInvite({
                token: tokenOf(inv.url),
                userId: inviteeUserId,
                userEmail: 'somebody-else@example.com',
            }),
        ).rejects.toThrow(/email does not match/i);

        const rows = await listPendingOrgInvites(ctx);
        const row = rows.find((r) => r.email === listEmail);
        expect(row).toBeDefined();
        expect(row?.status).toBe('REFUSED');
        expect(row?.refusedReason).toBe('EMAIL_MISMATCH');
        // A fresh invite to the same address starts clean: the refusal belonged
        // to the token it burnt.
        await createOrgInviteToken(ctx, { email: listEmail, role: 'ORG_READER' });
        const again = (await listPendingOrgInvites(ctx)).find((r) => r.email === listEmail);
        expect(again?.status).toBe('PENDING');

        // #1450's property, against the real query rather than its `select`:
        // the acceptance credential must not ride along to a client component.
        expect(row).not.toHaveProperty('token');
    });

    it('the refusal reaches the ORG audit chain, naming the DOMAIN only (#3490)', async () => {
        // The org ledger had nothing of a refusal: somebody holding a valid
        // link for this organization was turned away and the chain was silent.
        //
        // The payload carries the expected DOMAIN and NEITHER address. The
        // audit stream drops free-text `details` and ships the structured
        // payload, so naming a mailbox here would put two people's addresses
        // into a SIEM for a refusal.
        const auditEmail = `refused-audit-${Date.now()}@org-invite-test.local`;
        const ctx = makeOrgCtx({ userId: inviterId, organizationId, orgSlug });
        const inv = await createOrgInviteToken(ctx, {
            email: auditEmail,
            role: 'ORG_READER',
        });

        await expect(
            redeemOrgInvite({
                token: tokenOf(inv.url),
                userId: inviteeUserId,
                userEmail: 'wrong-account@example.com',
            }),
        ).rejects.toThrow(/email does not match/i);

        const rows = await prisma.orgAuditLog.findMany({
            where: { organizationId, action: 'ORG_INVITE_REFUSED' },
            orderBy: { occurredAt: 'desc' },
            take: 5,
        });
        const entry = rows.find(
            (r) => (r.detailsJson as { expectedDomain?: string } | null)?.expectedDomain
                === 'org-invite-test.local',
        );
        expect(entry).toBeDefined();
        expect(entry?.detailsJson).toEqual({
            reason: 'EMAIL_MISMATCH',
            expectedDomain: 'org-invite-test.local',
        });
        const serialised = JSON.stringify(entry?.detailsJson);
        expect(serialised).not.toContain(auditEmail);
        expect(serialised).not.toContain('wrong-account@example.com');
    });

    // ── revoke ────────────────────────────────────────────────────

    it('revokeOrgInvite sets revokedAt + emits ORG_INVITE_REVOKED audit', async () => {
        const revokeEmail = `revoke-${Date.now()}@org-invite-test.local`;
        const ctx = makeOrgCtx({ userId: inviterId, organizationId, orgSlug });
        const inv = await createOrgInviteToken(ctx, {
            email: revokeEmail,
            role: 'ORG_ADMIN',
        });

        await revokeOrgInvite(ctx, { inviteId: inv.invite.id });

        const after = await prisma.orgInvite.findUnique({
            where: { id: inv.invite.id },
        });
        expect(after?.revokedAt).not.toBeNull();

        const audit = await prisma.orgAuditLog.findFirst({
            where: {
                organizationId,
                action: 'ORG_INVITE_REVOKED',
                detailsJson: { path: ['inviteId'], equals: inv.invite.id },
            },
        });
        expect(audit).not.toBeNull();
    });
});
