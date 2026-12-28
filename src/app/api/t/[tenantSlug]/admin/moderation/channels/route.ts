import type { NextRequest } from 'next/server';

import { listChannelSettings } from '@/app-layer/usecases/channel-controls';
import { jsonResponse } from '@/lib/api-response';
import { assertModerationConsolePerson } from '@/lib/auth/moderation-console-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * Every channel with its slow mode and whether it is closed, for the platform's
 * moderation console (#3858). Both gates, as on the other console routes:
 * channels belong to no farm, so `admin.manage` alone would let any farm's
 * administrator in.
 */
export const GET = withApiErrorHandling(
    requirePermission<{ tenantSlug: string }>('admin.manage', async (_req: NextRequest, _args, ctx) => {
        assertModerationConsolePerson(ctx);
        return jsonResponse({ channels: await listChannelSettings() });
    }),
);
