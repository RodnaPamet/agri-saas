/**
 * P10.5 — the three referral routes.
 *
 * The beacon is anonymous and must not be a validity oracle: a live, unknown,
 * malformed and empty code all answer 204, and the cookie is set for any
 * well-formed code whether or not it exists. The person routes are gated on
 * `social.referrals` and say nothing but counts.
 */
import { NextRequest, type NextResponse } from 'next/server';
import { notFound } from '@/lib/errors/types';

const recordReferralOpen = jest.fn(async (_code: unknown) => undefined);
const readOwnReferral = jest.fn(async (_ctx: unknown) => ({ code: null, url: null, opened: 0, registered: 0 }));
const ensureOwnReferral = jest.fn(async (_ctx: unknown) => ({
    code: 'k7q2m9xdh4',
    url: 'https://app.agrent.bg/r/k7q2m9xdh4',
    opened: 3,
    registered: 1,
}));
jest.mock('@/app-layer/usecases/referrals', () => ({
    recordReferralOpen: (code: unknown) => recordReferralOpen(code),
    readOwnReferral: (ctx: unknown) => readOwnReferral(ctx),
    ensureOwnReferral: (ctx: unknown) => ensureOwnReferral(ctx),
}));
const submitReferralLead = jest.fn(async (_input: unknown) => ({ id: 'lead-1' }));
jest.mock('@/app-layer/usecases/referral-leads', () => ({
    submitReferralLead: (input: unknown) => submitReferralLead(input),
}));
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId: 'u1', email: 'a@b.c' })),
}));
const assertFeatureEnabled = jest.fn(async (_key: string, _userId: string | null) => undefined);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: (key: string, userId: string | null) => assertFeatureEnabled(key, userId),
}));

import { POST as openBeacon } from '@/app/api/public/referrals/open/route';
import { POST as leadRoute } from '@/app/api/public/referrals/lead/route';
import { GET, POST } from '@/app/api/social/referrals/route';
import { REFERRAL_COOKIE } from '@/lib/referrals/code';

const params = { params: Promise.resolve({}) };

async function beacon(body: unknown, ip: string): Promise<NextResponse> {
    return (await openBeacon(
        new NextRequest('http://localhost/api/public/referrals/open', {
            method: 'POST',
            body: typeof body === 'string' ? body : JSON.stringify(body),
            headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        }),
        params,
    )) as NextResponse;
}

beforeEach(() => {
    recordReferralOpen.mockClear();
    readOwnReferral.mockClear();
    ensureOwnReferral.mockClear();
    submitReferralLead.mockClear();
    assertFeatureEnabled.mockReset();
    assertFeatureEnabled.mockImplementation(async () => undefined);
});

describe('POST /api/public/referrals/open', () => {
    it('counts a well-formed code and sets the HttpOnly attribution cookie', async () => {
        const res = await beacon({ code: 'K7Q2M9XDH4' }, '10.0.0.1');
        expect(res.status).toBe(204);
        expect(recordReferralOpen).toHaveBeenCalledWith('k7q2m9xdh4');
        const cookie = res.cookies.get(REFERRAL_COOKIE);
        expect(cookie?.value).toBe('k7q2m9xdh4');
        expect(cookie?.httpOnly).toBe(true);
        expect(cookie?.sameSite).toBe('lax');
        expect(cookie?.path).toBe('/');
    });

    it.each([
        ['a malformed code', { code: '../../etc' }],
        ['no code', {}],
        ['not JSON', 'nope'],
    ])('answers %s with the same bare 204, no cookie and no lookup', async (_label, body) => {
        const res = await beacon(body, '10.0.0.2');
        expect(res.status).toBe(204);
        expect(res.cookies.get(REFERRAL_COOKIE)).toBeUndefined();
        expect(recordReferralOpen).not.toHaveBeenCalled();
        expect(await res.text()).toBe('');
    });

    it('is not a validity oracle: an unknown code answers exactly like a live one', async () => {
        // The usecase decides validity and returns nothing either way; the
        // route sets the cookie for any well-formed code.
        const a = await beacon({ code: 'k7q2m9xdh4' }, '10.0.0.3');
        const b = await beacon({ code: 'zzzzzzzzzz' }, '10.0.0.3');
        expect(a.status).toBe(b.status);
        expect(Boolean(a.cookies.get(REFERRAL_COOKIE))).toBe(Boolean(b.cookies.get(REFERRAL_COOKIE)));
    });
});

describe('/api/social/referrals', () => {
    const req = (method: string) =>
        new NextRequest('http://localhost/api/social/referrals', { method });

    it('GET reads without minting, behind social.referrals', async () => {
        const res = await GET(req('GET'), params);
        expect(res.status).toBe(200);
        expect(assertFeatureEnabled).toHaveBeenCalledWith('social.referrals', 'u1');
        expect(readOwnReferral).toHaveBeenCalledTimes(1);
        expect(ensureOwnReferral).not.toHaveBeenCalled();
    });

    it('POST mints and returns counts only — no names, no ids of anybody else', async () => {
        const res = await POST(req('POST'), params);
        expect(res.status).toBe(200);
        expect(Object.keys(await res.json()).sort()).toEqual(['code', 'opened', 'registered', 'url']);
    });

    it('404s while the flag is off, and touches nothing', async () => {
        assertFeatureEnabled.mockImplementation(async () => {
            throw notFound('Not found');
        });
        expect((await GET(req('GET'), params)).status).toBe(404);
        expect((await POST(req('POST'), params)).status).toBe(404);
        expect(readOwnReferral).not.toHaveBeenCalled();
        expect(ensureOwnReferral).not.toHaveBeenCalled();
    });
});

describe('POST /api/public/referrals/lead (§1b)', () => {
    async function lead(body: unknown, ip: string): Promise<Response> {
        return leadRoute(
            new NextRequest('http://localhost/api/public/referrals/lead', {
                method: 'POST',
                body: JSON.stringify(body),
                headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
            }),
            params,
        );
    }
    const ok = { code: 'k7q2m9xdh4', contactName: 'Петър', contactPhone: '+359 888 000 111', consent: true };

    it('records a lead with consent and answers only { ok: true }', async () => {
        const res = await lead(ok, '10.0.1.1');
        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ ok: true });
        expect(submitReferralLead).toHaveBeenCalledWith(
            expect.objectContaining({ contactName: 'Петър', contactPhone: '+359 888 000 111', consent: true }),
        );
    });

    it.each([
        ['no consent', { ...ok, consent: false }],
        ['consent missing', { ...ok, consent: undefined }],
        ['consent as a string', { ...ok, consent: 'true' }],
        ['no name', { ...ok, contactName: ' ' }],
        ['a phone with letters', { ...ok, contactPhone: 'call me maybe' }],
    ])('refuses %s, and stores nothing', async (_label, body) => {
        const res = await lead(body, `10.0.2.${Math.floor(Math.random() * 200)}`);
        expect(res.status).toBe(400);
        expect(submitReferralLead).not.toHaveBeenCalled();
    });
});

