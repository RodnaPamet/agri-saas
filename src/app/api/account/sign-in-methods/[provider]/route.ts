/**
 * `DELETE /api/account/sign-in-methods/{provider}` — stop signing in with it
 * (#3741). Refused for the last way in; ends every other session.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { disconnectProvider } from '@/app-layer/usecases/sign-in-methods';
import { jsonResponse } from '@/lib/api-response';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedNotFound } from '@/lib/errors/types';
import { DisconnectableProviderSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const DELETE = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ provider: string }> }) => {
        const ctx = await getUserCtx(req);
        await assertNoSecondFactorOwed(ctx);
        await assertNotSsoSession(ctx.userSessionId);
        const provider = DisconnectableProviderSchema.safeParse((await params).provider);
        if (!provider.success) {
            throw codedNotFound('SIGN_IN_METHOD_NOT_FOUND', 'Your account does not have this way to sign in.');
        }
        const result = await disconnectProvider(ctx, provider.data);
        return jsonResponse(result, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'sign-in-disconnect' } },
);
