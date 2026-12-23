/**
 * `POST /api/account/passkeys/options` — the challenge for adding a passkey
 * (#3478). Signed in, so the person is known and the passkey is made for
 * them; the options exclude the passkeys they already have.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { startPasskeyRegistration } from '@/app-layer/usecases/passkeys';
import { assertRecentSignIn } from '@/app-layer/usecases/sign-in-methods';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    await assertNoSecondFactorOwed(ctx);
    await assertNotSsoSession(ctx.userSessionId);
    await assertRecentSignIn(ctx);
    const body = await startPasskeyRegistration(ctx.userId);
    return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
});
