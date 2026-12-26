/**
 * @jest-environment node
 *
 * The one speech service, Google Chirp 3 in the EU (#3901). `fetch` is always a
 * double here: no test calls Google, and the key below is made for each run.
 */
import { createVerify, generateKeyPairSync } from 'crypto';

const mockEnv: { SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY?: string } = {};
jest.mock('@/env', () => ({ env: mockEnv }));

import { speechConfigured } from '@/lib/speech/config';
import { googleSpeech } from '@/lib/speech/google-speech';
import { resetGoogleTokenCache } from '@/lib/speech/google-token';
import { SpeechError } from '@/lib/speech/types';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = JSON.stringify({
    type: 'service_account',
    project_id: 'example-project',
    private_key_id: 'kid-1',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'speech@example-project.invalid',
    // Ignored on purpose: a key file must not be able to choose where the signed statement goes.
    token_uri: 'https://attacker.invalid/token',
});

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SPEECH_URL =
    'https://eu-speech.googleapis.com/v2/projects/example-project/locations/eu/recognizers/_:recognize';

type Answer = Response | Error | (() => Promise<Response>);
let speechAnswers: Answer[];
let tokensIssued: number;
const fetchMock = jest.fn();

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const said = (transcript: string, extra: object = {}) => ({ alternatives: [{ transcript, ...extra }] });
const speechCalls = () => fetchMock.mock.calls.filter(([u]) => u === SPEECH_URL);
const ask = (over: Partial<Parameters<typeof googleSpeech.transcribe>[0]> = {}) =>
    googleSpeech.transcribe({
        audio: Buffer.from('SOUND'),
        mimeType: 'audio/mp4',
        hints: [],
        signal: new AbortController().signal,
        ...over,
    });
const kindOf = async (p: Promise<unknown>) => {
    const err = await p.then(() => null, (e) => e);
    expect(err).toBeInstanceOf(SpeechError);
    return (err as SpeechError).kind;
};

beforeEach(() => {
    mockEnv.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = KEY;
    resetGoogleTokenCache();
    speechAnswers = [];
    tokensIssued = 0;
    fetchMock.mockReset().mockImplementation(async (url: string) => {
        if (url === TOKEN_URL) {
            tokensIssued += 1;
            return json({ access_token: `token-${tokensIssued}`, expires_in: 3600 });
        }
        const next = speechAnswers.shift();
        if (!next) throw new Error('unexpected call');
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next() : next;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
});

describe('the request', () => {
    it('goes to the pinned EU host with exactly this body', async () => {
        speechAnswers = [json({ results: [said('пръскай')], metadata: { totalBilledDuration: '4s' } })];
        await ask({ hints: ['Блок 1', 'декара'] });

        const [[url, init]] = speechCalls();
        expect(url).toBe(SPEECH_URL);
        expect(init).toMatchObject({
            method: 'POST',
            redirect: 'error',
            headers: {
                Authorization: 'Bearer token-1',
                'x-goog-user-project': 'example-project',
                'Content-Type': 'application/json',
            },
        });
        expect(JSON.parse(init.body)).toEqual({
            config: {
                autoDecodingConfig: {},
                languageCodes: ['bg-BG'],
                model: 'chirp_3',
                features: { enableAutomaticPunctuation: true },
                adaptation: {
                    phraseSets: [{ inlinePhraseSet: { phrases: [{ value: 'Блок 1' }, { value: 'декара' }] } }],
                },
            },
            content: Buffer.from('SOUND').toString('base64'),
        });
    });

    it('leaves the hints out when there are none', async () => {
        speechAnswers = [json({})];
        await ask();
        expect(JSON.parse(speechCalls()[0][1].body).config).not.toHaveProperty('adaptation');
    });

    it('signs its own statement and sends it only to Google', async () => {
        speechAnswers = [json({})];
        await ask();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(TOKEN_URL);
        const assertion = new URLSearchParams(init.body).get('assertion')!;
        const [h, c, s] = assertion.split('.');
        expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, s, 'base64url')).toBe(true);
        const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
        expect(claims).toMatchObject({ aud: TOKEN_URL, scope: 'https://www.googleapis.com/auth/cloud-platform' });
        expect(claims.exp - claims.iat).toBe(3600);
    });
});

