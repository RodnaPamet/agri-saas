/**
 * /api/account/push-device — this browser's push alerts, across the caller's
 * farms.
 *
 * PUT switches them on and DELETE off, for one farm (`farmId`) or for all of
 * them (#3860). Person-scoped because the settings screen sits outside a farm
 * and the machine-operator persona cannot reach the farm route; that one,
 * `/api/t/{tenantSlug}/push-subscriptions`, stays for the phone.
 *
 * POST — whose push alerts does this browser carry?
 *
 * Asked on launch by a browser that already holds a push subscription. It
 * links the caller's own registrations of that browser to the session asking,
 * removes any other person's, and answers with the caller's farms it is
 * registered in. It never creates one.
 *
 * `getUserCtx` with the default `account` surface, so a MECHANISATOR is not
 * refused: a shared device is theirs as often as anybody's.
 *
 * The endpoint is in the BODY because it is a capability URL, which a query
 * string would put in access logs.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import {
    RegisterWebPushDeviceSchema,
    RemovePushSubscriptionSchema,
    UnregisterWebPushDeviceSchema,
} from '@/app-layer/schemas/push.schemas';
import {
    registerWebPushDevice,
    syncWebPushDevice,
    unregisterWebPushDevice,
} from '@/app-layer/usecases/push-subscription';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { isWebPushConfigured } from '@/lib/notifications/web-push';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    // The unsubscribe schema: it pins the scheme and not the push-service
    // host, because this call sends nothing to the address.
    const parsed = RemovePushSubscriptionSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('PUSH_ENDPOINT_REQUIRED', 'Send the push endpoint of this browser.');
    }
    const result = await syncWebPushDevice(ctx, parsed.data.endpoint);
    return jsonResponse(result, { headers: NO_STORE });
});

export const PUT = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const parsed = RegisterWebPushDeviceSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('PUSH_ENDPOINT_REQUIRED', 'Send the push subscription of this browser.');
    }
    if (!isWebPushConfigured()) {
        return jsonResponse({ error: 'push_not_configured' }, { status: 503 });
    }
    const { endpoint, keys, farmId } = parsed.data;
    const result = await registerWebPushDevice(
        ctx,
        { endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent: req.headers.get('user-agent') },
        farmId,
    );
    return jsonResponse(result, { headers: NO_STORE });
});

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const parsed = UnregisterWebPushDeviceSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('PUSH_ENDPOINT_REQUIRED', 'Send the push endpoint of this browser.');
    }
    const result = await unregisterWebPushDevice(ctx, parsed.data.endpoint, parsed.data.farmId);
    return jsonResponse(result, { headers: NO_STORE });
});
