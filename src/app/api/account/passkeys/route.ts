/**
 * «Passkey» on the account's security page (#3478): the passkeys a person
 * signs in with, and saving a new one. Person-scoped like the rest of
 * `/api/account/**` — a passkey signs a PERSON in, across every farm.
 */
import type { NextRequest } from 'next/server';

import { assertNoSecondFactorOwed, getUserCtx } from '@/app-layer/context';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { FinishPasskeyRegistrationSchema } from '@/lib/schemas';
import { PASSKEY_CHALLENGE_TTL_MS, finishPasskeyRegistration, listPasskeys } from '@/app-layer/usecases/passkeys';
import { assertRecentSignIn } from '@/app-layer/usecases/sign-in-methods';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const passkeys = await listPasskeys(ctx.userId);
    return jsonResponse({ passkeys }, { headers: { 'Cache-Control': 'no-store' } });
});

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    await assertNoSecondFactorOwed(ctx);
    await assertNotSsoSession(ctx.userSessionId);
    // As the options asked, plus the life of the challenge they gave: by now
    // the device has made the passkey, and refusing would leave it a dead one.
    await assertRecentSignIn(ctx, PASSKEY_CHALLENGE_TTL_MS);
    const parsed = FinishPasskeyRegistrationSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        throw codedBadRequest('PASSKEY_RESPONSE_INVALID', 'The passkey response could not be read.');
    }
    const passkey = await finishPasskeyRegistration(ctx.userId, {
        challengeId: parsed.data.challengeId,
        response: parsed.data.response,
        name: parsed.data.name ?? null,
    });
    return jsonResponse({ passkey }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
});
