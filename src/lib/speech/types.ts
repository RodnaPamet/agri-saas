/**
 * Speech to text, without naming a company (#3901).
 *
 * One interface and one implementation (`google-speech.ts`). Another service may
 * replace it one day; there is deliberately NO automatic switch to a second one,
 * because the person's voice consent names who receives the sound.
 *
 * @module lib/speech/types
 */

export interface TranscribeInput {
    audio: Uint8Array;
    /** Decided from the bytes by `audio-container.ts`, never the caller's header. */
    mimeType: string;
    /** Words likely to be said, most useful first. Already bounded. */
    hints: readonly string[];
    /** Aborted when the caller goes away. */
    signal: AbortSignal;
    timeoutMs?: number;
}

export interface Transcript {
    /** As heard: nothing converted, nothing corrected. Empty for silence. */
    text: string;
    /** Words the SERVICE rated as doubtful. Empty when it rated none. */
    uncertain: string[];
    /** Whole seconds, rounded up; null when the service did not say. */
    billedSeconds: number | null;
}

export interface SpeechService {
    transcribe(input: TranscribeInput): Promise<Transcript>;
}

/**
 * - `unavailable` no usable credentials on this deployment
 * - `service`     the service failed, or answered something unreadable
 * - `timeout`     it took too long
 * - `aborted`     the caller went away
 * - `too_long` / `bad_audio` the service's own verdict on the sound
 */
export type SpeechErrorKind = 'unavailable' | 'service' | 'timeout' | 'aborted' | 'too_long' | 'bad_audio';

/**
 * Carries a kind and an HTTP status and NOTHING else. The service's error body
 * may repeat what was said or the names we sent, so it is neither the message
 * nor the `cause`: whatever logs this error cannot leak it.
 */
export class SpeechError extends Error {
    constructor(
        readonly kind: SpeechErrorKind,
        readonly upstreamStatus: number | null = null,
    ) {
        super(`speech: ${kind}${upstreamStatus === null ? '' : ` (${upstreamStatus})`}`);
        this.name = 'SpeechError';
    }
}
