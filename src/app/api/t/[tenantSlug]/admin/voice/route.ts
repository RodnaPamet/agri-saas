import { NextRequest } from 'next/server';

import { UpdateVoiceSettingsSchema } from '@/app-layer/schemas/tenant-config.schemas';
import { setVoiceSettings, voiceSettings } from '@/app-layer/usecases/voice-settings';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/**
 * The farm's switches for dictation and for the AI voice (#3902). Not behind
 * `assistant.voice`: a farm can always see them, and turn them off.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) =>
        jsonResponse(await voiceSettings(ctx)),
    ),
);

export const PUT = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        return jsonResponse(await setVoiceSettings(ctx, UpdateVoiceSettingsSchema.parse(await req.json())));
    }),
);
