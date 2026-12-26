/**
 * `POST /api/account/sign-in-methods/connect/apple` — the answer of the
 * phone's own Apple sheet (#3741). Returns the one-time code that
 * `…/connect/complete` spends; attaches nothing.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { answerNativeApple } from '@/app-layer/usecases/sign-in-methods';
import { jsonResponse } from '@/lib/api-response';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { AnswerNativeAppleConnectSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req);
        await assertNoSecondFactorOwed(ctx);
        await assertNotSsoSession(ctx.userSessionId);
        const parsed = AnswerNativeAppleConnectSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) throw codedBadRequest('CONNECT_REQUEST_INVALID', 'Apple’s answer is incomplete.');
        return jsonResponse(await answerNativeApple(ctx, parsed.data), { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'sign-in-connect-answer' } },
);
