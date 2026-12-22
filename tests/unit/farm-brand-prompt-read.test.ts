/**
 * GET /api/t/{slug}/farm-brand/prompt — the native client's read of the
 * publish prompt (P6.9, #2774).
 *
 * The property is that it answers with the SAME rule the web dashboard uses,
 * not a second spelling of it. So the route is driven with the real
 * `shouldPromptPublicProfile` and only its inputs are stubbed: the role, the
 * flag, the decline column and the brand row. Each `false` is a 200, never a
 * refusal — "do not ask" is the true answer to a member, to a farm that
 * declined, and while the flag is off.
 */
const getTenantCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a),
}));

const flagMock = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (...a: unknown[]) => flagMock(...a),
}));

const onboarding = jest.fn();
const brand = jest.fn();
jest.mock('@/lib/db-context', () => ({
    __esModule: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) =>
        fn({
            tenantOnboarding: { findUnique: onboarding },
            farmBrand: { findFirst: brand },
        }),
    ),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/t/[tenantSlug]/farm-brand/prompt/route';
import { makeRequestContext } from '../helpers/make-context';

async function call() {
    const res = await GET(
        new NextRequest('http://localhost:3000/api/t/green-acres/farm-brand/prompt', {
            headers: { authorization: 'Bearer fake.jwe.value' },
        }),
        { params: Promise.resolve({ tenantSlug: 'green-acres' }) },
    );
    return { status: res.status, body: await res.json() };
}

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockReset().mockResolvedValue(makeRequestContext('ADMIN'));
    flagMock.mockReset().mockResolvedValue(true);
    onboarding.mockReset().mockResolvedValue(null);
    brand.mockReset().mockResolvedValue(null);
});

describe('GET farm-brand/prompt', () => {
    it('an admin of an unpublished farm that never declined is asked', async () => {
        expect(await call()).toEqual({ status: 200, body: { prompt: true } });
        expect(flagMock).toHaveBeenCalledWith('social.public-profile', expect.any(String));
    });

    it('a member who cannot publish is not asked — and it is not a refusal', async () => {
        getTenantCtxMock.mockResolvedValue(makeRequestContext('READER'));
        expect(await call()).toEqual({ status: 200, body: { prompt: false } });
    });

    it('while the flag is off the answer is false, not a 404', async () => {
        flagMock.mockResolvedValue(false);
        expect(await call()).toEqual({ status: 200, body: { prompt: false } });
    });

    it('a farm that declined is not asked again', async () => {
        onboarding.mockResolvedValue({ publicProfilePromptDismissedAt: new Date() });
        expect(await call()).toEqual({ status: 200, body: { prompt: false } });
    });

    it('a farm whose page is already published is not asked', async () => {
        brand.mockResolvedValue({ published: true });
        expect(await call()).toEqual({ status: 200, body: { prompt: false } });
    });
});
