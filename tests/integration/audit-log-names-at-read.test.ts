/**
 * Member entries name the member by id when stored, and by address when read
 * (2026-12-22).
 *
 * Driven through the real writers: farm creation, an invitation, a role change
 * and a removal. Two halves:
 *   - the STORED rows (read raw) hold no member or invitee address;
 *   - `listAuditLogs` shows the member's address in place of `user <id>`, as
 *     the screen did before the writers stopped storing it, including after
 *     the member has left; `(erased account)` once the account is erased; and
 *     a user id that is not a member of THIS farm is left as it is.
 */
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { getPermissionsForRole } from '@/lib/permissions';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { createInviteToken } from '@/app-layer/usecases/tenant-invites';
import { removeTenantMember, updateTenantMemberRole } from '@/app-layer/usecases/tenant-admin';
import { ERASED_ACCOUNT_LABEL, listAuditLogs, resolveAuditSubjects } from '@/app-layer/usecases/auditLog';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const SFX = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const slug = `alnr-${SFX}`;
const ownerEmail = `alnr-owner-${SFX}@example.test`;
const memberEmail = `alnr-member-${SFX}@example.test`;
const leaverEmail = `alnr-leaver-${SFX}@example.test`;
const strangerEmail = `alnr-stranger-${SFX}@example.test`;
const inviteeEmail = `alnr-invitee-${SFX}@example.test`;

describeFn('member entries are stored by id and read by address', () => {
    let prisma: PrismaClient;
    let tenantId = '';
    let otherTenantId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    afterAll(async () => {
        try {
            if (otherTenantId) {
                await prisma.tenantMembership.deleteMany({ where: { tenantId: otherTenantId } });
                await prisma.tenant.deleteMany({ where: { id: otherTenantId } });
            }
            if (tenantId) {
                await prisma.auditLog.deleteMany({ where: { tenantId } });
                await prisma.tenantInvite.deleteMany({ where: { tenantId } });
                await prisma.tenantMembership.deleteMany({ where: { tenantId } });
                await prisma.tenantOnboarding.deleteMany({ where: { tenantId } });
                await prisma.tenant.deleteMany({ where: { id: tenantId } });
            }
            await prisma.user.deleteMany({
                where: { email: { in: [ownerEmail, memberEmail, leaverEmail, strangerEmail] } },
            });
        } catch { /* best effort */ }
        await prisma.$disconnect();
    });

    const mkUser = (email: string) => prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    // `logEvent` appends a context line; the sentence is the first one.
    const first = (d: string | null | undefined) => (d ?? '').split('\n')[0];

    it('stores ids, shows addresses, then "(erased account)"', async () => {
        const created = await createTenantWithOwner({ name: `ALNR ${SFX}`, slug, ownerEmail, requestId: `req-${SFX}` });
        tenantId = created.tenant.id;
        const ownerCtx = makeRequestContext('OWNER', {
            userId: created.ownerUserId, tenantId, tenantSlug: slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });

        const member = await mkUser(memberEmail);
        const leaver = await mkUser(leaverEmail);
        const membership = await prisma.tenantMembership.create({
            data: { tenantId, userId: member.id, role: 'READER', status: 'ACTIVE' },
        });
        const leaverMembership = await prisma.tenantMembership.create({
            data: { tenantId, userId: leaver.id, role: 'READER', status: 'ACTIVE' },
        });
        await createInviteToken(ownerCtx, { email: inviteeEmail, role: 'EDITOR' });
        await updateTenantMemberRole(ownerCtx, { membershipId: membership.id, role: 'EDITOR' });
        await removeTenantMember(ownerCtx, { membershipId: leaverMembership.id });

        const raw = await prisma.auditLog.findMany({
            where: { tenantId },
            select: { action: true, details: true, detailsJson: true },
        });
        expect(raw.map((r) => r.action)).toEqual(
            expect.arrayContaining(['MEMBER_INVITED', 'MEMBER_ROLE_CHANGED', 'MEMBER_REMOVED']),
        );
        for (const r of raw) {
            const text = JSON.stringify(r);
            for (const address of [memberEmail, leaverEmail, inviteeEmail]) {
                expect([r.action, text.includes(address)]).toEqual([r.action, false]);
            }
        }

        const shown = await listAuditLogs(ownerCtx);
        expect(first(shown.find((r) => r.action === 'MEMBER_ROLE_CHANGED')!.details))
            .toBe(`Role changed: READER → EDITOR for ${memberEmail}`);
        // A member who has left reads as before: the address, nothing more.
        expect(first(shown.find((r) => r.action === 'MEMBER_REMOVED')!.details))
            .toBe(`Removed member: ${leaverEmail}`);

        await prisma.user.update({ where: { id: member.id }, data: { pseudonymisedAt: new Date() } });
        const after = await listAuditLogs(ownerCtx);
        expect(first(after.find((r) => r.action === 'MEMBER_ROLE_CHANGED')!.details))
            .toBe(`Role changed: READER → EDITOR for ${ERASED_ACCOUNT_LABEL}`);
        for (const r of after) expect(JSON.stringify(r)).not.toContain(memberEmail);
    });

    it('never names somebody who is not a member of this farm', async () => {
        const stranger = await mkUser(strangerEmail);
        // A member ELSEWHERE: an ACTIVE membership of a second farm, so the
        // farm filter, not the absence of any membership, is what hides them.
        otherTenantId = (await prisma.tenant.create({
            data: { name: `Other ${strangerEmail}`, slug: `other-${stranger.id}` },
        })).id;
        await prisma.tenantMembership.create({
            data: { tenantId: otherTenantId, userId: stranger.id, role: 'EDITOR', status: 'ACTIVE' },
        });
        const row = { entity: 'TenantMembership', details: `Removed member: user ${stranger.id}` };
        const [out] = await resolveAuditSubjects(prisma, tenantId, [row]);
        expect(out.details).toBe(row.details);
        // Control: the same shape resolves for a member here.
        const member = await prisma.user.findFirstOrThrow({ where: { email: leaverEmail } });
        const [mine] = await resolveAuditSubjects(prisma, tenantId, [
            { entity: 'TenantMembership', details: `Removed member: user ${member.id}` },
        ]);
        expect(mine.details).toBe(`Removed member: ${leaverEmail}`);
    });
});
