/**
 * The assistant's answer, read aloud: text in, an MP3 out (owner, 2026-12-26).
 *
 * The same gates as `assistant/transcribe`, whose docblock explains them, with
 * the farm's OTHER switch: the AI voice is off until an owner or an admin turns
 * it on. It takes the text and not an answer's id, because what is said is not
 * what is written: the phone spells out «204 €/т» and the dates.
 */
import { NextRequest, NextResponse } from 'next/server';

import { assertAiBudget } from '@/app-layer/ai/budget';
import { assertAssistantOpenToRole } from '@/app-layer/ai/assistant/operator-scope';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanRead } from '@/app-layer/policies/common';
import { SpeakAnswerSchema } from '@/app-layer/schemas/tenant-config.schemas';
import { voiceSettings } from '@/app-layer/usecases/voice-settings';
import { speakAnswer, speakUnavailable } from '@/app-layer/usecases/voice-speech';
import { assertAiTierAllowed } from '@/lib/billing/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedForbidden } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { assertAiConsent } from '@/lib/legal/ai-consent';
import { assertVoiceConsent } from '@/lib/legal/voice-consent';
import { VOICE_SPEAK_LIMIT } from '@/lib/security/rate-limit';
import { speechConfigured } from '@/lib/speech/config';

// Node, not the edge: the service account's key is signed with `crypto`.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
        const { tenantSlug } = await params;
        const ctx = await getTenantCtx({ tenantSlug }, req);
        await assertAssistantOpenToRole(ctx);
        await assertFeatureEnabled('assistant.enabled', ctx.userId);
        await assertFeatureEnabled('assistant.voice', ctx.userId);
        if (ctx.apiKeyId) {
            throw codedForbidden(
                'API_KEY_FAMILY_NOT_ENABLED',
                'API keys cannot be used for "voice". That surface has not been enabled for key access.',
                { resource: 'voice' },
            );
        }
        assertCanRead(ctx);
        if (!speechConfigured()) throw speakUnavailable();
        const farm = await voiceSettings(ctx);
        if (!farm.aiVoice) {
            throw codedForbidden('SPEAK_DISABLED_FOR_FARM', 'Spoken answers are turned off for this farm.');
        }
        await assertAiConsent(ctx.userId);
        // The words of today only: the ones before said nothing of the answers.
        await assertVoiceConsent(ctx.userId, 'ai_voice');
        await assertAiTierAllowed(ctx, 'standard');
        await assertAiBudget(ctx);

        const { text } = SpeakAnswerSchema.parse(await req.json());
        const sound = await speakAnswer(ctx, text, farm.voice, req.signal);
        return new NextResponse(new Uint8Array(sound), {
            headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' },
        });
    },
    { rateLimit: { config: VOICE_SPEAK_LIMIT, scope: 'assistant-speak' } },
);
