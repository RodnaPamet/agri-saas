/**
 * One mobile operator's address, in the busiest quarter of an hour (#3869).
 *
 * Sends the traffic `SIGN_IN_ADDRESS_LIMIT` is sized for — 2,000 phones in use
 * and 300 people signing in or registering, the busiest minute at five times
 * the average — from ONE address, with ONE User-Agent per platform, through
 * the real middleware and then the real route's own limit. Nothing may be
 * refused. The second half is the other direction: a password guesser on that
 * same address is still stopped, and so is a flood.
 *
 * The limiters are real and in memory. What a route does AFTER its limit is
 * stubbed, so a refusal here can only be a 429.
 */
const ENV_KEYS = ['RATE_LIMIT_MODE', 'RATE_LIMIT_ENABLED', 'AUTH_TEST_MODE', 'NEXT_TEST_MODE', 'LOG_LEVEL'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.RATE_LIMIT_MODE = 'memory';
process.env.RATE_LIMIT_ENABLED = '1';
process.env.AUTH_TEST_MODE = '0';
process.env.NEXT_TEST_MODE = '0';
process.env.LOG_LEVEL = 'silent';

jest.mock('next-auth/jwt', () => ({
    ...jest.requireActual('next-auth/jwt'),
    getToken: jest.fn(async () => null),
}));
jest.mock('next-auth', () => ({
    __esModule: true,
    default: () => async () => new Response('{}', { status: 200 }),
}));
jest.mock('@/auth', () => ({ authOptions: {}, auth: jest.fn(async () => null) }));
jest.mock('@/lib/auth/native/refresh-tokens', () => ({
    ACCESS_TOKEN_TTL_SECONDS: 900,
    rotateRefreshToken: jest.fn(async () => ({ ok: false, reason: 'unknown' })),
}));
jest.mock('@/app-layer/usecases/passkeys', () => ({
    startPasskeySignIn: jest.fn(async () => ({ challengeId: 'c', options: {} })),
}));
jest.mock('@/app-layer/usecases/tenant-invites', () => ({
    previewInviteByToken: jest.fn(async () => null),
    redeemInvite: jest.fn(),
}));
jest.mock('@/app-layer/usecases/org-invites', () => ({
    previewOrgInviteByToken: jest.fn(async () => null),
    redeemOrgInvite: jest.fn(),
}));
jest.mock('@/lib/auth/session-gate', () => ({
    authWithSuspension: jest.fn(async () => ({ session: null, suspended: false })),
}));
jest.mock('@/app-layer/usecases/referrals', () => ({
    recordReferralOpen: jest.fn(async () => undefined),
}));

import { NextRequest } from 'next/server';
import middleware from '@/middleware';
import { POST as nextAuthPost } from '@/app/api/auth/[...nextauth]/route';
import { POST as refreshPost } from '@/app/api/auth/token/refresh/route';
import { POST as passkeyOptionsPost } from '@/app/api/auth/passkey/options/route';
import { POST as exchangePost } from '@/app/api/auth/native/exchange/route';
import { POST as referralOpenPost } from '@/app/api/public/referrals/open/route';
import { POST as inviteAcceptPost } from '@/app/api/invites/[token]/accept-redirect/route';
import { POST as orgInviteAcceptPost } from '@/app/api/org/invite/[token]/accept-redirect/route';
import {
    clearAllRateLimits,
    JOIN_STEP_ADDRESS_LIMIT,
    TOKEN_REFRESH_ADDRESS_LIMIT,
} from '@/lib/security/rate-limit';

const IPHONE = 'Agrent/412 CFNetwork/3860.100.1 Darwin/25.0.0';
const BROWSER =
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';

const PHONES = 2_000;
const ARRIVALS = 300;
const MINUTES = 15;
const BUSIEST = 7;

const REAL_NOW = Date.now;
/** Each test starts far past every window the previous one opened. */
let clock = 1_800_000_000_000;

interface Step {
    path: string;
    method?: 'GET' | 'POST';
    ua?: string;
    body?: unknown;
    headers?: Record<string, string>;
    /** The route's own POST, for the ones that carry a limit. */
    route?: (req: NextRequest) => Promise<Response>;
}

function request(ip: string, step: Step): NextRequest {
    return new NextRequest(`https://app.agrent.bg${step.path}`, {
        method: step.method ?? 'GET',
        headers: {
            'x-forwarded-for': ip,
            'user-agent': step.ua ?? BROWSER,
            'content-type': 'application/json',
            origin: 'https://app.agrent.bg',
            host: 'app.agrent.bg',
            ...step.headers,
        },
        ...(step.method === 'POST' ? { body: JSON.stringify(step.body ?? {}) } : {}),
    });
}

/** The status the caller gets: the Edge's refusal, else the route's answer. */
async function send(ip: string, step: Step): Promise<number> {
    const edge = await middleware(request(ip, step));
    if (edge.status === 429) return 429;
    return step.route ? (await step.route(request(ip, step))).status : 200;
}

const nextAuth = (...segments: string[]): Step['route'] => (req) =>
    nextAuthPost(req, { params: Promise.resolve({ nextauth: segments }) }) as Promise<Response>;
const plain = (handler: unknown, params: Record<string, string> = {}): Step['route'] => (req) =>
    (handler as (r: NextRequest, c: unknown) => Promise<Response>)(req, {
        params: Promise.resolve(params),
    });

const renewal = (token: string): Step => ({
    path: '/api/auth/token/refresh',
    method: 'POST',
    ua: IPHONE,
    body: { refreshToken: token },
    route: plain(refreshPost),
});
const authPost = (...segments: string[]): Step => ({
    path: `/api/auth/${segments.join('/')}`,
    method: 'POST',
    route: nextAuth(...segments),
});

/** Every anonymous request one arriving person makes, web and iPhone together. */
function arrival(i: number): Step[] {
    const invite = `invitation-${i}`;
    return [
        // The referral link, and the visit that credits the inviter.
        { path: '/r/k7q2m9xdh4' },
        {
            path: '/api/public/referrals/open',
            method: 'POST',
            body: { code: 'k7q2m9xdh4' },
            route: plain(referralOpenPost),
        },
        // An invitation, accepted.
        {
            path: `/api/invites/${invite}/accept-redirect`,
            method: 'POST',
            route: plain(inviteAcceptPost, { token: invite }),
        },
        { path: `/api/invites/${invite}/start-signin` },
        // The sign-in page, and Google from a browser.
        ...['providers', 'ui-config', 'providers', 'csrf', 'terms', 'ui-config', 'csrf', 'csrf'].map(
            (p) => ({ path: `/api/auth/${p}` }),
        ),
        // Google from the phone: its sheet, NextAuth's round trip, the exchange.
        { path: '/api/auth/native/start' },
        authPost('signin', 'google'),
        { path: '/api/auth/callback/google' },
        { path: '/api/auth/native/complete' },
        {
            path: '/api/auth/native/exchange',
            method: 'POST',
            ua: IPHONE,
            route: plain(exchangePost),
        },
        { path: '/api/auth/passkey/options', method: 'POST', route: plain(passkeyOptionsPost) },
        // The cookie read twice, and written again once the farm exists.
        { path: '/api/auth/session' },
        { path: '/api/auth/session' },
        authPost('session'),
        // A new person's phone renews three times on the way to a farm.
        ...[1, 2, 3].map((n) => renewal(`arrival-${i}-${n}`)),
    ];
}

/** Which minute the n-th of `total` falls in: a third of them in the busiest one. */
function minuteOf(n: number, total: number): number {
    const busiest = Math.floor((total * 5) / MINUTES);
    if (n < busiest) return BUSIEST;
    const other = (n - busiest) % (MINUTES - 1);
    return other < BUSIEST ? other : other + 1;
}

beforeEach(() => {
    clock += 24 * 60 * 60 * 1000;
    Date.now = () => clock;
    clearAllRateLimits();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    Date.now = REAL_NOW;
    jest.restoreAllMocks();
});
afterAll(() => {
    clearAllRateLimits();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

describe('an operator’s shared address, used honestly', () => {
    it('refuses nobody', async () => {
        const minutes: Step[][] = Array.from({ length: MINUTES }, () => []);
        for (let i = 0; i < ARRIVALS; i++) minutes[minuteOf(i, ARRIVALS)]!.push(...arrival(i));
        for (let i = 0; i < PHONES; i++) {
            const phone = { ua: IPHONE, headers: { authorization: `Bearer phone-${i}` } };
            minutes[minuteOf(i, PHONES)]!.push(
                renewal(`phone-${i}`),
                { path: '/api/auth/me', ...phone },
                { path: '/api/auth/me', ...phone },
            );
        }

        const start = clock;
        const refused: Record<string, number> = {};
        let sent = 0;
        for (const [m, steps] of minutes.entries()) {
            clock = start + m * 60_000;
            for (const step of steps) {
                sent++;
                if ((await send('203.0.113.7', step)) === 429) {
                    refused[step.path] = (refused[step.path] ?? 0) + 1;
                }
            }
        }

        console.log(
            `[shared-address] sent=${sent} busiest-minute=${minutes[BUSIEST]!.length} `
                + `refused=${Object.values(refused).reduce((a, b) => a + b, 0)}`,
        );
        // The floor: a list that lost its phones or its arrivals would refuse
        // nobody as well.
        expect(sent).toBeGreaterThan(12_000);
        expect(refused).toEqual({});
    }, 60_000);
});

describe('guessing a password from one address', () => {
    const guess: Step = authPost('callback', 'credentials');

    it('is stopped after ten tries whatever browser it claims, and stays stopped', async () => {
        const ip = '203.0.113.20';
        const statuses: number[] = [];
        for (let i = 0; i < 40; i++) {
            statuses.push(await send(ip, { ...guess, ua: `browser-${i}` }));
        }
        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses.slice(10)).toEqual(Array(30).fill(429));

        clock += 14 * 60_000;
        expect(await send(ip, guess)).toBe(429);
    });

    it('does not lock the neighbours out of signing in without one', async () => {
        const ip = '203.0.113.21';
        for (let i = 0; i < 40; i++) await send(ip, guess);
        expect(await send(ip, authPost('signin', 'google'))).toBe(200);
        expect(await send(ip, authPost('callback', 'passkey'))).toBe(200);
        // Apple answers with a form POST, so its callback is one too.
        expect(await send(ip, authPost('callback', 'apple'))).toBe(200);
        expect(await send(ip, authPost('signout'))).toBe(200);
        expect(await send(ip, authPost('session'))).toBe(200);
        expect(await send(ip, renewal('a-neighbour'))).toBe(401);
    });

    it('spends its own budget only: a hundred provider sign-ins leave all ten tries', async () => {
        const ip = '203.0.113.22';
        for (let i = 0; i < 100; i++) await send(ip, authPost('signin', 'google'));
        for (let i = 0; i < 10; i++) expect(await send(ip, guess)).toBe(200);
        expect(await send(ip, guess)).toBe(429);
    });

    it('covers a callback for a provider nobody named', async () => {
        const ip = '203.0.113.23';
        const unknown = authPost('callback', 'a-new-provider');
        for (let i = 0; i < 10; i++) await send(ip, unknown);
        expect(await send(ip, unknown)).toBe(429);
    });
});

describe('renewing a session', () => {
    it('counts one token against itself, not against its neighbours', async () => {
        const ip = '203.0.113.30';
        for (let i = 0; i < 10; i++) expect(await send(ip, renewal('stuck'))).toBe(401);
        // More than the address may send in a minute, from one phone in a loop.
        for (let i = 0; i < 1_500; i++) {
            expect(await send(ip, renewal('stuck'))).toBe(429);
        }
        expect(await send(ip, renewal('neighbour'))).toBe(401);
    });

    it('stops a flood of made-up tokens, for a minute and not a quarter of an hour', async () => {
        const ip = '203.0.113.31';
        const limit = TOKEN_REFRESH_ADDRESS_LIMIT.maxAttempts;
        let through = 0;
        for (let i = 0; i < limit + 300; i++) {
            if ((await send(ip, renewal(`made-up-${i}`))) !== 429) through++;
        }
        expect(through).toBe(limit);
        clock += 60_001;
        expect(await send(ip, renewal('honest'))).toBe(401);
    });
});

describe('accepting an invitation', () => {
    it.each([
        ['/api/invites', inviteAcceptPost, '203.0.113.40'],
        ['/api/org/invite', orgInviteAcceptPost, '203.0.113.41'],
    ])('%s: made-up invitations stop at the address ceiling', async (base, handler, ip) => {
        const accept = (token: string): Step => ({
            path: `${base}/${token}/accept-redirect`,
            method: 'POST',
            route: plain(handler, { token }),
        });
        const limit = JOIN_STEP_ADDRESS_LIMIT.maxAttempts;
        let through = 0;
        for (let i = 0; i < limit + 50; i++) {
            if ((await send(ip, accept(`made-up-${i}`))) !== 429) through++;
        }
        expect(through).toBe(limit);
    });
});
