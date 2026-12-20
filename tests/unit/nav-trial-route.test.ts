/**
 * ADR 0003 — `PUT /api/account/nav-trial`.
 *
 * Three properties: it refuses outside the cohort (so nobody records a choice
 * they will never see), it refuses a body that is not one of the two layouts
 * (a misspelled key must never be a 200 that writes nothing), and it writes
 * ONE column — `navTrialLayout` — never `bottomTabOrder`, which is the
 * property that lets the flag flip without stranding a saved arrangement.
 */
import { NextRequest } from 'next/server';
import { notFound } from '@/lib/errors/types';

const update = jest.fn(async (_args: unknown) => ({ navTrialLayout: 'HUBS' }));
jest.mock('@/lib/prisma', () => {
    const client = { user: { update: (args: unknown) => update(args) } };
    return { __esModule: true, prisma: client, default: client };
});
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId: 'u1' })),
}));
const assertFeatureEnabled = jest.fn(async (_key: string, _userId: string | null) => undefined);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: (key: string, userId: string | null) => assertFeatureEnabled(key, userId),
}));

import { PUT } from '@/app/api/account/nav-trial/route';

const put = (body: unknown) =>
    PUT(
        new NextRequest('http://localhost/api/account/nav-trial', {
            method: 'PUT',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
        }),
        { params: Promise.resolve({}) },
    );

beforeEach(() => {
    update.mockClear();
    assertFeatureEnabled.mockReset();
    assertFeatureEnabled.mockImplementation(async () => undefined);
});

it('writes the chosen layout, and nothing but that column', async () => {
    const res = await put({ layout: 'HUBS' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ layout: 'HUBS' });
    expect(assertFeatureEnabled).toHaveBeenCalledWith('nav.hub-trial', 'u1');
    expect(update).toHaveBeenCalledTimes(1);
    const args = update.mock.calls[0]![0] as { where: unknown; data: Record<string, unknown> };
    expect(args.where).toEqual({ id: 'u1' });
    expect(Object.keys(args.data)).toEqual(['navTrialLayout']);
});

it('404s outside the cohort and writes nothing', async () => {
    assertFeatureEnabled.mockImplementation(async () => {
        throw notFound('Not found');
    });
    const res = await put({ layout: 'USAGE' });
    expect(res.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
});

it.each([[{ Layout: 'HUBS' }], [{ layout: 'hubs' }], [{ layout: 'C' }], [{}], [null]])(
    'refuses %j with INVALID_NAV_TRIAL_LAYOUT and writes nothing',
    async (body) => {
        const res = await put(body);
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error?: { code?: string } };
        expect(json.error?.code).toBe('INVALID_NAV_TRIAL_LAYOUT');
        expect(update).not.toHaveBeenCalled();
    },
);
