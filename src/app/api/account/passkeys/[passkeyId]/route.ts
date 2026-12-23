/**
 * `DELETE /api/account/passkeys/{passkeyId}` — remove one passkey (#3478).
 * The id is OUR row id, not the authenticator's credential id, so nothing a
 * device log records here can sign anybody in. One that is not yours
 * answers exactly as one that does not exist.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { removePasskey } from '@/app-layer/usecases/passkeys';
import { assertRecentSignIn } from '@/app-layer/usecases/sign-in-methods';

export const runtime = 'nodejs';

export const DELETE = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ passkeyId: string }> }) => {
        const ctx = await getUserCtx(req);
        await assertRecentSignIn(ctx);
        const { passkeyId } = await params;
        await removePasskey(ctx.userId, passkeyId);
        return jsonResponse({ removed: true }, { headers: { 'Cache-Control': 'no-store' } });
    },
);
