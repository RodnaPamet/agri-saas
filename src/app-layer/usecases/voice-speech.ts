/**
 * An answer of the assistant, read aloud by the AI voice (owner, 2026-12-26).
 *
 * Nothing is kept: the words and the sound live for the length of the request.
 * What stays is a ledger row (its cost, a random id) and a log line (how many
 * characters, how long it took, how it ended).
 * It is written before the call and taken back when the call fails.
 */
import type { RequestContext } from '@/app-layer/types';
import { codedClientError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { speakText } from '@/lib/speech/google-voice';
import { SpeechError } from '@/lib/speech/types';
import type { AiVoiceName } from '@/lib/speech/voices';

import { releaseVoiceSeconds, reserveSpeech } from './voice-allowance';

export const speakUnavailable = () =>
    codedClientError(503, 'SPEAK_UNAVAILABLE', 'Spoken answers are not available on this installation.');

export async function speakAnswer(
    ctx: RequestContext,
    text: string,
    voice: AiVoiceName,
    signal: AbortSignal,
): Promise<Buffer> {
    const row = await reserveSpeech(ctx, text.length);
    const startedAt = Date.now();
    const report = (outcome: string, upstreamStatus: number | null = null) =>
        logger.info('voice.speak', {
            component: 'voice',
            tenantId: ctx.tenantId,
            characters: text.length,
            latencyMs: Date.now() - startedAt,
            outcome,
            upstreamStatus,
        });
    try {
        const sound = await speakText(text, voice, signal);
        report('ok');
        return sound;
    } catch (err) {
        const failure = err instanceof SpeechError ? err : new SpeechError('service');
        report(failure.kind, failure.upstreamStatus);
        // One who left after it was sent has used it; a failure used nothing.
        if (failure.kind !== 'aborted') {
            await releaseVoiceSeconds(ctx, row).catch(() =>
                logger.warn('voice.allowance_not_settled', { component: 'voice' }));
        }
        if (failure.kind === 'unavailable') throw speakUnavailable();
        if (failure.kind === 'aborted') throw codedClientError(499, 'VOICE_CANCELLED', 'The request was cancelled.');
        throw codedClientError(503, 'SPEAK_SERVICE_FAILED', 'The voice service did not answer.');
    }
}
