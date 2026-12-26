/**
 * /api/account/voice-consent — the person's agreement to send their voice to
 * the speech service (#3902). The twin of `../ai-consent`, for its own reasons:
 * see `@/lib/legal/voice-consent`.
 *
 *   GET    → the current state (also on `/api/auth/me` as `user.voiceConsent`)
 *   POST   → agree: `{ "agree": true, "version": "<currentVersion>" }`
 *   DELETE → withdraw
 *
 * Resolved with `getUserCtx`: an `iflk_` key cannot agree for a person. Not
 * flag-gated, so withdrawing is always possible.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import {
    isVoiceConsentVersion,
    readVoiceConsent,
    recordVoiceConsent,
    VOICE_CONSENT_VERSION,
    voiceConsentState,
    withdrawVoiceConsent,
} from '@/lib/legal/voice-consent';
import { logger } from '@/lib/observability/logger';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    return jsonResponse(voiceConsentState(await readVoiceConsent(ctx.userId)), { headers: NO_STORE });
});

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    // Identity with `true`, not truthiness — `'yes'` and `1` are not an answer.
    if (body?.agree !== true) {
        throw codedBadRequest('VOICE_CONSENT_NOT_GIVEN', 'agree must be true.');
    }
    if (!isVoiceConsentVersion(body.version)) {
        throw codedBadRequest(
            'VOICE_CONSENT_VERSION_MISMATCH',
            'The consent text shown is not the current one.',
            { currentVersion: VOICE_CONSENT_VERSION },
        );
    }
    const state = await recordVoiceConsent(ctx.userId, body.version);
    logger.info('voice-consent.recorded', {
        component: 'voice-consent',
        userId: ctx.userId,
        version: body.version,
    });
    return jsonResponse(state, { headers: NO_STORE });
});

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const state = await withdrawVoiceConsent(ctx.userId);
    logger.info('voice-consent.withdrawn', { component: 'voice-consent', userId: ctx.userId });
    return jsonResponse(state, { headers: NO_STORE });
});
