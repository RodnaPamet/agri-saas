/**
 * P11.9 — channel and upload rate presets, driven through the REAL routes
 * and the REAL limiter (owner ruling 2026-12-21).
 *
 *   - a channel post or reply: 20 per minute per person, ONE shared budget;
 *   - a photo / voice upload into a channel, and a DM photo: 30 per hour per
 *     person, each route its own budget.
 *
 * Before P11.9 all four routes sat on the default `API_MUTATION_LIMIT`
 * (60/min), so the 21st post and the 31st upload were accepted.
 *
 * Only the usecases, the session resolver and the flag check are stubbed —
 * `withApiErrorHandling`, `resolveRateLimitScope` and the in-process limiter
 * all run, so a 429 here is the real wrapper refusing the real key.
 */
import { NextRequest } from 'next/server';

beforeAll(() => {
    // `isRateLimitBypassed` keeps the limiter OFF under NODE_ENV=test unless
    // this is explicitly '1' — without it every request is allowed and the
    // 429 assertions below could never fail for the right reason.
    process.env.RATE_LIMIT_MODE = 'memory';
    delete process.env.AUTH_TEST_MODE;
    delete process.env.NEXT_TEST_MODE;
    process.env.RATE_LIMIT_ENABLED = '1';
});

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

jest.mock('@/app-layer/context', () => ({
    getUserCtx: jest.fn(async () => ({
        requestId: 'req', userId: currentUser, email: `${currentUser}@example.test`,
    })),
}));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: jest.fn(async () => undefined),
}));
jest.mock('@/app-layer/usecases/channels', () => ({
    ...jest.requireActual('@/app-layer/usecases/channels'),
    postToChannel: jest.fn(async () => ({ postId: 'p', createdAt: new Date(), mentionsRecorded: 0 })),
    replyToPost: jest.fn(async () => ({
        postId: 'r', channelCopyPostId: null, createdAt: new Date(), mentionsRecorded: 0,
    })),
}));

let currentUser = 'u-p119-a';

import { POST as postToChannelRoute } from '@/app/api/social/channels/[channelId]/posts/route';
import { POST as replyRoute } from '@/app/api/social/channel-posts/[postId]/replies/route';
import { POST as channelMediaRoute } from '@/app/api/social/channels/[channelId]/media/route';
import { POST as dmPhotoRoute } from '@/app/api/social/conversations/[conversationId]/photos/route';
import { clearAllRateLimits } from '@/lib/security/rate-limit';
import { __resetMutationLimitersForTests } from '@/lib/rate-limit/mutationRateLimit';

function json(url: string, body: unknown): NextRequest {
    return new NextRequest(url, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

/** An EMPTY multipart-less POST: the handler refuses it with a 400, which is
 *  fine — the limiter runs first and counts the attempt either way. */
function bare(url: string): NextRequest {
    return new NextRequest(url, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.9' },
    });
}

const P = (id: string) => ({ params: Promise.resolve({ channelId: id, postId: id, conversationId: id }) });

beforeEach(() => {
    clearAllRateLimits();
    __resetMutationLimitersForTests();
    currentUser = `u-p119-${Math.random().toString(36).slice(2)}`;
    getToken.mockResolvedValue({ sub: currentUser });
});

describe('channel posts and replies: 20 per minute per person', () => {
    it('the 21st post in a minute is a 429', async () => {
        for (let i = 0; i < 20; i++) {
            const res = await postToChannelRoute(
                json('https://app.agrent.bg/api/social/channels/c1/posts', { body: `пост ${i}` }), P('c1'),
            );
            expect(res.status).toBe(201);
        }
        const over = await postToChannelRoute(
            json('https://app.agrent.bg/api/social/channels/c1/posts', { body: 'още' }), P('c1'),
        );
        expect(over.status).toBe(429);
        expect(over.headers.get('Retry-After')).not.toBeNull();
    });

    it('a reply draws on the SAME budget — replying is not the way round the cap', async () => {
        for (let i = 0; i < 20; i++) {
            await postToChannelRoute(
                json('https://app.agrent.bg/api/social/channels/c1/posts', { body: `пост ${i}` }), P('c1'),
            );
        }
        const reply = await replyRoute(
            json('https://app.agrent.bg/api/social/channel-posts/p1/replies', { body: 'отговор' }), P('p1'),
        );
        expect(reply.status).toBe(429);
    });

    it('control: the budget is per PERSON — somebody else behind the same IP still posts', async () => {
        for (let i = 0; i < 21; i++) {
            await postToChannelRoute(
                json('https://app.agrent.bg/api/social/channels/c1/posts', { body: `пост ${i}` }), P('c1'),
            );
        }
        currentUser = 'u-p119-other';
        getToken.mockResolvedValue({ sub: currentUser });
        const res = await postToChannelRoute(
            json('https://app.agrent.bg/api/social/channels/c1/posts', { body: 'моят' }), P('c1'),
        );
        expect(res.status).toBe(201);
    });
});

describe('uploads: 30 per hour per person, per route', () => {
    it.each([
        ['channel media', channelMediaRoute, 'https://app.agrent.bg/api/social/channels/c1/media'],
        ['DM photo', dmPhotoRoute, 'https://app.agrent.bg/api/social/conversations/v1/photos'],
    ] as const)('the 31st %s upload in an hour is a 429', async (_name, route, url) => {
        for (let i = 0; i < 30; i++) {
            const res = await route(bare(url), P('x'));
            expect(res.status).not.toBe(429);
        }
        expect((await route(bare(url), P('x'))).status).toBe(429);
    });

    it('the two upload routes do not share a budget', async () => {
        for (let i = 0; i < 30; i++) {
            await channelMediaRoute(bare('https://app.agrent.bg/api/social/channels/c1/media'), P('c1'));
        }
        const dm = await dmPhotoRoute(bare('https://app.agrent.bg/api/social/conversations/v1/photos'), P('v1'));
        expect(dm.status).not.toBe(429);
    });
});
