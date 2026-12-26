/**
 * Accepting an invitation while signed in, end to end: the real accept route,
 * the page it hands over to, the real `jwt` callback and the real middleware.
 *
 * The cookie the person arrives with was written before the membership existed.
 * The route sends them to `/invite/accepted`, whose refresh is what makes the
 * new farm or organization open.
 */
import { randomUUID } from 'node:crypto';

import type { JWT } from 'next-auth/jwt';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';

jest.mock('@/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/authRateLimit'),
    authRateLimit: () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));
jest.mock('@/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: async () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));
jest.mock('@/lib/security/rate-limit-middleware', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/security/rate-limit-middleware'),
    isRateLimitBypassed: () => true,
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

const session = jest.fn();
jest.mock('@/lib/auth/session-gate', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/auth/session-gate'),
    authWithSuspension: () => session(),
}));

import { authOptions } from '@/auth';
import middleware from '@/middleware';
import { POST as acceptFarm } from '@/app/api/invites/[token]/accept-redirect/route';
import { POST as acceptOrg } from '@/app/api/org/invite/[token]/accept-redirect/route';
import { acceptedInviteDestination } from '@/lib/invites/accepted';
import { storedInviteToken } from '@/lib/invites/invite-token';
import { TERMS_VERSION } from '@/lib/legal/terms';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const jwt = authOptions.callbacks!.jwt! as unknown as (args: unknown) => Promise<JWT>;
const NO_EVENT = {} as unknown as Parameters<typeof middleware>[1];
const TAG = `iars-${randomUUID().slice(0, 8)}`;
const slug = (n: string) => `${TAG}-${n}`;

let inviter = '';
let person = { id: '', email: '' };

const signedIn = () =>
    jwt({
        token: { sub: person.id, email: person.email },
        user: person,
        account: { provider: 'credentials', type: 'credentials', providerAccountId: person.id },
        trigger: 'signIn',
    });

/** What the browser's refresh on `/invite/accepted` makes the server run. */
const refreshed = (token: JWT) => jwt({ token: { ...token }, trigger: 'update' });

/** Where the Edge sends this page, or `null` when it lets it through. */
async function edge(token: JWT, path: string): Promise<string | null> {
    getToken.mockResolvedValue(token);
    const res = await middleware(new NextRequest(`http://localhost:3000${path}`), NO_EVENT);
    const to = res.headers.get('location');
    return to ? new URL(to).pathname : null;
}

async function farm(name: string, extra: object = {}): Promise<string> {
    return (
        await prisma.tenant.create({ data: { name: slug(name), slug: slug(name), ...extra }, select: { id: true } })
    ).id;
}

const inviteRow = (token: string) => ({
    email: person.email,
    token: storedInviteToken(token),
    invitedById: inviter,
    expiresAt: new Date(Date.now() + 86_400_000),
});

/** Accept, and return the interstitial and the path it will open. */
async function accept(handler: typeof acceptFarm, base: string, token: string) {
    const res = await handler(
        new NextRequest(`http://localhost:3000${base}/${token}/accept-redirect`, { method: 'POST' }),
        { params: Promise.resolve({ token }) },
    );
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get('location')!);
    return { page: to.pathname, destination: acceptedInviteDestination(Object.fromEntries(to.searchParams)) };
}

describeFn('accepting an invitation while signed in', () => {
    beforeAll(async () => {
        inviter = (await prisma.user.create({ data: { email: `${TAG}-inviter@example.test` } })).id;
    });

    beforeEach(async () => {
        const email = `${TAG}-${randomUUID().slice(0, 8)}@example.test`;
        const user = await prisma.user.create({
            data: {
                email,
                emailVerified: new Date(),
                acceptedTermsAt: new Date(),
                acceptedTermsVersion: TERMS_VERSION,
                ageConfirmedAt: new Date(),
                accessGrantedAt: new Date(),
            },
            select: { id: true },
        });
        person = { id: user.id, email };
        session.mockResolvedValue({ session: { user: person }, suspended: false });
    });

    it('a farm opens after the refresh, and not before it', async () => {
        const tenantId = await farm(`a-${person.id}`);
        const token = randomUUID();
        await prisma.tenantInvite.create({ data: { ...inviteRow(token), tenantId, role: 'EDITOR' } });
        const old = await signedIn();

        const { page, destination } = await accept(acceptFarm, '/api/invites', token);
        expect(page).toBe('/invite/accepted');
        expect(destination).toBe(`/t/${slug(`a-${person.id}`)}/dashboard`);

        // The step itself is reachable with the old cookie; the farm is not.
        expect(await edge(old, page)).toBeNull();
        expect(await edge(old, destination!)).toBe('/no-tenant');
        expect(await edge(await refreshed(old), destination!)).toBeNull();
    });

    it('a farm that requires a second factor asks for its code after the refresh', async () => {
        const tenantId = await farm(`b-${person.id}`);
        await prisma.tenantSecuritySettings.create({ data: { tenantId, mfaPolicy: 'REQUIRED' } });
        const token = randomUUID();
        await prisma.tenantInvite.create({ data: { ...inviteRow(token), tenantId, role: 'EDITOR' } });
        const old = await signedIn();

        const { destination } = await accept(acceptFarm, '/api/invites', token);
        const fresh = await refreshed(old);
        const codePage = `/t/${slug(`b-${person.id}`)}/auth/mfa`;
        expect(await edge(fresh, destination!)).toBe(codePage);
        // And a person page is sent to the same farm's code page.
        expect(await edge(fresh, '/account/security')).toBe(codePage);
    });

    it('an organization opens after the refresh, with the farms an admin gains', async () => {
        const org = await prisma.organization.create({ data: { name: TAG, slug: slug(`org-${person.id}`) } });
        await farm(`c-${person.id}`, { organizationId: org.id });
        const token = randomUUID();
        await prisma.orgInvite.create({ data: { ...inviteRow(token), organizationId: org.id, role: 'ORG_ADMIN' } });
        const old = await signedIn();

        const { page, destination } = await accept(acceptOrg, '/api/org/invite', token);
        expect(page).toBe('/invite/accepted');
        expect(destination).toBe(`/org/${org.slug}`);

        const farmPage = `/t/${slug(`c-${person.id}`)}/dashboard`;
        expect(await edge(old, destination!)).not.toBeNull();
        expect(await edge(old, farmPage)).toBe('/no-tenant');
        const fresh = await refreshed(old);
        expect(await edge(fresh, destination!)).toBeNull();
        expect(await edge(fresh, farmPage)).toBeNull();
    });
});
