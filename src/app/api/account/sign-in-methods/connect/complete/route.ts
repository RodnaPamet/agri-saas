/**
 * `POST /api/account/sign-in-methods/connect/complete` — attach the identity
 * the provider named, from the session that asked (#3741). `move: true` is the
 * person's answer to `IDENTITY_ON_EMPTY_ACCOUNT`, sent with the same code.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { completeConnect } from '@/app-layer/usecases/sign-in-methods';
import { jsonResponse } from '@/lib/api-response';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { CompleteSignInConnectSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req);
        await assertNoSecondFactorOwed(ctx);
        await assertNotSsoSession(ctx.userSessionId);
        const parsed = CompleteSignInConnectSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) throw codedBadRequest('CONNECT_ATTEMPT_INVALID', 'That request expired. Start again.');
        const outcome = await completeConnect(ctx, { code: parsed.data.code, move: parsed.data.move === true });
        return jsonResponse(outcome, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'sign-in-connect-complete' } },
);
