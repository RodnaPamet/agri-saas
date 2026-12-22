/**
 * The audit screen names people at READ time; the stored row names nobody
 * (2026-12-22).
 *
 * Driven through the real writers: farm creation, an invitation, a role
 * change and a removal. The assertion is in two halves:
 *   - the STORED row (read raw) holds no address — not in `details`, not in
 *     `detailsJson`;
 *   - `listAuditLogs` shows the member's name and address, the invited
 *     address while the invitation exists, and "(erased account)" once the
 *     member is erased — the same stored row, read again.
 */
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { getPermissionsForRole } from '@/lib/permissions';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { createInviteToken } from '@/app-layer/usecases/tenant-invites';
import { updateTenantMemberRole } from '@/app-layer/usecases/tenant-admin';
import { ERASED_ACCOUNT_LABEL, listAuditLogs } from '@/app-layer/usecases/auditLog';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const SFX = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const slug = `alnr-${SFX}`;
const ownerEmail = `alnr-owner-${SFX}@example.test`;
const memberEmail = `alnr-member-${SFX}@example.test`;
const inviteeEmail = `alnr-invitee-${SFX}@example.test`;

describeFn('audit rows name nobody; the screen resolves names when read', () => {
    let prisma: PrismaClient;
    let tenantId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    afterAll(async () => {
        try {
            if (tenantId) {
                await prisma.auditLog.deleteMany({ where: { tenantId } });
                await prisma.tenantInvite.deleteMany({ where: { tenantId } });
                await prisma.tenantMembership.deleteMany({ where: { tenantId } });
                await prisma.tenantOnboarding.deleteMany({ where: { tenantId } });
                await prisma.tenant.deleteMany({ where: { id: tenantId } });
            }
            await prisma.user.deleteMany({ where: { email: { in: [ownerEmail, memberEmail] } } });
        } catch { /* best effort */ }
        await prisma.$disconnect();
    });

    it('writes ids, and shows names, then "(erased account)"', async () => {
        const created = await createTenantWithOwner({ name: `ALNR ${SFX}`, slug, ownerEmail, requestId: `req-${SFX}` });
        tenantId = created.tenant.id;
        const ownerCtx = makeRequestContext('OWNER', {
            userId: created.ownerUserId, tenantId, tenantSlug: slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });

        const member = await prisma.user.create({
            data: { email: memberEmail, emailHash: hashForLookup(memberEmail), name: 'Иван Член' },
        });
        const membership = await prisma.tenantMembership.create({
            data: { tenantId, userId: member.id, role: 'READER', status: 'ACTIVE' },
        });
        const { invite } = await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'EDITOR' });
        await updateTenantMemberRole(ownerCtx, { membershipId: membership.id, role: 'EDITOR' });

        // The stored rows name nobody by address.
        const raw = await prisma.auditLog.findMany({
            where: { tenantId },
            select: { action: true, details: true, detailsJson: true },
        });
        expect(raw.map((r) => r.action)).toEqual(
            expect.arrayContaining(['TENANT_CREATED', 'MEMBER_INVITED', 'MEMBER_ROLE_CHANGED']),
        );
        for (const r of raw) {
            const text = JSON.stringify(r);
            for (const address of [ownerEmail, memberEmail, inviteeEmail]) {
                expect([r.action, text.includes(address)]).toEqual([r.action, false]);
            }
        }

        // Read time: names come back.
        // `logEvent` appends a context line; the sentence is the first one.
        const first = (d: string | null | undefined) => (d ?? '').split('\n')[0];
        const shown = await listAuditLogs(ownerCtx);
        const roleRow = shown.find((r) => r.action === 'MEMBER_ROLE_CHANGED')!;
        expect(first(roleRow.details)).toBe(`Role changed: READER → EDITOR for member Иван Член (${memberEmail})`);
        const inviteRow = shown.find((r) => r.action === 'MEMBER_INVITED')!;
        expect(first(inviteRow.details)).toBe(`Invited ${inviteeEmail} as EDITOR`);

        // Erase the member (the column the screen reads) and drop the
        // invitation, as erasure does: the same stored rows, read again.
        await prisma.user.update({ where: { id: member.id }, data: { pseudonymisedAt: new Date() } });
        await prisma.tenantInvite.delete({ where: { id: invite.id } });
        const after = await listAuditLogs(ownerCtx);
        expect(first(after.find((r) => r.action === 'MEMBER_ROLE_CHANGED')!.details))
            .toBe(`Role changed: READER → EDITOR for member ${ERASED_ACCOUNT_LABEL}`);
        // An invitation nothing resolves keeps its id: never a guessed name.
        expect(first(after.find((r) => r.action === 'MEMBER_INVITED')!.details)).toBe(`Invited ${invite.id} as EDITOR`);
        for (const r of after) expect(JSON.stringify(r)).not.toContain(memberEmail);
    });
});
