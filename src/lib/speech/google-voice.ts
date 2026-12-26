/**
 * Text to a spoken Bulgarian answer: Google Chirp 3 HD, in the EU.
 *
 * The voices are the owner's choice (2026-12-26, from five samples), after the
 * phone's own voice was not good enough in Bulgarian: `voices.ts`. The host is
 * written here for the reason `google-speech.ts` gives: the consent text says
 * where the words go.
 *
 * @module lib/speech/google-voice
 */
import { z } from 'zod';

import { speechCredentials, type SpeechCredentials } from './config';
import { googleAccessToken } from './google-token';
import { SpeechError } from './types';
import { AI_VOICES, type AiVoiceName } from './voices';

const URL = 'https://eu-texttospeech.googleapis.com/v1/text:synthesize';
const TIMEOUT_MS = 20_000;

const AnswerSchema = z.object({ audioContent: z.string().min(1) });

function send(key: SpeechCredentials, token: string, text: string, voice: AiVoiceName, signal: AbortSignal): Promise<Response> {
    return fetch(URL, {
        method: 'POST',
        redirect: 'error',
        headers: {
            Authorization: `Bearer ${token}`,
            'x-goog-user-project': key.project_id,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            input: { text },
            voice: { languageCode: 'bg-BG', name: AI_VOICES[voice] },
            audioConfig: { audioEncoding: 'MP3' },
        }),
        signal,
    });
}

/** An MP3. Throws `SpeechError`, which never carries the text. */
export async function speakText(text: string, voice: AiVoiceName, signal: AbortSignal): Promise<Buffer> {
    const key = speechCredentials();
    if (!key) throw new SpeechError('unavailable');
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const either = AbortSignal.any([signal, timeout]);
    try {
        const token = await googleAccessToken(key);
        either.throwIfAborted();
        let res = await send(key, token, text, voice, either);
        if (res.status === 401) res = await send(key, await googleAccessToken(key, token), text, voice, either);
        if (!res.ok) throw new SpeechError('service', res.status);
        return Buffer.from(AnswerSchema.parse(await res.json()).audioContent, 'base64');
    } catch (err) {
        if (signal.aborted) throw new SpeechError('aborted');
        if (timeout.aborted) throw new SpeechError('timeout');
        // Dropped, not wrapped: an error may quote the words.
        throw err instanceof SpeechError ? err : new SpeechError('service');
    }
}
