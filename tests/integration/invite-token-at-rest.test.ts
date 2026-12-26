/**
 * Invite tokens are stored as a digest, for both invite kinds.
 *
 * Three directions, each needed for the others to mean anything: the stored
 * value is not the emailed one, the emailed one still works, and the stored
 * one does not. The fourth is compatibility — a link mailed before this
 * shipped is stored in the clear and keeps working until it expires.
 */
import { randomBytes } from 'crypto';
import { prisma } from '@/lib/prisma';
import { createInviteToken, previewInviteByToken, redeemInvite } from '@/app-layer/usecases/tenant-invites';
import { createOrgInviteToken, previewOrgInviteByToken } from '@/app-layer/usecases/org-invites';
import { makeRequestContext } from '../helpers/make-context';
import { tokenOf } from '../helpers/invite-token';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `iat-${Date.now()}`;

describeFn('invite tokens at rest', () => {
    let tenantId: string;
    let organizationId: string;
    let ownerId: string;

    beforeAll(async () => {
        const tenant = await prisma.tenant.create({ data: { name: TAG, slug: TAG } });
        const org = await prisma.organization.create({ data: { name: TAG, slug: TAG } });
        const owner = await prisma.user.create({ data: { email: `${TAG}-owner@example.test` } });
        [tenantId, organizationId, ownerId] = [tenant.id, org.id, owner.id];
        await prisma.tenantMembership.create({
            data: { tenantId, userId: ownerId, role: 'OWNER', status: 'ACTIVE' },
        });
    });
    afterAll(() => prisma.$disconnect());

    const ctx = () => makeRequestContext('OWNER', { tenantId, userId: ownerId });

    it('stores a digest, honours the link, and refuses the digest as a link', async () => {
        const email = `${TAG}-a@example.test`;
        const { invite, url } = await createInviteToken(ctx(), { email, role: 'READER' });
        const token = tokenOf(url);
        const row = await prisma.tenantInvite.findUniqueOrThrow({ where: { id: invite.id } });

        expect(row.token).not.toContain(token);
        expect(await previewInviteByToken(row.token, email)).toBeNull();
        expect(await previewInviteByToken(token, email)).toMatchObject({ tenantSlug: TAG });
    });

    it('honours a link that was stored in the clear before digests', async () => {
        const email = `${TAG}-old@example.test`;
        const token = randomBytes(32).toString('base64url');
        await prisma.tenantInvite.create({
            data: {
                tenantId, email, role: 'READER', token, invitedById: ownerId,
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        const user = await prisma.user.create({ data: { email } });

        expect(await previewInviteByToken(token, email)).toMatchObject({ matchesSession: true });
        await expect(redeemInvite({ token, userId: user.id, userEmail: email }))
            .resolves.toMatchObject({ tenantId, role: 'READER' });
        // Single-use still holds on the compatibility path.
        await expect(redeemInvite({ token, userId: user.id, userEmail: email })).rejects.toThrow();
    });

    it('holds for an organisation invite', async () => {
        const email = `${TAG}-org@example.test`;
        const { invite, url } = await createOrgInviteToken(
            { organizationId, orgSlug: TAG, userId: ownerId } as Parameters<typeof createOrgInviteToken>[0],
            { email, role: 'ORG_READER' },
        );
        const row = await prisma.orgInvite.findUniqueOrThrow({ where: { id: invite.id } });

        expect(row.token).not.toContain(tokenOf(url));
        expect(await previewOrgInviteByToken(row.token, email)).toBeNull();
        expect(await previewOrgInviteByToken(tokenOf(url), email)).not.toBeNull();
    });
});
