/**
 * A farm's Entra group gate, through the real sign-in callback and the resolver
 * every farm request goes through.
 *
 * One person, three farms. The oldest has no Entra; the second gates and does
 * not match; the third gates and does. So "refused" and "let in" are both
 * observed from one sign-in, for farms that are not the oldest.
 */
import { randomUUID } from 'node:crypto';

import type { JWT } from 'next-auth/jwt';

import { DB_AVAILABLE } from './db-helper';
import { authOptions, buildSessionClaims } from '@/auth';
import { resolveTenantContext } from '@/lib/tenant-context';
import { prisma } from '@/lib/prisma';
import { getPermissionsForRole } from '@/lib/permissions';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const email = `entra-gate-${run}@example.test`;
const [IN_GROUP, OTHER_GROUP] = [randomUUID(), randomUUID()];
const farm = { plain: '', refusing: '', admitting: '' };
let userId = '';

const gateConfig = (enforceGroupGate: boolean) => ({
    aadTenantId: randomUUID(),
    clientId: randomUUID(),
    groupClaimMode: 'securityGroup',
    enforceGroupGate,
    allowedDomains: [],
});

async function makeFarm(key: keyof typeof farm, aadGroupId?: string) {
    const { id } = await prisma.tenant.create({
        data: { name: `Synthetic ${key}`, slug: `eg-${key}-${run}` },
        select: { id: true },
    });
    farm[key] = id;
    await prisma.tenantMembership.create({ data: { tenantId: id, userId, role: 'EDITOR' } });
    if (!aadGroupId) return;
    await prisma.tenantIdentityProvider.create({
        data: { tenantId: id, type: 'ENTRA_ID', name: 'Entra', isEnabled: true, configJson: gateConfig(true) },
    });
    await prisma.tenantEntraGroupMapping.create({
        data: { tenantId: id, aadGroupId, role: 'READER' },
    });
}

async function signIn(provider: string, groups: string[] = [], profile: object = { groups }): Promise<JWT> {
    const jwt = authOptions.callbacks!.jwt! as unknown as (args: unknown) => Promise<JWT>;
    return jwt({
        token: { email },
        user: { id: userId, email },
        account: { provider, type: 'oauth', providerAccountId: 'x' },
        profile,
        trigger: 'signIn',
    });
}

const slugs = (token: { memberships?: Array<{ slug: string }> }) =>
    (token.memberships ?? []).map((m) => m.slug.split('-')[1]);
const open = (key: keyof typeof farm) => resolveTenantContext({ tenantId: farm[key] }, userId);

describeFn('the Entra group gate, per farm', () => {
    beforeAll(async () => {
        const user = await prisma.user.create({
            data: { email, emailVerified: new Date() },
            select: { id: true },
        });
        userId = user.id;
        await makeFarm('plain');
        await makeFarm('refusing', OTHER_GROUP);
        await makeFarm('admitting', IN_GROUP);
    });

    it('refuses the gated farm alone, and leaves the session usable', async () => {
        const token = await signIn('microsoft-entra-id', [IN_GROUP]);
        expect(token.error).toBeUndefined();
        expect(slugs(token)).toEqual(['plain', 'admitting']);

        await expect(open('refusing')).rejects.toMatchObject({ code: 'ENTRA_GROUP_REQUIRED', status: 403 });
        await expect(open('plain')).resolves.toMatchObject({ role: 'EDITOR' });
        // Synced although it is not the oldest farm.
        await expect(open('admitting')).resolves.toMatchObject({ role: 'READER' });
    });

    it('holds for every other way in, the phone included', async () => {
        expect(slugs(await signIn('google'))).toEqual(['plain', 'admitting']);
        const claims = await buildSessionClaims({
            userId,
            email,
            userSessionId: `s-${run}`,
            mfaPendingTenantIds: [],
        } as unknown as Parameters<typeof buildSessionClaims>[0]);
        expect(slugs(claims as JWT)).toEqual(['plain', 'admitting']);
        await expect(open('refusing')).rejects.toMatchObject({ code: 'ENTRA_GROUP_REQUIRED' });
    });

    it('ends when the farm switches the gate off, and when the person is in a group', async () => {
        const setGate = (on: boolean) =>
            prisma.tenantIdentityProvider.updateMany({
                where: { tenantId: farm.refusing },
                data: { configJson: gateConfig(on) },
            });
        await setGate(false);
        await expect(open('refusing')).resolves.toBeTruthy();
        await setGate(true);
        await expect(open('refusing')).rejects.toMatchObject({ code: 'ENTRA_GROUP_REQUIRED' });

        await signIn('microsoft-entra-id', [IN_GROUP, OTHER_GROUP]);
        await expect(open('refusing')).resolves.toBeTruthy();
    });

    it('a lowered role ends with that role’s permissions, custom role or not', async () => {
        const editorish = await prisma.tenantCustomRole.create({
            data: {
                tenantId: farm.admitting,
                name: `Synthetic ${run}`,
                baseRole: 'EDITOR',
                permissionsJson: JSON.parse(JSON.stringify(getPermissionsForRole('EDITOR'))),
            },
        });
        await prisma.tenantMembership.updateMany({
            where: { tenantId: farm.admitting, userId },
            data: { role: 'EDITOR', customRoleId: editorish.id },
        });
        expect((await open('admitting')).permissions.canWrite).toBe(true);

        await signIn('microsoft-entra-id', [IN_GROUP, OTHER_GROUP]);
        const after = await open('admitting');
        expect(after.role).toBe('READER');
        expect(after.appPermissions).toEqual(getPermissionsForRole('READER'));
    });

    it('a group list that could not be read changes nothing, and does not stop the sign-in', async () => {
        const verdicts = () =>
            prisma.tenantMembership.findMany({
                where: { userId },
                select: { tenantId: true, role: true, entraGateDeniedAt: true },
                orderBy: { tenantId: 'asc' },
            });
        const before = await verdicts();
        // Overage with no access token: the groups exist and were not seen.
        const unread = await signIn('microsoft-entra-id', [], { _claim_names: { groups: 'src1' } });
        expect(unread.error).toBeUndefined();
        expect(slugs(unread)).toEqual(['plain', 'refusing', 'admitting']);
        expect(await verdicts()).toEqual(before);

        // The control: the same empty list, READ, does close both gated farms.
        expect(slugs(await signIn('microsoft-entra-id', []))).toEqual(['plain']);

        // And an unread list does not reopen them either.
        expect(slugs(await signIn('microsoft-entra-id', [], { _claim_names: { groups: 'src1' } }))).toEqual(['plain']);
    });
});
