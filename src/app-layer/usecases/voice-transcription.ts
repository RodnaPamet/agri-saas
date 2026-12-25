/**
 * One recording to text (#3901). It never calls the assistant and writes no
 * record: the person reads and corrects the text before anything uses it.
 *
 * ## Nothing is kept
 *
 * The sound, the text and the names sent with it live in memory for the length
 * of the request. What stays is one ledger row (seconds and cost, with a random
 * id) and one log line (container, size, seconds, how long it took, how it
 * ended). A failure carries a kind and a status, never what the service said:
 * its error body may repeat the names or the words.
 *
 * ## How 60 seconds is held when the length is not known
 *
 * 1. A length in the file's own header above the limit is refused before
 *    anything is sent. MP4, WAV, FLAC and OGG usually carry one.
 * 2. A header can be missing (MP3, WEBM, a streamed MP4) or untrue. Then the
 *    1 MB cap bounds the sound, and the service itself refuses more than a
 *    minute in the synchronous call we make, which costs nothing.
 * 3. What was billed is what counts. Were more than a minute billed after all,
 *    the text is refused and every second of it is still taken from the
 *    allowance.
 */
import type { RequestContext } from '@/app-layer/types';
import { codedBadRequest, codedClientError, codedUnsupportedMediaType } from '@/lib/errors/types';
import { sentenceForCode } from '@/lib/errors/localize';
import { logger } from '@/lib/observability/logger';
import { inspectSound } from '@/lib/speech/audio-container';
import { speechConfigured } from '@/lib/speech/config';
import { googleSpeech } from '@/lib/speech/google-speech';
import { VOICE_MAX_BYTES, VOICE_MAX_SECONDS } from '@/lib/speech/limits';
import { SpeechError, type Transcript } from '@/lib/speech/types';

import { releaseVoiceSeconds, reserveVoiceSeconds, settleVoiceSeconds } from './voice-allowance';
import { voiceHints } from './voice-hints';

/** A recorder told to stop at a minute writes a little more than a minute. */
const SLACK_SECONDS = 1;

export interface VoiceText {
    /** As heard: no currency converted, no number rewritten. */
    text: string;
    /** False when nobody was heard; `message` then says so. */
    heard: boolean;
    message: string | null;
    /** Words the service itself doubts. Usually empty: it does not always rate them. */
    uncertain: string[];
    billedSeconds: number;
}

export const voiceUnavailable = () =>
    codedClientError(503, 'VOICE_UNAVAILABLE', 'Dictation is not available on this installation.');
export const voiceTooLarge = () =>
    codedClientError(413, 'VOICE_TOO_LARGE', 'That recording is too large.', { limitBytes: VOICE_MAX_BYTES });
export const voiceCancelled = () => codedClientError(499, 'VOICE_CANCELLED', 'The recording was cancelled.');
const tooLong = () =>
    codedBadRequest('VOICE_TOO_LONG', 'That recording is too long.', { limitSeconds: VOICE_MAX_SECONDS });
const notSupported = () =>
    codedUnsupportedMediaType('VOICE_FORMAT_NOT_SUPPORTED', 'That sound format is not supported.');

function toAppError(err: SpeechError) {
    switch (err.kind) {
        case 'unavailable':
            return voiceUnavailable();
        case 'too_long':
            return tooLong();
        case 'bad_audio':
            return notSupported();
        case 'aborted':
            return voiceCancelled();
        default:
            // Ours or the service's, never the person's: the sentence says so.
            return codedClientError(503, 'VOICE_SERVICE_FAILED', 'The speech service did not answer.');
    }
}

export async function transcribeVoice(
    ctx: RequestContext,
    input: {
        bytes: Uint8Array;
        /** Aborted when the caller goes away. */
        signal: AbortSignal;
        /** The person lets the assistant see the farm's data (the second AI switch). */
        farmNames: boolean;
    },
): Promise<VoiceText> {
    if (!speechConfigured()) throw voiceUnavailable();
    if (input.bytes.byteLength === 0) throw codedBadRequest('FILE_EMPTY', 'That file is empty.');
    if (input.bytes.byteLength > VOICE_MAX_BYTES) throw voiceTooLarge();
    const sound = inspectSound(input.bytes);
    if (!sound) throw notSupported();
    if (sound.seconds !== null && sound.seconds > VOICE_MAX_SECONDS + SLACK_SECONDS) throw tooLong();

    const hints = await voiceHints(ctx, { farmNames: input.farmNames });
    if (input.signal.aborted) throw voiceCancelled();
    const reservation = await reserveVoiceSeconds(ctx);
    // For when the service does not say what it billed: the length of the
    // recording, or the whole minute when that is not known either.
    const ownSeconds = Math.min(Math.ceil(sound.seconds ?? VOICE_MAX_SECONDS), VOICE_MAX_SECONDS);

    const startedAt = Date.now();
    const report = (outcome: string, seconds: number, upstreamStatus: number | null = null) =>
        logger.info('voice.transcribe', {
            component: 'voice',
            tenantId: ctx.tenantId,
            container: sound.container,
            bytes: input.bytes.byteLength,
            seconds,
            latencyMs: Date.now() - startedAt,
            outcome,
            upstreamStatus,
        });

    let heard: Transcript;
    try {
        heard = await googleSpeech.transcribe({
            audio: input.bytes,
            mimeType: sound.mimeType,
            hints,
            signal: input.signal,
        });
    } catch (err) {
        const failure = err instanceof SpeechError ? err : new SpeechError('service');
        // The caller left after the sound was sent. It was heard and will be
        // billed, so it counts; otherwise hanging up early would be free use.
        const counted = failure.kind === 'aborted' ? ownSeconds : 0;
        report(failure.kind, counted, failure.upstreamStatus);
        await keepAllowanceHonest(() =>
            counted ? settleVoiceSeconds(ctx, reservation, counted) : releaseVoiceSeconds(ctx, reservation),
        );
        throw toAppError(failure);
    }

    const billedSeconds = heard.billedSeconds ?? ownSeconds;
    const over = billedSeconds > VOICE_MAX_SECONDS + SLACK_SECONDS;
    report(over ? 'too_long' : heard.text ? 'ok' : 'silent', billedSeconds);
    await keepAllowanceHonest(() => settleVoiceSeconds(ctx, reservation, billedSeconds));
    if (over) throw tooLong();

    return {
        text: heard.text,
        heard: heard.text !== '',
        // 200 and not an error: the service worked, there was nothing to hear.
        message: heard.text ? null : await sentenceForCode('VOICE_NOT_HEARD').catch(() => null),
        uncertain: heard.uncertain,
        billedSeconds,
    };
}

/**
 * A failed ledger write leaves the whole minute counted, which is the safe side.
 * It must not cost the person the words they have just said, nor hide why the
 * call failed.
 */
async function keepAllowanceHonest(write: () => Promise<void>): Promise<void> {
    try {
        await write();
    } catch (err) {
        logger.warn('voice.allowance_not_settled', {
            component: 'voice',
            error: err instanceof Error ? err.name : 'unknown',
        });
    }
}
