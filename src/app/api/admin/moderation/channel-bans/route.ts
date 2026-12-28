/**
 * `POST   /api/admin/moderation/channel-bans`: ban a reported post's author from
 *         its channel, on a notice already acted on.
 * `DELETE /api/admin/moderation/channel-bans`: lift a channel ban (#3785).
 *
 * The platform-key door, beside the console's session one. The rules are in
 * `usecases/channel-bans.ts`; the doors differ only in who is recorded.
 * DELETE takes a BODY because the lift needs its reason.
 */
import { type NextRequest } from 'next/server';

import { banNoticeAuthor, liftChannelBan } from '@/app-layer/usecases/channel-bans';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { BanFromChannelSchema, LiftChannelBanSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const parsed = BanFromChannelSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, { status: 400 });

        return jsonResponse(await banNoticeAuthor({
            ...parsed.data,
            actor: { kind: 'platform-key', generation: gate.actor.generation },
        }));
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-moderation-channel-ban' } },
);

export const DELETE = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const parsed = LiftChannelBanSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, { status: 400 });

        return jsonResponse(await liftChannelBan({
            ...parsed.data,
            actor: { kind: 'platform-key', generation: gate.actor.generation },
        }));
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-moderation-channel-ban-lift' } },
);
