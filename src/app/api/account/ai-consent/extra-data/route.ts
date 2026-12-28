/**
 * /api/account/ai-consent/extra-data — the SECOND AI switch (owner ruling
 * 2026-12-22): «Асистентът да вижда данните на стопанството».
 *
 *   POST   → on: `{ "agree": true, "version": "<currentVersion>" }`.
 *            403 `AI_CONSENT_REQUIRED` unless the first switch is current —
 *            the second means nothing without it.
 *   DELETE → off. Never refused to a signed-in person who is not suspended.
 *
 * Both answer the full state, the same object as the parent route and
 * `/api/auth/me`'s `user.aiConsent`. The version check is the parent's, for
 * the parent's reason: a client showing older words must not record agreement
 * to newer ones.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import {
    AI_CONSENT_VERSION,
    consentClientOf,
    recordExtraDataConsent,
    withdrawExtraDataConsent,
} from '@/lib/legal/ai-consent';
import { logger } from '@/lib/observability/logger';

const NO_STORE = { 'Cache-Control': 'no-store' };

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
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
    const state = await recordExtraDataConsent(ctx.userId, consentClientOf(req));
    logger.info('ai-consent.extra-data.recorded', {
        component: 'ai-consent',
        userId: ctx.userId,
        version: AI_CONSENT_VERSION,
    });
    return jsonResponse(state, { headers: NO_STORE });
});

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const state = await withdrawExtraDataConsent(ctx.userId, consentClientOf(req));
    logger.info('ai-consent.extra-data.withdrawn', { component: 'ai-consent', userId: ctx.userId });
    return jsonResponse(state, { headers: NO_STORE });
});
