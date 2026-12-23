/**
 * Who the registration wizard asks for a farm.
 *
 * Google and Apple bring everybody back to `/start`: a new farmer, a farmer on a
 * new device, and an invited worker whose membership was granted during that
 * same sign-in. Only the first is asked. The real page over the real database.
 */
import { randomUUID } from 'node:crypto';

import type { Role } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';

const jar: Record<string, string> = {};
jest.mock('next/headers', () => ({
    cookies: async () => ({ get: (k: string) => (jar[k] ? { value: jar[k] } : undefined) }),
}));
jest.mock('next/navigation', () => ({
    redirect: (to: string) => {
        throw new Error(`redirect ${to}`);
    },
    notFound: () => {
        throw new Error('notFound');
    },
}));
const session = jest.fn();
jest.mock('@/auth', () => ({ auth: () => session() }));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/feature-flags'),
    isFeatureEnabled: async () => true,
}));
jest.mock('@/app/start/FarmWizard', () => ({ FarmWizard: () => null }));

import StartPage from '@/app/start/page';
import { prisma } from '@/lib/prisma';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { mintInviteToken } from '@/lib/invites/invite-token';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

/** Where the page sends this visit, or `wizard`. */
async function visit(query: Record<string, string>): Promise<string> {
    try {
        await StartPage({ searchParams: Promise.resolve(query) });
        return 'wizard';
    } catch (err) {
        const message = (err as Error).message;
        if (message.startsWith('redirect ')) return message.slice('redirect '.length);
        throw err;
    }
}

async function person(extra: Record<string, unknown> = {}) {
    const email = `sas-${randomUUID()}@example.test`;
    const user = await prisma.user.create({ data: { email }, select: { id: true } });
    session.mockResolvedValue({ user: { id: user.id, email, ...extra } });
    return { id: user.id, email };
}

async function farm() {
    const slug = `sas-${randomUUID().slice(0, 12)}`;
    return createTenantWithDek({ name: slug, slug });
}

describeFn('the registration wizard after signing in', () => {
    beforeEach(() => {
        for (const k of Object.keys(jar)) delete jar[k];
    });

    it('asks a new farmer for a farm', async () => {
        await person();
        expect(await visit({ signin: '1' })).toBe('wizard');
        expect(await visit({ signin: '1', next: '/share' })).toBe('wizard');
    });

    it.each(['OWNER', 'MECHANISATOR'] as Role[])('sends an existing %s to their farm', async (role) => {
        const { id } = await person();
        const tenant = await farm();
        await prisma.tenantMembership.create({ data: { tenantId: tenant.id, userId: id, role, status: 'ACTIVE' } });
        expect(await visit({ signin: '1' })).toBe('/tenants');
        expect(await visit({ signin: '1', next: '/share' })).toBe('/share');
        expect(await visit({ signin: '1', next: 'https://evil.example/x' })).toBe('/tenants');
        // Opening the wizard on purpose still adds another farm.
        expect(await visit({})).toBe('wizard');
    });

    it('settles what is owed first, and comes back as the same visit', async () => {
        await person({ termsPending: true });
        expect(await visit({ signin: '1' })).toBe('/accept-terms?next=%2Fstart%3Fsignin%3D1');
    });

    it('sends an organisation member to the organisation', async () => {
        await person({ orgMemberships: [{ slug: 'coop' }] });
        expect(await visit({ signin: '1' })).toBe('/org/coop');
    });

    it('goes on to an invitation they were accepting', async () => {
        await person();
        const next = '/api/invites/tok/accept-redirect';
        expect(await visit({ signin: '1', next })).toBe(next);
    });

    it('shows an open invitation to somebody who signed in with another address', async () => {
        const inviter = await person();
        const tenant = await farm();
        const { token, stored } = mintInviteToken();
        await prisma.tenantInvite.create({
            data: {
                tenantId: tenant.id,
                email: 'worker@example.test',
                role: 'MECHANISATOR',
                token: stored,
                invitedById: inviter.id,
                expiresAt: new Date(Date.now() + 60_000),
            },
        });
        await person();
        jar.inflect_invite_token = token;
        expect(await visit({ signin: '1' })).toBe(`/invite/${token}`);
        // An invitation that is no longer open does not stand in the way.
        jar.inflect_invite_token = randomUUID();
        expect(await visit({ signin: '1' })).toBe('wizard');

        // The invitation comes before the access key, which an invited person
        // was never given; without an open one the key is still asked for.
        await person({ accessPending: true });
        jar.inflect_invite_token = token;
        expect(await visit({ signin: '1' })).toBe(`/invite/${token}`);
        jar.inflect_invite_token = randomUUID();
        expect(await visit({ signin: '1' })).toBe('/access-key?next=%2Fstart%3Fsignin%3D1');
    });

    it('tells a suspended account so', async () => {
        const { id } = await person();
        await prisma.user.update({ where: { id }, data: { suspendedAt: new Date() } });
        expect(await visit({ signin: '1' })).toBe('/suspended');
        expect(await visit({})).toBe('/suspended');
    });
});
