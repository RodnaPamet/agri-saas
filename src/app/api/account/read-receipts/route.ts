/**
 * PUT /api/account/read-receipts — the caller's own «Видяно» switch (OD19).
 *
 * Acts only on the signed-in person. No GET: the value rides `/api/auth/me`,
 * like `channel-digest`. Gated on `social.direct-messages`, as the card is, so
 * the switch is never offered for a feature the person does not have.
 */
import type { NextRequest } from 'next/server';
import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { ReadReceiptsSchema, updateOwnReadReceipts } from '@/lib/account/read-receipts';

export const PUT = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    await assertFeatureEnabled('social.direct-messages', ctx.userId);

    const parsed = ReadReceiptsSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('INVALID_READ_RECEIPTS', 'enabled must be a boolean.');
    }
    return jsonResponse(await updateOwnReadReceipts(ctx.userId, parsed.data.enabled), { status: 200 });
});
