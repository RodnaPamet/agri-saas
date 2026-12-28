/**
 * `POST /api/social/channels/{id}/media` reads `kind` and `tenantSlug` from the
 * form (#3857): what it passes on, and what it refuses. That the post is then
 * stored so is `tests/integration/p9-6-channel-media.test.ts`.
 */
import { NextRequest } from 'next/server';

jest.mock('@/app-layer/context', () => ({
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId: 'u1', email: 'u1@example.test' })),
}));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: jest.fn(async () => undefined),
}));
const postPhoto = jest.fn();
const postVoice = jest.fn();
jest.mock('@/app-layer/usecases/channel-media', () => ({
    ...jest.requireActual('@/app-layer/usecases/channel-media'),
    postChannelPhoto: (...a: unknown[]) => postPhoto(...a),
    postChannelVoiceNote: (...a: unknown[]) => postVoice(...a),
}));

import { POST } from '@/app/api/social/channels/[channelId]/media/route';

const post = (fields: Record<string, string>, file: 'photo' | 'voice' = 'photo') => {
    const form = new FormData();
    form.set(file, new File([new Uint8Array([1])], 'f', { type: 'image/jpeg' }));
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    return POST(
        new NextRequest('https://x.test/api/social/channels/c1/media', {
            method: 'POST', body: form, headers: { 'content-length': '500' },
        }),
        { params: Promise.resolve({ channelId: 'c1' }) },
    );
};

beforeEach(() => {
    postPhoto.mockReset().mockResolvedValue({ postId: 'p1', createdAt: new Date() });
    postVoice.mockReset().mockResolvedValue({ postId: 'p1', createdAt: new Date() });
});

it.each(['photo', 'voice'] as const)('passes the question and the farm on for a %s', async (file) => {
    const res = await post({ kind: 'QUESTION', tenantSlug: 'acme', durationMs: '1000' }, file);
    expect(res.status).toBe(201);
    expect((file === 'photo' ? postPhoto : postVoice).mock.calls[0][2]).toMatchObject({
        kind: 'QUESTION', tenantSlug: 'acme',
    });
});

it('sends neither for a client that sends neither', async () => {
    expect((await post({})).status).toBe(201);
    const input = postPhoto.mock.calls[0][2];
    expect(input).not.toHaveProperty('kind');
    expect(input).not.toHaveProperty('tenantSlug');
});

it.each(['CARD', 'question', ''])('refuses kind «%s», so nobody can forge a card', async (kind) => {
    const res = await post({ kind });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_BODY');
    expect(postPhoto).not.toHaveBeenCalled();
});

it('passes on everybody the caption names, one field each', async () => {
    const form = new FormData();
    form.set('photo', new File([new Uint8Array([1])], 'f', { type: 'image/jpeg' }));
    form.append('mentionUserIds', 'u2');
    form.append('mentionUserIds', 'u3');
    form.append('mentionUserIds', '');
    await POST(
        new NextRequest('https://x.test/api/social/channels/c1/media', {
            method: 'POST', body: form, headers: { 'content-length': '500' },
        }),
        { params: Promise.resolve({ channelId: 'c1' }) },
    );
    expect(postPhoto.mock.calls[0][2]).toMatchObject({ mentionUserIds: ['u2', 'u3'] });
});
