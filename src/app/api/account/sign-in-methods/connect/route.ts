/**
 * `POST /api/account/sign-in-methods/connect` — start adding Google or Apple
 * to the signed-in account (#3741). Nothing is attached here: see
 * `usecases/sign-in-methods.ts` for the two proofs.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { startConnect } from '@/app-layer/usecases/sign-in-methods';
import { jsonResponse } from '@/lib/api-response';
import { setConnectCookie } from '@/lib/auth/connect/browser';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { StartSignInConnectSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req);
        await assertNoSecondFactorOwed(ctx);
        await assertNotSsoSession(ctx.userSessionId);
        const parsed = StartSignInConnectSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) throw codedBadRequest('CONNECT_REQUEST_INVALID', 'Choose Google or Apple.');

        const started = await startConnect(ctx, parsed.data);
        const headers = { 'Cache-Control': 'no-store' };
        if (started.kind === 'web') {
            // The secret goes into this browser's cookie and nowhere else.
            const { browserSecret, ...body } = started;
            const res = jsonResponse(body, { headers });
            setConnectCookie(res, browserSecret);
            return res;
        }
        return jsonResponse(started, { headers });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'sign-in-connect' } },
);
