/**
 * Dictation: a recording in, Bulgarian text out (#3901).
 *
 * `POST` takes the sound itself as the body (not a form), at most a minute and
 * 1 MB. The person reads and corrects the text before anything uses it: this
 * route never calls the assistant, writes no record and prepares no card.
 * `GET` answers whether it can be used here, so a client asks before it offers
 * a microphone.
 *
 * ## Who may use it: exactly who may use the assistant
 *
 * The same gates as `assistant/stream`, and for the same reason no
 * `requirePermission` (`api-permission-coverage` carries the exemption). A
 * mechanisator is turned away unless `assistant.mechanisators` is on.
 * Then this route's own: the `assistant.voice` flag, the farm's switch, and the
 * person's separate agreement to send their VOICE and the farm's names to a
 * second company. That one is read per request, so withdrawing works at once.
 *
 * All of it is asked before a byte of the body is read. What happens to the
 * sound, and that nothing of it is kept, is in `usecases/voice-transcription`.
 */
import { NextRequest } from 'next/server';

import { assertAiBudget } from '@/app-layer/ai/budget';
import { assertAssistantOpenToRole } from '@/app-layer/ai/assistant/operator-scope';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanRead } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { voiceSettings } from '@/app-layer/usecases/voice-settings';
import {
    transcribeVoice,
    voiceCancelled,
    voiceTooLarge,
    voiceUnavailable,
} from '@/app-layer/usecases/voice-transcription';
import { jsonResponse } from '@/lib/api-response';
import { assertAiTierAllowed } from '@/lib/billing/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedForbidden } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { BodyTooLargeError, readBytesCapped } from '@/lib/http/capped-body';
import { assertAiConsent } from '@/lib/legal/ai-consent';
import { assertVoiceConsent } from '@/lib/legal/voice-consent';
import { VOICE_TRANSCRIBE_LIMIT } from '@/lib/security/rate-limit';
import { speechConfigured } from '@/lib/speech/config';
import { VOICE_MAX_BYTES, VOICE_MAX_SECONDS } from '@/lib/speech/limits';

// Node, not the edge: the service account's key is signed with `crypto`.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteArgs = { params: Promise<{ tenantSlug: string }> };

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

/** The caller, once both flags are on and they are a person of this farm. */
async function speaker(req: NextRequest, routeArgs: RouteArgs): Promise<RequestContext> {
    const { tenantSlug } = await routeArgs.params;
    const ctx = await getTenantCtx({ tenantSlug }, req);
    await assertAssistantOpenToRole(ctx);
    await assertFeatureEnabled('assistant.enabled', ctx.userId);
    await assertFeatureEnabled('assistant.voice', ctx.userId);
    // The agreement and the daily allowance are a person's; a key is nobody.
    if (ctx.apiKeyId) {
        throw codedForbidden(
            'API_KEY_FAMILY_NOT_ENABLED',
            'API keys cannot be used for "voice". That surface has not been enabled for key access.',
            { resource: 'voice' },
        );
    }
    assertCanRead(ctx);
    return ctx;
}

export const GET = withApiErrorHandling(async (req: NextRequest, routeArgs: RouteArgs) => {
    const ctx = await speaker(req, routeArgs);
    const farm = await voiceSettings(ctx);
    const reason = !speechConfigured() ? 'not_configured' : farm.enabled ? null : 'farm_off';
    return jsonResponse(
        {
            available: reason === null,
            reason,
            speaks: speechConfigured() && farm.aiVoice,
            limits: { maxSeconds: VOICE_MAX_SECONDS, maxBytes: VOICE_MAX_BYTES },
        },
        NO_STORE,
    );
});

export const POST = withApiErrorHandling(
    async (req: NextRequest, routeArgs: RouteArgs) => {
        const ctx = await speaker(req, routeArgs);
        if (!speechConfigured()) throw voiceUnavailable();
        if (!(await voiceSettings(ctx)).enabled) {
            throw codedForbidden('VOICE_DISABLED_FOR_FARM', 'Dictation is turned off for this farm.');
        }
        const { extraData } = await assertAiConsent(ctx.userId);
        await assertVoiceConsent(ctx.userId);
        // What `completeWithRouting` asks for the assistant: the farm's plan and
        // its AI budget. Dictation costs seconds rather than tokens, but whoever
        // may not ask the assistant has nothing to dictate to.
        await assertAiTierAllowed(ctx, 'standard');
        await assertAiBudget(ctx);

        // Counted as it arrives: Content-Length is the caller's own claim.
        const bytes = await readBytesCapped(req, VOICE_MAX_BYTES).catch((err: unknown) => {
            if (err instanceof BodyTooLargeError) throw voiceTooLarge();
            if (req.signal.aborted) throw voiceCancelled();
            throw err;
        });
        return jsonResponse(
            await transcribeVoice(ctx, { bytes, signal: req.signal, farmNames: extraData }),
            NO_STORE,
        );
    },
    { rateLimit: { config: VOICE_TRANSCRIBE_LIMIT, scope: 'assistant-transcribe' } },
);
