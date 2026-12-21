/**
 * PUT /api/account/epord-reminder — the caller's own «Напомняне за ЕПОРД» (#3654).
 *
 * Self-service and account-level like `/api/account/channel-digest`: it acts
 * only on the session user, so nobody changes another person's reminder, and
 * there is no GET — `/api/auth/me` returns the value a client already reads at
 * launch.
 */
import type { NextRequest } from 'next/server';
import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { EpordReminderSchema, updateOwnEpordReminder } from '@/lib/account/epord-reminder';

export const PUT = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const body = await req.json().catch(() => null);
    const parsed = EpordReminderSchema.safeParse(body);
    if (!parsed.success) {
        throw codedBadRequest('INVALID_EPORD_REMINDER', 'enabled must be a boolean.');
    }
    return jsonResponse(await updateOwnEpordReminder(ctx.userId, parsed.data.enabled), { status: 200 });
});
