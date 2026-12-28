/**
 * /api/account/ai-consent — the person's agreement to send their AI requests
 * to the external provider (App Store 5.1.2(i); owner ruling 2026-12-21).
 *
 *   GET    → the current state (also on `/api/auth/me` as `user.aiConsent`)
 *   POST   → agree: `{ "agree": true, "version": "<currentVersion>", "extraData": boolean }`
 *            — `extraData` is REQUIRED and sets the second switch (owner ruling
 *            2026-12-22): true on, false off
 *   DELETE → withdraw BOTH switches
 *
 * The second switch alone is `./extra-data` (POST on, DELETE off).
 *
 * `version` must equal the server's `AI_CONSENT_VERSION`. A client showing an
 * OLDER wording would otherwise record agreement to text the person never saw,
 * so a mismatch is refused (`AI_CONSENT_VERSION_MISMATCH`) and the client
 * re-reads the state and asks again.
 *
 * A body WITHOUT a boolean `extraData` is refused with the same code. Every
 * client that shows the 2026-12-22 text sends it; one that does not is
 * showing older text — a web page left open across the deploy echoes the
 * server's `currentVersion` from a refusal, so the version alone cannot tell
 * the two apart.
 *
 * Under `/api/account/`, so the deletion freeze's prefix exemption already
 * covers it, and resolved with `getUserCtx` (#1579): an `iflk_` key cannot
 * agree on a person's behalf. Neither write is flag-gated — withdrawing must
 * always be possible, and agreeing ahead of a feature is harmless.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import {
    AI_CONSENT_VERSION,
    aiConsentState,
    consentClientOf,
    readAiConsent,
    recordAiConsent,
    withdrawAiConsent,
} from '@/lib/legal/ai-consent';
import { logger } from '@/lib/observability/logger';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    return jsonResponse(aiConsentState(await readAiConsent(ctx.userId)), { headers: NO_STORE });
});

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    // Identity with `true`, not truthiness — `'yes'` and `1` are not an answer.
    if (body?.agree !== true) {
        throw codedBadRequest('AI_CONSENT_NOT_GIVEN', 'agree must be true.');
    }
    if (body.version !== AI_CONSENT_VERSION) {
        throw codedBadRequest(
            'AI_CONSENT_VERSION_MISMATCH',
            'The consent text shown is not the current one.',
            { currentVersion: AI_CONSENT_VERSION },
        );
    }
    if (typeof body.extraData !== 'boolean') {
        throw codedBadRequest(
            'AI_CONSENT_VERSION_MISMATCH',
            'The consent text shown is not the current one.',
            { currentVersion: AI_CONSENT_VERSION },
        );
    }
    const state = await recordAiConsent(ctx.userId, {
        extraData: body.extraData,
        client: consentClientOf(req),
    });
    logger.info('ai-consent.recorded', {
        component: 'ai-consent',
        userId: ctx.userId,
        version: AI_CONSENT_VERSION,
        extraData: state.extraData.enabled,
    });
    return jsonResponse(state, { headers: NO_STORE });
});

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const state = await withdrawAiConsent(ctx.userId, consentClientOf(req));
    logger.info('ai-consent.withdrawn', { component: 'ai-consent', userId: ctx.userId });
    return jsonResponse(state, { headers: NO_STORE });
});