describe('the token', () => {
    it('is kept between calls and fetched once for calls made together', async () => {
        speechAnswers = [json({}), json({}), json({})];
        await Promise.all([ask(), ask()]);
        await ask();
        expect(tokensIssued).toBe(1);
    });

    it('is renewed shortly before it expires', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
            speechAnswers = [json({}), json({})];
            await ask();
            jest.setSystemTime(Date.now() + 56 * 60_000);
            await ask();
            expect(tokensIssued).toBe(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it('is refreshed once on a 401, and the call repeated', async () => {
        speechAnswers = [json({}, 401), json({ results: [said('да')], metadata: { totalBilledDuration: '1s' } })];
        await expect(ask()).resolves.toMatchObject({ text: 'да' });
        expect(tokensIssued).toBe(2);
        expect(speechCalls()[1][1].headers.Authorization).toBe('Bearer token-2');
    });

    it('is not refreshed for ever', async () => {
        speechAnswers = [json({}, 401), json({}, 401)];
        expect(await kindOf(ask())).toBe('service');
        expect(speechCalls()).toHaveLength(2);
    });
});

describe('the answer', () => {
    it('joins several results in order and rounds the billed time up', async () => {
        speechAnswers = [
            json({ results: [said(' Блок едно. '), said('Пет литра.')], metadata: { totalBilledDuration: '11.2s' } }),
        ];
        await expect(ask()).resolves.toEqual({ text: 'Блок едно. Пет литра.', uncertain: [], billedSeconds: 12 });
    });

    it('is empty for silence, whichever way silence is written', async () => {
        speechAnswers = [
            json({ metadata: { totalBilledDuration: '3s' } }),
            json({ results: [], metadata: { totalBilledDuration: '3s' } }),
            json({ results: [{ alternatives: [] }, {}], metadata: { totalBilledDuration: '3s' } }),
        ];
        for (let i = 0; i < 3; i += 1) {
            await expect(ask()).resolves.toEqual({ text: '', uncertain: [], billedSeconds: 3 });
        }
    });

    it('returns the text as heard', async () => {
        const heard = 'Купих за 100 лева, 2,5 литра на декар.';
        speechAnswers = [json({ results: [said(heard)], metadata: { totalBilledDuration: '4s' } })];
        await expect(ask()).resolves.toMatchObject({ text: heard });
    });

    it('names doubtful words only when the service rated them', async () => {
        speechAnswers = [
            json({
                results: [said('пет литра Амистар', {
                    confidence: 0.2,
                    words: [
                        { word: 'пет', confidence: 0.95 },
                        // 0 is how Google spells "not rated".
                        { word: 'литра', confidence: 0 },
                        { word: 'Амистар', confidence: 0.3 },
                        { word: 'Амистар', confidence: 0.3 },
                    ],
                })],
            }),
            json({ results: [said('пет литра', { confidence: 0.2, words: [{ word: 'пет' }] })] }),
        ];
        await expect(ask()).resolves.toMatchObject({ uncertain: ['Амистар'] });
        await expect(ask()).resolves.toMatchObject({ uncertain: [] });
    });

    it('says so when the service did not report a billed time', async () => {
        speechAnswers = [json({ results: [said('да')] }), json({ results: [said('да')], metadata: { totalBilledDuration: '-4s' } })];
        await expect(ask()).resolves.toMatchObject({ billedSeconds: null });
        await expect(ask()).resolves.toMatchObject({ billedSeconds: null });
    });

    it.each([
        ['not JSON', () => new Response('<html>')],
        ['not an object', () => json([1])],
        ['results of the wrong shape', () => json({ results: 'x' })],
        ['a transcript that is not text', () => json({ results: [{ alternatives: [{ transcript: 7 }] }] })],
    ])('is a service failure when it is %s', async (_n, answer) => {
        speechAnswers = [answer()];
        expect(await kindOf(ask())).toBe('service');
    });
});

describe('failures', () => {
    it.each([403, 404, 429, 500, 503])('HTTP %i is the service, not the person', async (status) => {
        speechAnswers = [json({ error: { message: 'ECHO пет литра' } }, status)];
        expect(await kindOf(ask())).toBe('service');
        expect(speechCalls()).toHaveLength(1);
    });

    it.each([
        ['Inline audio exceeds duration limit. Please use a GCS URI.', 'too_long'],
        ['Audio data does not appear to be in a supported encoding.', 'bad_audio'],
        // Our own request being wrong must not read as "your recording is wrong".
        ['Invalid phrase set.', 'service'],
    ])('HTTP 400 «%s» is %s', async (message, kind) => {
        speechAnswers = [json({ error: { message } }, 400)];
        expect(await kindOf(ask())).toBe(kind);
    });

    it('never carries what the service said', async () => {
        speechAnswers = [json({ error: { message: 'ECHO пет литра' } }, 500), new Error('ECHO пет литра')];
        for (let i = 0; i < 2; i += 1) {
            const err = (await ask().catch((e) => e)) as SpeechError;
            expect(`${err.message}${err.stack}${JSON.stringify(err)}${String(err.cause)}`).not.toContain('ECHO');
        }
    });

    it('stops when the caller goes away', async () => {
        const gone = new AbortController();
        speechAnswers = [
            () => {
                gone.abort();
                return Promise.reject(new DOMException('x', 'AbortError'));
            },
        ];
        expect(await kindOf(ask({ signal: gone.signal }))).toBe('aborted');
        expect(speechCalls()[0][1].signal.aborted).toBe(true);
    });

    it('stops when the service takes too long', async () => {
        speechAnswers = [() => new Promise((_, reject) => {
            const { signal } = speechCalls()[0][1];
            signal.addEventListener('abort', () => reject(signal.reason));
        })];
        expect(await kindOf(ask({ timeoutMs: 20 }))).toBe('timeout');
    });
});

describe('configuration', () => {
    it.each([
        ['nothing set', undefined],
        ['an empty value', ''],
        ['not JSON', 'nope'],
        ['a key without a project', JSON.stringify({ client_email: 'a@b.invalid', private_key: 'x' })],
        ['a project id that would change the address', JSON.stringify({ project_id: '../x', client_email: 'a@b.invalid', private_key: 'x' })],
    ])('is unavailable with %s, and asks nobody', async (_n, value) => {
        mockEnv.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = value;
        expect(speechConfigured()).toBe(false);
        expect(await kindOf(ask())).toBe('unavailable');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a key that cannot sign is unavailable', async () => {
        mockEnv.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = JSON.stringify({ project_id: 'example-project', client_email: 'a@b.invalid', private_key: 'x' });
        expect(await kindOf(ask())).toBe('unavailable');
    });

    it('is available with a whole key', () => expect(speechConfigured()).toBe(true));
});
