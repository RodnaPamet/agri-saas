/**
 * The HTTP seam of adding a provider (#3741): the callback address is shared
 * with NextAuth, so each must take its own answers and never the other's; the
 * browser's secret travels in a cookie and nowhere else.
 */
const nextAuth = jest.fn(async (..._a: unknown[]) => new Response('nextauth'));
jest.mock('next-auth', () => ({ __esModule: true, default: () => nextAuth }));
jest.mock('@/auth', () => ({ authOptions: {} }));

const answerConnectCallback = jest.fn();
const launchConnect = jest.fn();
const startConnect = jest.fn();
jest.mock('@/app-layer/usecases/sign-in-methods', () => ({
    answerConnectCallback: (...a: unknown[]) => answerConnectCallback(...a),
    launchConnect: (...a: unknown[]) => launchConnect(...a),
    startConnect: (...a: unknown[]) => startConnect(...a),
}));
jest.mock('@/lib/auth/app-base-url', () => ({ getAppBaseUrl: () => 'https://app.agrent.test' }));
jest.mock('@/lib/auth/secure-cookies', () => ({ secureCookiesEnabled: () => true }));
const getUserCtx = jest.fn();
const assertNoSecondFactorOwed = jest.fn();
jest.mock('@/app-layer/context', () => ({
    getUserCtx: (...a: unknown[]) => getUserCtx(...a),
    assertNoSecondFactorOwed: (...a: unknown[]) => assertNoSecondFactorOwed(...a),
}));
const assertNotSsoSession = jest.fn();
jest.mock('@/lib/auth/sso-session-origin', () => ({
    assertNotSsoSession: (...a: unknown[]) => assertNotSsoSession(...a),
}));
jest.mock('@/lib/auth/deletion-pending', () => ({ isDeletionPending: async () => false }));

import { NextRequest } from 'next/server';

import { GET as nextAuthGet } from '@/app/api/auth/[...nextauth]/route';
import { GET as launch } from '@/app/api/auth/connect/launch/route';
import { POST as start } from '@/app/api/account/sign-in-methods/connect/route';
import { stateForTicket } from '@/lib/auth/connect/provider-answer';
import { codedForbidden } from '@/lib/errors/types';
import { isPublicPath } from '@/lib/auth/guard';

const ORIGIN = 'https://app.agrent.test';
const state = stateForTicket('ticket');

function callback(provider: string, query: Record<string, string>, cookie?: string) {
    const url = `${ORIGIN}/api/auth/callback/${provider}?${new URLSearchParams(query)}`;
    const req = new NextRequest(url, cookie ? { headers: { cookie } } : {});
    return nextAuthGet(req, { params: Promise.resolve({ nextauth: ['callback', provider] }) });
}

beforeEach(() => {
    jest.clearAllMocks();
    getUserCtx.mockResolvedValue({ userId: 'u1', userSessionId: 's1' });
    assertNoSecondFactorOwed.mockResolvedValue(undefined);
    assertNotSsoSession.mockResolvedValue(undefined);
});

