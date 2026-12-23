/**
 * Registration opens while somebody is waiting at `/access-key` (#3847).
 *
 * The hold is a claim in the cookie. The server sees that it has ended, and the
 * Edge, which reads the cookie as it was written, does not. So the page must
 * have the browser refresh the session before it goes on. This runs the real
 * page, the real `jwt` callback and the real middleware over a cookie that
 * still carries `accessPending: true`.
 */
import { randomUUID } from 'node:crypto';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';

import type { JWT } from 'next-auth/jwt';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';

jest.mock('@/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: async () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));
jest.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));

const session = jest.fn();
jest.mock('@/auth', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/auth'),
    auth: () => session(),
}));

import { authOptions } from '@/auth';
import AccessKeyPage from '@/app/access-key/page';
import AcceptTermsPage from '@/app/accept-terms/page';
import { AcceptTermsForm } from '@/app/accept-terms/AcceptTermsForm';
import ConfirmAgePage from '@/app/confirm-age/page';
import { ConfirmAgeForm } from '@/app/confirm-age/ConfirmAgeForm';
import { AccessKeyForm } from '@/app/access-key/AccessKeyForm';
import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';
import { OPEN_REGISTRATION_FLAG } from '@/lib/auth/access-pending';
import { invalidateFlagCache } from '@/lib/feature-flags';
import { TERMS_VERSION } from '@/lib/legal/terms';
import { prisma } from '@/lib/prisma';
import middleware from '@/middleware';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const jwt = authOptions.callbacks!.jwt! as unknown as (args: unknown) => Promise<JWT>;
const NO_EVENT = {} as unknown as Parameters<typeof middleware>[1];

async function registration(open: boolean) {
    await prisma.featureFlag.upsert({
        where: { key: OPEN_REGISTRATION_FLAG },
        update: { enabled: open, cohorts: [] },
        create: { key: OPEN_REGISTRATION_FLAG, enabled: open, description: 'test' },
    });
    await invalidateFlagCache();
}

/** Where the Edge sends this request, or `null` when it lets it through. */
async function edge(cookie: JWT, path: string): Promise<string | null> {
    getToken.mockResolvedValue(cookie);
    const res = await middleware(new NextRequest(`http://localhost:3000${path}`), NO_EVENT);
    const to = res.headers.get('location');
    return to ? new URL(to).pathname : null;
}

function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
    if (!isValidElement<{ children?: ReactNode }>(node)) return null;
    if (node.type === type) return node as ReactElement<Record<string, unknown>>;
    for (const child of Children.toArray(node.props.children)) {
        const hit = find(child, type);
        if (hit) return hit;
    }
    return null;
}

describeFn('the hold at /access-key ends', () => {
    let cookie: JWT;

    beforeEach(async () => {
        await registration(false);
        const email = `akh-${randomUUID()}@example.test`;
        const user = await prisma.user.create({
            data: { email, emailVerified: new Date(), acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION, ageConfirmedAt: new Date() },
            select: { id: true },
        });
        cookie = await jwt({
            token: { sub: user.id, email },
            user: { id: user.id, email },
            account: { provider: 'credentials', type: 'credentials', providerAccountId: user.id },
            trigger: 'signIn',
        });
        expect(cookie.accessPending).toBe(true);
        // What `auth()` does: run the callback over the cookie, in memory only.
        session.mockImplementation(async () => {
            const seen = await jwt({ token: { ...cookie } });
            return { user: { id: user.id, accessPending: seen.accessPending } };
        });
    });
    afterAll(() => registration(false));

    const page = (next?: string) => AccessKeyPage({ searchParams: Promise.resolve({ next }) });

    it('asks for the key while registration is closed', async () => {
        const shown = await page('/account/profile');
        expect(find(shown, AccessKeyForm)?.props.next).toBe('/account/profile');
        expect(find(shown, OpenAccepted)).toBeNull();
    });

    it('refreshes the session before going on once registration is open', async () => {
        await registration(true);
        // The loop: the Edge still reads the old claim, so a redirect returns here.
        expect(await edge(cookie, '/account/profile')).toBe('/access-key');

        const shown = await page('/account/profile');
        expect(find(shown, AccessKeyForm)).toBeNull();
        const step = find(shown, OpenAccepted);
        expect(step?.props.destination).toBe('/account/profile');

        // What that step makes the server run, and the cookie it writes.
        const fresh = await jwt({ token: { ...cookie }, trigger: 'update' });
        expect(await edge(fresh, '/account/profile')).toBeNull();
    });

    it('goes to the farm list without a destination, and never to another site', async () => {
        await registration(true);
        for (const next of [undefined, 'https://evil.example/x']) {
            expect(find(await page(next), OpenAccepted)?.props.destination).toBe('/tenants');
        }
    });
});

/**
 * The same for the terms and the 18+ declaration: accepted on the phone, opened
 * in a browser whose cookie was written before.
 */
describeFn.each([
    { at: '/accept-terms', claim: 'termsPending', page: AcceptTermsPage, form: AcceptTermsForm },
    { at: '/confirm-age', claim: 'agePending', page: ConfirmAgePage, form: ConfirmAgeForm },
] as const)('the hold at $at ends', ({ at, claim, page, form }) => {
    const open = (next?: string) => page({ searchParams: Promise.resolve({ next }) });
    let userId: string;
    let settled: boolean;

    beforeEach(async () => {
        const user = await prisma.user.create({
            data: {
                email: `hold-${randomUUID()}@example.test`,
                emailVerified: new Date(),
                accessGrantedAt: new Date(),
            },
            select: { id: true },
        });
        userId = user.id;
        settled = false;
        session.mockImplementation(async () => ({ user: { id: userId, [claim]: !settled } }));
    });

    it('asks while it is owed', async () => {
        expect(find(await open('/account/profile'), form)?.props.next).toBe('/account/profile');
    });

    it('refreshes the session before going on once it has been settled elsewhere', async () => {
        settled = true;
        const cookie = { sub: userId, userId, memberships: [], [claim]: true } as unknown as JWT;
        // The loop: the Edge reads the cookie, so a redirect returns here.
        expect(await edge(cookie, '/account/profile')).toBe(at);

        const shown = await open('/account/profile');
        expect(find(shown, form)).toBeNull();
        expect(find(shown, OpenAccepted)?.props.destination).toBe('/account/profile');
        expect(find(await open('https://evil.example/x'), OpenAccepted)?.props.destination).toBe('/tenants');

        // What that step makes the server run, and the cookie it writes.
        await prisma.user.update({
            where: { id: userId },
            data: { acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION, ageConfirmedAt: new Date() },
        });
        const fresh = await jwt({ token: { ...cookie }, trigger: 'update' });
        expect(await edge(fresh, '/account/profile')).toBeNull();
    });
});
