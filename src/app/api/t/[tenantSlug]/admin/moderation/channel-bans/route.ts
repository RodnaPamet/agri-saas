import { NextRequest } from 'next/server';
import type { z } from 'zod';

import { banNoticeAuthor, liftChannelBan } from '@/app-layer/usecases/channel-bans';
import { jsonResponse } from '@/lib/api-response';
import { assertModerationConsolePerson } from '@/lib/auth/moderation-console-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { BanFromChannelSchema, LiftChannelBanSchema } from '@/lib/schemas';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * Ban a reported post's author from its channel, and lift the ban, for a PERSON
 * (#3785).
 *
 * Both gates, for the reason every route in this directory gives: the models
 * are tenantless, so `admin.manage` alone would let an ADMIN of any one farm
 * ban anybody from a channel all farms share.
 *
 * Neither body carries a user id. The channel and the author are read off the
 * post, and the moderator comes from the session.
 */
async function body<T>(req: NextRequest, schema: z.ZodType<T>): Promise<T> {
    let raw: unknown;
    try {
        raw = await req.json();
    } catch {
        throw codedBadRequest('INVALID_JSON', 'The request body is not valid JSON.');
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
        throw codedBadRequest('INVALID_BODY', 'The request is missing a required field.');
    }
    return parsed.data;
}

export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>(
        'admin.manage',
        async (req: NextRequest, _routeArgs, ctx) => {
            assertModerationConsolePerson(ctx);
            return jsonResponse(await banNoticeAuthor({
                ...(await body(req, BanFromChannelSchema)),
                actor: { kind: 'user', userId: ctx.userId },
            }));
        },
    ),
);

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>(
        'admin.manage',
        async (req: NextRequest, _routeArgs, ctx) => {
            assertModerationConsolePerson(ctx);
            return jsonResponse(await liftChannelBan({
                ...(await body(req, LiftChannelBanSchema)),
                actor: { kind: 'user', userId: ctx.userId },
            }));
        },
    ),
);
