/**
 * `GET /api/social/channels/{channelId}/mentionable?q=` — the «@» picker's
 * lookup (#3858). What it may name, and what it never does, is
 * `findMentionable`.
 *
 * The limit is enforced HERE: `withApiErrorHandling` counts mutations only, so
 * a `config` handed to it on a GET would never run, and `/api/social/**` is not
 * on the Edge read tier. Counted after sign-in, per person.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { findMentionable } from '@/app-layer/usecases/channel-mentionable';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { CHANNEL_MENTION_LOOKUP_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ channelId: string }> }) => {
        const ctx = await getUserCtx(req, { surface: 'social' });
        await assertFeatureEnabled('social.channels', ctx.userId);

        const limited = await enforceRateLimit(req, {
            scope: 'channel-mention-lookup',
            config: CHANNEL_MENTION_LOOKUP_LIMIT,
            userId: ctx.userId,
        });
        if (limited.response) return limited.response;

        const { channelId } = await params;
        const people = await findMentionable(ctx, channelId, req.nextUrl.searchParams.get('q') ?? '');
        // Names of people: never kept by a cache on the way.
        return jsonResponse({ people }, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: false },
);
