/**
 * Google Chirp 3, in the EU (#3901).
 *
 * The host and the location are written here and are not configurable: the voice
 * consent and the privacy text say the sound is processed in the EU, so changing
 * where it goes must be a reviewed change and not an environment edit.
 *
 * @module lib/speech/google-speech
 */
import { z } from 'zod';

import { speechCredentials, type SpeechCredentials } from './config';
import { googleAccessToken } from './google-token';
import { SpeechError, type SpeechService, type Transcript, type TranscribeInput } from './types';

const HOST = 'https://eu-speech.googleapis.com';
const LOCATION = 'eu';
/** For the whole exchange, token included. A 60 s recording takes well under it. */
const TIMEOUT_MS = 40_000;
/** Below this the service itself doubts the word. */
const DOUBTFUL_BELOW = 0.5;

const AnswerSchema = z.object({
    // Missing altogether when nobody spoke.
    results: z
        .array(
            z.object({
                alternatives: z
                    .array(
                        z.object({
                            transcript: z.string().optional(),
                            words: z
                                .array(z.object({ word: z.string().optional(), confidence: z.number().optional() }))
                                .optional(),
                        }),
                    )
                    .optional(),
            }),
        )
        .optional(),
    metadata: z.object({ totalBilledDuration: z.string().optional() }).optional(),
});

function billedSeconds(duration: string | undefined): number | null {
    const match = /^(\d+(?:\.\d+)?)s$/.exec(duration ?? '');
    return match ? Math.ceil(Number(match[1])) : null;
}

function toTranscript(answer: z.infer<typeof AnswerSchema>): Transcript {
    const best = (answer.results ?? []).flatMap((r) => r.alternatives?.slice(0, 1) ?? []);
    const doubtful = best
        .flatMap((a) => a.words ?? [])
        // 0 is how the service spells "not rated", which is not a doubt.
        .filter((w) => w.word && w.confidence && w.confidence < DOUBTFUL_BELOW)
        .map((w) => w.word as string);
    return {
        text: best
            .map((a) => a.transcript?.trim() ?? '')
            .filter(Boolean)
            .join(' '),
        uncertain: [...new Set(doubtful)],
        billedSeconds: billedSeconds(answer.metadata?.totalBilledDuration),
    };
}

/**
 * A 400 is read in memory to tell "this recording" from "our request was
 * wrong", and then dropped: it may repeat what we sent.
 */
async function refusal(res: Response): Promise<SpeechError> {
    if (res.status !== 400) return new SpeechError('service', res.status);
    const said = await res.text().catch(() => '');
    if (/duration|too long/i.test(said)) return new SpeechError('too_long', 400);
    if (/encoding|decod|audio (data|format)|unsupported audio/i.test(said)) return new SpeechError('bad_audio', 400);
    return new SpeechError('service', 400);
}

function send(key: SpeechCredentials, token: string, body: string, signal: AbortSignal): Promise<Response> {
    return fetch(`${HOST}/v2/projects/${key.project_id}/locations/${LOCATION}/recognizers/_:recognize`, {
        method: 'POST',
        redirect: 'error',
        headers: {
            Authorization: `Bearer ${token}`,
            'x-goog-user-project': key.project_id,
            'Content-Type': 'application/json',
        },
        body,
        signal,
    });
}

async function transcribe({ audio, hints, signal, timeoutMs }: TranscribeInput): Promise<Transcript> {
    const key = speechCredentials();
    if (!key) throw new SpeechError('unavailable');

    const timeout = AbortSignal.timeout(timeoutMs ?? TIMEOUT_MS);
    const either = AbortSignal.any([signal, timeout]);
    const body = JSON.stringify({
        config: {
            // The service reads the container itself, so the caller's idea of
            // the format is never passed on.
            autoDecodingConfig: {},
            languageCodes: ['bg-BG'],
            model: 'chirp_3',
            features: { enableAutomaticPunctuation: true },
            ...(hints.length
                ? { adaptation: { phraseSets: [{ inlinePhraseSet: { phrases: hints.map((value) => ({ value })) } }] } }
                : {}),
        },
        content: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64'),
    });

    try {
        const token = await googleAccessToken(key);
        either.throwIfAborted();
        let res = await send(key, token, body, either);
        if (res.status === 401) {
            // Revoked or ended early. Once: a second 401 is not about the token.
            res = await send(key, await googleAccessToken(key, token), body, either);
        }
        if (!res.ok) throw await refusal(res);
        return toTranscript(AnswerSchema.parse(await res.json()));
    } catch (err) {
        if (signal.aborted) throw new SpeechError('aborted');
        if (timeout.aborted) throw new SpeechError('timeout');
        // Anything else is dropped, not wrapped: a parse error quotes the text.
        throw err instanceof SpeechError ? err : new SpeechError('service');
    }
}

export const googleSpeech: SpeechService = { transcribe };
