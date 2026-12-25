/**
 * /api/account/notification-preferences — how the caller is told about each of
 * their OWN farms (#3860): immediately, once a day, or not at all.
 *
 * It acts only on the session user, and only for a farm they are an active
 * member of, so nobody can read or change another person's choice. A farm
 * with no stored choice answers `IMMEDIATE`, and reading it stores nothing.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import {
    SetNotificationPreferenceSchema,
    listOwnNotificationPreferences,
    setOwnNotificationPreference,
} from '@/app-layer/usecases/notification-preference';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    return jsonResponse({ farms: await listOwnNotificationPreferences(ctx.userId) }, { headers: NO_STORE });
});

export const PUT = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const parsed = SetNotificationPreferenceSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest(
            'INVALID_NOTIFICATION_PREFERENCE',
            'Send farmId and delivery: IMMEDIATE, DAILY_DIGEST or DISABLED.',
        );
    }
    return jsonResponse(await setOwnNotificationPreference(ctx, parsed.data), { headers: NO_STORE });
});