describe('the shared callback address', () => {
    it("sends NextAuth's own answers to NextAuth", async () => {
        await callback('google', { state: 'eyJhbGciOiJkaXIi', code: 'c' });
        await callback('google', { code: 'c' });
        expect(nextAuth).toHaveBeenCalledTimes(2);
        expect(answerConnectCallback).not.toHaveBeenCalled();
    });

    it('takes ours, hands over the cookie, and returns to the security page without a session', async () => {
        answerConnectCallback.mockResolvedValue({ redirectUri: null, result: { code: 'one-time' } });
        const res = await callback('apple', { state, code: 'c' }, '__Host-agrent-connect=secret');
        expect(nextAuth).not.toHaveBeenCalled();
        expect(answerConnectCallback).toHaveBeenCalledWith({
            provider: 'apple', state, code: 'c', providerError: null, browserSecret: 'secret',
        });
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe(
            `${ORIGIN}/account/security?connect_code=one-time&connect_provider=apple`,
        );
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    });

    it('returns a person who deleted their account to the sign-in page, with how the link ended (#3881)', async () => {
        answerConnectCallback.mockResolvedValue({
            redirectUri: null, result: { appleLink: 'ended', erasesAt: '2027-01-27T10:00:00.000Z' },
        });
        const res = await callback('apple', { state, code: 'c' }, '__Host-agrent-connect=secret');
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe(
            `${ORIGIN}/login?deletion=requested&erasesAt=2027-01-27T10%3A00%3A00.000Z&apple=ended`,
        );
    });

    it('returns to the app, and turns a crash into a readable page', async () => {
        answerConnectCallback.mockResolvedValue({ redirectUri: 'bg.agrent:/oauth', result: { error: 'cancelled' } });
        const app = await callback('google', { state, error: 'access_denied' });
        expect(app.headers.get('location')).toBe('bg.agrent:/oauth?connect_error=cancelled&connect_provider=google');

        answerConnectCallback.mockRejectedValue(new Error('database said something private'));
        const broken = await callback('google', { state, code: 'c' });
        expect(broken.headers.get('location')).toBe(
            `${ORIGIN}/account/security?connect_error=failed&connect_provider=google`,
        );
    });
});

describe('opening the link on the phone', () => {
    const open = () => launch(new NextRequest(`${ORIGIN}/api/auth/connect/launch?ticket=t`), { params: Promise.resolve({}) } as never);

    it('is reachable without a session, and ties the attempt to this browser', async () => {
        expect(isPublicPath('/api/auth/connect/launch')).toBe(true);
        launchConnect.mockResolvedValue({ authorizeUrl: 'https://accounts.google.com/x', browserSecret: 'secret' });
        const res = await open();
        expect(res.headers.get('location')).toBe('https://accounts.google.com/x');
        const cookie = res.headers.get('set-cookie')!;
        expect(cookie).toMatch(/^__Host-agrent-connect=secret;/);
        for (const attribute of [/HttpOnly/i, /Secure/i, /SameSite=lax/i, /Path=\//]) expect(cookie).toMatch(attribute);
    });

    it('a spent ticket goes nowhere and sets nothing', async () => {
        launchConnect.mockResolvedValue(null);
        const res = await open();
        expect(res.headers.get('location')).toBe(`${ORIGIN}/account/security?connect_error=expired`);
        expect(res.headers.get('set-cookie')).toBeNull();
    });
});

describe('starting', () => {
    const post = (body: unknown) =>
        start(
            new NextRequest(`${ORIGIN}/api/account/sign-in-methods/connect`, { method: 'POST', body: JSON.stringify(body) }),
            { params: Promise.resolve({}) } as never,
        );

    it('gives the browser secret to the cookie, never to the page', async () => {
        startConnect.mockResolvedValue({ kind: 'web', authorizeUrl: 'https://x', browserSecret: 'secret', expiresAt: new Date(0) });
        const res = await post({ provider: 'apple', client: 'web' });
        expect(res.headers.get('set-cookie')).toContain('__Host-agrent-connect=secret');
        expect(await res.text()).not.toContain('secret');
    });

    it('asks for the second factor and refuses a farm single sign-on session, before starting', async () => {
        assertNoSecondFactorOwed.mockRejectedValueOnce(codedForbidden('MFA_REQUIRED', 'x'));
        expect((await post({ provider: 'apple', client: 'web' })).status).toBe(403);
        assertNotSsoSession.mockRejectedValueOnce(codedForbidden('SSO_SESSION_NOT_ALLOWED', 'x'));
        expect((await post({ provider: 'apple', client: 'web' })).status).toBe(403);
        expect((await post({ provider: 'microsoft-entra-id', client: 'web' })).status).toBe(400);
        expect(startConnect).not.toHaveBeenCalled();
    });
});
