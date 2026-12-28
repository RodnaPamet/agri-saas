/**
 * `GET /api/social/channels/{id}/mentionable` (#3858): the limit is the route's
 * own, because the wrapper counts mutations only. Whom it names is
 * `tests/integration/channel-mentionable.test.ts`.
 */
import { NextRequest } from 'next/server';

let userId = 'u1';
jest.mock('@/app-layer/context', () => ({
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId, email: 'a@example.test' })),
}));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: jest.fn(async () => undefined),
}));
const find = jest.fn();
jest.mock('@/app-layer/usecases/channel-mentionable', () => ({
    findMentionable: (...a: unknown[]) => find(...a),
}));

import { GET } from '@/app/api/social/channels/[channelId]/mentionable/route';
import { CHANNEL_MENTION_LOOKUP_LIMIT } from '@/lib/security/rate-limit';
import { clearAllRateLimits } from '@/lib/security/rate-limit-middleware';

const before = process.env.RATE_LIMIT_ENABLED;
beforeEach(() => {
    process.env.RATE_LIMIT_ENABLED = '1';
    clearAllRateLimits();
    find.mockReset().mockResolvedValue([{ userId: 'u2', displayName: 'Мария' }]);
});
afterAll(() => {
    if (before === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = before;
});

const ask = () => GET(
    new NextRequest('https://x.test/api/social/channels/c1/mentionable?q=%D0%9C%D0%B0'),
    { params: Promise.resolve({ channelId: 'c1' }) },
);

it('answers with names, and lets nothing keep them', async () => {
    const res = await ask();
    expect(await res.json()).toEqual({ people: [{ userId: 'u2', displayName: 'Мария' }] });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), 'c1', 'Ма');
});

it('stops one person at the limit, and nobody else', async () => {
    for (let i = 0; i < CHANNEL_MENTION_LOOKUP_LIMIT.maxAttempts; i += 1) await ask();
    expect((await ask()).status).toBe(429);
    expect(find).toHaveBeenCalledTimes(CHANNEL_MENTION_LOOKUP_LIMIT.maxAttempts);
    userId = 'u3';
    expect((await ask()).status).toBe(200);
});
