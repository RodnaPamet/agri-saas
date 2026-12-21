/**
 * P11.9 — two small closures (owner ruling 2026-12-21).
 *
 *   1. The channel-search needle has a MAXIMUM. It had only a minimum, so an
 *      arbitrarily long `q` reached an `ILIKE '%…%'` over every post.
 *   2. `PUT /api/account/channel-digest` is gated on `social.channels`, as the
 *      card that offers it is. It was not: with the flag off the card was
 *      hidden and the route still wrote the column.
 */
import { NextRequest } from 'next/server';

jest.mock('@/app-layer/context', () => ({
    getUserCtx: jest.fn(async () => ({ requestId: 'req', userId: 'u-p119', email: 'u@example.test' })),
}));

const mockAssertFeatureEnabled = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: (...a: unknown[]) => mockAssertFeatureEnabled(...a),
}));

const mockUpdate = jest.fn();
jest.mock('@/lib/account/channel-digest', () => ({
    ...jest.requireActual('@/lib/account/channel-digest'),
    updateOwnChannelDigestOptIn: (...a: unknown[]) => mockUpdate(...a),
}));

import {
    searchChannelPosts, CHANNEL_SEARCH_MAX_LENGTH,
} from '@/app-layer/usecases/channels';
import { PUT as putDigest } from '@/app/api/account/channel-digest/route';
import { notFound } from '@/lib/errors/types';

const ctx = { requestId: 'req', userId: 'u-p119', email: 'u@example.test' };

describe('channel search needle maximum', () => {
    it('is 100 characters', () => {
        expect(CHANNEL_SEARCH_MAX_LENGTH).toBe(100);
    });

    it('refuses a needle over the maximum with SEARCH_TOO_LONG, before any query', async () => {
        await expect(searchChannelPosts(ctx, { q: 'п'.repeat(101) }))
            .rejects.toMatchObject({ code: 'SEARCH_TOO_LONG' });
    });

    it('measures AFTER trimming, so padding does not count against the caller', async () => {
        // 100 real characters padded with spaces must NOT be refused as too
        // long; it then fails later only because no database is wired here.
        const err = await searchChannelPosts(ctx, { q: `  ${'п'.repeat(100)}  ` })
            .catch((e: { code?: string }) => e);
        expect((err as { code?: string }).code).not.toBe('SEARCH_TOO_LONG');
    });
});

describe('PUT /api/account/channel-digest is gated on social.channels', () => {
    function put(body: unknown): NextRequest {
        return new NextRequest('https://app.agrent.bg/api/account/channel-digest', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    beforeEach(() => {
        mockAssertFeatureEnabled.mockReset();
        mockUpdate.mockReset();
        mockUpdate.mockResolvedValue({ optIn: true });
    });

    it('with the flag OFF: 404, and nothing is written', async () => {
        mockAssertFeatureEnabled.mockRejectedValue(notFound('Not found'));
        const res = await putDigest(put({ optIn: true }), { params: Promise.resolve({}) });
        expect(res.status).toBe(404);
        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockAssertFeatureEnabled).toHaveBeenCalledWith('social.channels', 'u-p119');
    });

    it('control: with the flag ON the opt-in is written', async () => {
        mockAssertFeatureEnabled.mockResolvedValue(undefined);
        const res = await putDigest(put({ optIn: true }), { params: Promise.resolve({}) });
        expect(res.status).toBe(200);
        expect(mockUpdate).toHaveBeenCalledWith('u-p119', true);
    });
});
