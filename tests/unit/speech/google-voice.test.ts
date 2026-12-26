/**
 * @jest-environment node
 *
 * The AI voice (owner, 2026-12-26). `fetch` is a double: no test calls Google.
 */
import { generateKeyPairSync } from 'crypto';

const mockEnv: { SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY?: string } = {};
jest.mock('@/env', () => ({ env: mockEnv }));

import { resetGoogleTokenCache } from '@/lib/speech/google-token';
import { speakText } from '@/lib/speech/google-voice';
import { SpeechError } from '@/lib/speech/types';
import { AI_VOICE_NAMES, AI_VOICES, aiVoiceNamed, type AiVoiceName } from '@/lib/speech/voices';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = JSON.stringify({
    type: 'service_account', project_id: 'example-project', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'speech@example-project.invalid',
});
const VOICE_URL = 'https://eu-texttospeech.googleapis.com/v1/text:synthesize';

let answers: (() => Promise<Response>)[];
let tokens: number;
const fetchMock = jest.fn();
const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
const calls = () => fetchMock.mock.calls.filter(([u]) => u === VOICE_URL);
const failure = async (p: Promise<unknown>) => {
    const err = await p.then(() => null, (e) => e);
    expect(err).toBeInstanceOf(SpeechError);
    return err as SpeechError;
};
const speak = (signal = new AbortController().signal, voice: AiVoiceName = 'sulafat') => speakText('Блок Тайна', voice, signal);

beforeEach(() => {
    mockEnv.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = KEY;
    resetGoogleTokenCache();
    answers = [];
    tokens = 0;
    fetchMock.mockReset().mockImplementation(async (url: string) => {
        if (url !== VOICE_URL) return new Response(JSON.stringify({ access_token: `token-${++tokens}`, expires_in: 3600 }));
        return answers.shift()!();
    });
    global.fetch = fetchMock as unknown as typeof fetch;
});

it('sends the words to the pinned EU host, in the voice the owner chose', async () => {
    answers = [json({ audioContent: Buffer.from('MP3').toString('base64') })];
    await expect(speak()).resolves.toEqual(Buffer.from('MP3'));
    const [[, init]] = calls();
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer token-1' } });
    expect(JSON.parse(init.body)).toEqual({
        input: { text: 'Блок Тайна' },
        voice: { languageCode: 'bg-BG', name: 'bg-BG-Chirp3-HD-Sulafat' },
        audioConfig: { audioEncoding: 'MP3' },
    });
});

it.each(AI_VOICE_NAMES)('speaks as «%s» when the farm chose it', async (voice) => {
    answers = [json({ audioContent: 'TVAz' })];
    await speak(undefined, voice);
    expect(JSON.parse(calls()[0][1].body).voice).toEqual({ languageCode: 'bg-BG', name: AI_VOICES[voice] });
});

it('a voice we no longer have is the first one, never silence', () => {
    expect(['kore', 'gone', '', null].map((v) => aiVoiceNamed(v))).toEqual(['kore', 'sulafat', 'sulafat', 'sulafat']);
});

it('renews a refused token once', async () => {
    answers = [json({}, 401), json({ audioContent: 'TVAz' })];
    await speak();
    expect(calls().map(([, i]) => i.headers.Authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
});

it('says what kind of failure it was, and never the words', async () => {
    answers = [json({ error: { message: 'bad: Блок Тайна' } }, 400)];
    const refused = await failure(speak());
    expect([refused.kind, refused.upstreamStatus]).toEqual(['service', 400]);
    answers = [json({ nothing: 'Блок Тайна' })];
    const empty = await failure(speak());
    expect(empty.kind).toBe('service');
    for (const e of [refused, empty]) expect(JSON.stringify([e.message, e.stack, e.cause])).not.toContain('Тайна');

    const gone = new AbortController();
    gone.abort();
    expect((await failure(speak(gone.signal))).kind).toBe('aborted');
    mockEnv.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = undefined;
    expect((await failure(speak())).kind).toBe('unavailable');
});
