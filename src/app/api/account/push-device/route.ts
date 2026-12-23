/**
 * POST /api/account/push-device — whose push alerts does this browser carry?
 *
 * Asked on launch by a browser that already holds a push subscription. It
 * links the caller's own registrations of that browser to the session asking,
 * removes any other person's, and answers with the caller's farms it is
 * registered in. It never creates one: switching alerts on stays
 * `POST /api/t/{tenantSlug}/push-subscriptions`.
 *
 * `getUserCtx` with the default `account` surface, so a MECHANISATOR is not
 * refused: a shared device is theirs as often as anybody's.
 *
 * The endpoint is in the BODY because it is a capability URL, which a query
 * string would put in access logs.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { RemovePushSubscriptionSchema } from '@/app-layer/schemas/push.schemas';
import { syncWebPushDevice } from '@/app-layer/usecases/push-subscription';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    // The unsubscribe schema: it pins the scheme and not the push-service
    // host, because this call sends nothing to the address.
    const parsed = RemovePushSubscriptionSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('PUSH_ENDPOINT_REQUIRED', 'Send the push endpoint of this browser.');
    }
    const result = await syncWebPushDevice(ctx, parsed.data.endpoint);
    return jsonResponse(result, { headers: { 'Cache-Control': 'no-store' } });
});
