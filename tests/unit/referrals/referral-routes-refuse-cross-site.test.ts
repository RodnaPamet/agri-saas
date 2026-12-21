/**
 * P11.9 — the two anonymous referral routes only act on a same-site JSON POST.
 *
 * Both parsed `req.json()` whatever the `Content-Type`, so a `text/plain`
 * form on any other site (a "simple" request — no preflight) could bump the
 * open counter, plant the attribution cookie, or file staff a lead. The real
 * clients (`ReferralOpenBeacon`, `ReferralLeadForm`) send `application/json`
 * from our own page, which is the CONTROL in every case below.
 *
 * The answers stay UNIFORM: a refused beacon is the same bare 204 as an
 * unknown code, and a refused lead is the same `REFERRAL_LEAD_INVALID` 400 as
 * a malformed one.
 */
import { NextRequest, type NextResponse } from 'next/server';
import { readFileSync } from 'fs';
import path from 'path';

const recordReferralOpen = jest.fn(async (_code: unknown) => undefined);
jest.mock('@/app-layer/usecases/referrals', () => ({
    recordReferralOpen: (code: unknown) => recordReferralOpen(code),
}));
const submitReferralLead = jest.fn(async (_input: unknown) => ({ id: 'lead-1' }));
jest.mock('@/app-layer/usecases/referral-leads', () => ({
    submitReferralLead: (input: unknown) => submitReferralLead(input),
}));

import { POST as openBeacon } from '@/app/api/public/referrals/open/route';
import { POST as leadRoute } from '@/app/api/public/referrals/lead/route';
import { REFERRAL_COOKIE } from '@/lib/referrals/code';
import { blankNonCode } from '../../helpers/blank-non-code';

const params = { params: Promise.resolve({}) };
let ip = 0;

function request(url: string, body: unknown, headers: Record<string, string>): NextRequest {
    ip += 1;
    return new NextRequest(`http://localhost${url}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'x-forwarded-for': `10.9.${Math.floor(ip / 250)}.${ip % 250}`, ...headers },
    });
}

const LEAD = { code: 'k7q2m9xdh4', contactName: 'Иван', contactPhone: '+359888123456', consent: true };

beforeEach(() => {
    recordReferralOpen.mockClear();
    submitReferralLead.mockClear();
});

const REFUSED: Array<[string, Record<string, string>]> = [
    ['text/plain (a cross-site form)', { 'content-type': 'text/plain' }],
    ['no content-type', {}],
    ['form-urlencoded', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['JSON, but Sec-Fetch-Site: cross-site', { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }],
];

describe('POST /api/public/referrals/open', () => {
    it('CONTROL — the page’s own beacon (same-origin JSON) counts and sets the cookie', async () => {
        const res = (await openBeacon(
            request('/api/public/referrals/open', { code: 'k7q2m9xdh4' }, {
                'content-type': 'application/json',
                'sec-fetch-site': 'same-origin',
            }),
            params,
        )) as NextResponse;
        expect(res.status).toBe(204);
        expect(recordReferralOpen).toHaveBeenCalledTimes(1);
        expect(res.cookies.get(REFERRAL_COOKIE)?.value).toBe('k7q2m9xdh4');
    });

    it.each(REFUSED)('%s → the uniform 204, nothing counted, no cookie', async (_label, headers) => {
        const res = (await openBeacon(
            request('/api/public/referrals/open', { code: 'k7q2m9xdh4' }, headers),
            params,
        )) as NextResponse;
        expect(res.status).toBe(204);
        expect(recordReferralOpen).not.toHaveBeenCalled();
        expect(res.cookies.get(REFERRAL_COOKIE)).toBeUndefined();
    });
});

describe('POST /api/public/referrals/lead', () => {
    it('CONTROL — the page’s own form (same-origin JSON, charset) is accepted', async () => {
        const res = await leadRoute(
            request('/api/public/referrals/lead', LEAD, {
                'content-type': 'application/json; charset=utf-8',
                'sec-fetch-site': 'same-origin',
            }),
            params,
        );
        expect(res.status).toBe(201);
        expect(submitReferralLead).toHaveBeenCalledTimes(1);
    });

    it.each(REFUSED)('%s → the uniform REFERRAL_LEAD_INVALID 400, nothing filed', async (_label, headers) => {
        const res = await leadRoute(request('/api/public/referrals/lead', LEAD, headers), params);
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: { code?: string } };
        expect(body.error?.code).toBe('REFERRAL_LEAD_INVALID');
        expect(submitReferralLead).not.toHaveBeenCalled();
    });
});

describe('the real clients send what the routes require', () => {
    it.each(['ReferralOpenBeacon.tsx', 'ReferralLeadForm.tsx'])('%s posts application/json via fetch', (file) => {
        const src = blankNonCode(readFileSync(path.join(process.cwd(), 'src/app/r/[code]', file), 'utf8'));
        expect(src).toMatch(/'Content-Type': 'application\/json'/);
        expect(src).not.toMatch(/sendBeacon/);
    });
});
