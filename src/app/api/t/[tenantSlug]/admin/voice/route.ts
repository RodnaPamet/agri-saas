import { NextRequest } from 'next/server';

import { UpdateVoiceSettingsSchema } from '@/app-layer/schemas/tenant-config.schemas';
import { isVoiceEnabled, setVoiceEnabled } from '@/app-layer/usecases/voice-settings';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * The farm's switch for dictation (#3902). Not behind `assistant.voice`: a farm
 * can always see that it is off, and turn it off.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) =>
        jsonResponse({ enabled: await isVoiceEnabled(ctx) }),
    ),
);

export const PUT = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const { enabled } = UpdateVoiceSettingsSchema.parse(await req.json());
        return jsonResponse(await setVoiceEnabled(ctx, enabled));
    }),
);
