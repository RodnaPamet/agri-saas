import type { NextRequest } from 'next/server';

import { setChannelSettings } from '@/app-layer/usecases/channel-controls';
import { jsonResponse } from '@/lib/api-response';
import { assertModerationConsolePerson } from '@/lib/auth/moderation-console-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { ChannelSettingsSchema } from '@/lib/schemas';
import { requirePermission } from '@/lib/security/permission-middleware';

/** Slow a channel down, close it, or open it again (#3858). */
export const PATCH = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; channelId: string }>(
        'admin.manage',
        async (req: NextRequest, { params }, ctx) => {
            assertModerationConsolePerson(ctx);
            const parsed = ChannelSettingsSchema.safeParse(await req.json().catch(() => null));
            if (!parsed.success) {
                throw codedBadRequest(
                    'INVALID_BODY',
                    'Send slowModeSeconds (0, 30, 60 or 300), archived, or both.',
                );
            }
            return jsonResponse(
                await setChannelSettings({
                    channelId: params.channelId,
                    ...parsed.data,
                    // From the session, never from the body.
                    actor: { kind: 'user', userId: ctx.userId },
                }),
            );
        },
    ),
);
