/**
 * `/api/t/{slug}/assistant/transcribe` (#3901): every gate in front of the
 * speech service, every refusal a phone acts on, and the promise that the
 * sound, the words and the names are written nowhere.
 *
 * `fetch` is the double, so the real Google client runs: what is searched for
 * leaks is what that client really had in its hands.
 */
import { generateKeyPairSync } from 'crypto';

import { NextRequest } from 'next/server';
import pino from 'pino';

const mockFlag = jest.fn<Promise<void>, [string, string]>();
const mockAiConsent = jest.fn();
const mockVoiceConsent = jest.fn();
const mockTier = jest.fn();
const mockBudget = jest.fn();
const mockFarmSwitch = jest.fn();
let mockAiVoice = false;
const mockHints = jest.fn();
const mockReserve = jest.fn();
const mockSettle = jest.fn();
const mockRelease = jest.fn();
const mockCtx: Record<string, unknown> = {};

// Read when asked and not at import, so a test can take the key away.
jest.mock('@/env', () => ({
    env: new Proxy(jest.requireActual('@/env').env, {
        get: (t, k) => (k === 'SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY' ? process.env[k] : Reflect.get(t, k)),
    }),
}));
jest.mock('@/app-layer/context', () => ({ getTenantCtx: jest.fn(async () => mockCtx) }));
let mockOperatorsAllowed = false;
jest.mock('@/lib/feature-flags', () => ({
    assertFeatureEnabled: (k: string, u: string) => mockFlag(k, u),
    isFeatureEnabled: async () => mockOperatorsAllowed,
}));
jest.mock('@/lib/legal/ai-consent', () => ({ assertAiConsent: (u: string) => mockAiConsent(u) }));
jest.mock('@/lib/legal/voice-consent', () => ({ assertVoiceConsent: (u: string) => mockVoiceConsent(u) }));
jest.mock('@/lib/billing/entitlements', () => ({ assertAiTierAllowed: (...a: unknown[]) => mockTier(...a) }));
jest.mock('@/app-layer/ai/budget', () => ({ assertAiBudget: (...a: unknown[]) => mockBudget(...a) }));
jest.mock('@/app-layer/usecases/voice-settings', () => ({
    voiceSettings: async () => ({ enabled: await mockFarmSwitch(), aiVoice: mockAiVoice }),
}));
jest.mock('@/app-layer/usecases/voice-hints', () => ({ voiceHints: (...a: unknown[]) => mockHints(...a) }));
jest.mock('@/app-layer/usecases/voice-allowance', () => ({
    reserveVoiceSeconds: (...a: unknown[]) => mockReserve(...a),
    settleVoiceSeconds: (...a: unknown[]) => mockSettle(...a),
    releaseVoiceSeconds: (...a: unknown[]) => mockRelease(...a),
}));

import { GET, POST } from '@/app/api/t/[tenantSlug]/assistant/transcribe/route';
import { codedForbidden, codedNotFound } from '@/lib/errors/types';
import { pinoInstance } from '@/lib/observability/logger';
import { resetGoogleTokenCache } from '@/lib/speech/google-token';

import { makeRequestContext } from '../../helpers/make-context';
import { m4a, wav, webm } from '../../helpers/speech-sound';

const SAID = 'пръскай Блок Тайна с два литра';
const HINT = 'Блок Тайна';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = JSON.stringify({
    type: 'service_account',
    project_id: 'example-project',
    client_email: 'speech@example-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

const URL_ = 'http://localhost/api/t/farm/assistant/transcribe';
const args = { params: Promise.resolve({ tenantSlug: 'farm' }) };
const request = (body: Uint8Array | ReadableStream | null, init: Record<string, unknown> = {}) =>
    new NextRequest(URL_, {
        method: 'POST',
        body: body as BodyInit | null,
        headers: { 'content-type': 'audio/mp4', 'accept-language': 'bg' },
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
        ...init,
    } as never);
async function post(body: Uint8Array | ReadableStream | null = m4a(7), init: Record<string, unknown> = {}) {
    const res = await POST(request(body, init), args);
    return { res, status: res.status, body: await res.json() };
}

const recognised = (transcript: string | null, billed = '8s') =>
    Response.json({
        results: transcript === null ? [] : [{ alternatives: [{ transcript }] }],
        metadata: { totalBilledDuration: billed },
    });
let google: () => Response | Promise<Response>;
const fetchMock = jest.fn(async (url: string | URL, init?: RequestInit) => {
    void init;
    return String(url).includes('oauth2')
        ? Response.json({ access_token: 'token-one', expires_in: 3600 })
        : google();
});
const recognitions = () => fetchMock.mock.calls.filter(([u]) => !String(u).includes('oauth2'));

let printed: string[];
let spies: jest.SpyInstance[];
const realFetch = global.fetch;

beforeEach(() => {
    jest.clearAllMocks();
    resetGoogleTokenCache();
    process.env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY = KEY;
    global.fetch = fetchMock as never;
    google = () => recognised(SAID);
    for (const k of Object.keys(mockCtx)) delete mockCtx[k];
    Object.assign(mockCtx, makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' }));
    mockFlag.mockResolvedValue(undefined);
    mockAiConsent.mockResolvedValue({ extraData: true });
    mockVoiceConsent.mockResolvedValue(undefined);
    mockTier.mockResolvedValue(undefined);
    mockBudget.mockResolvedValue(undefined);
    mockFarmSwitch.mockResolvedValue(true);
    mockHints.mockResolvedValue([HINT]);
    mockReserve.mockResolvedValue('reservation-1');
    mockSettle.mockResolvedValue(undefined);
    mockRelease.mockResolvedValue(undefined);

    printed = [];
    const keep = (chunk: unknown) => {
        printed.push(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : JSON.stringify(chunk));
        return true;
    };
    // The logger's own stream: where it leads depends on how jest was started,
    // and spying on stdout alone saw nothing when run in parallel.
    const logStream = (pinoInstance as unknown as Record<symbol, { write: (line: string) => void }>)[pino.symbols.streamSym as symbol];
    spies = [
        jest.spyOn(logStream, 'write').mockImplementation(keep as never),
        jest.spyOn(process.stdout, 'write').mockImplementation(keep as never),
        jest.spyOn(process.stderr, 'write').mockImplementation(keep as never),
        ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
            jest.spyOn(console, m).mockImplementation((...a) => void a.forEach(keep)),
        ),
    ];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));
afterAll(() => {
    global.fetch = realFetch;
    delete process.env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY;
});

describe('the text comes back', () => {
    it('as heard, with the billed seconds, and is cached nowhere', async () => {
        const { res, status, body } = await post();
        expect(status).toBe(200);
        expect(body).toEqual({ text: SAID, heard: true, message: null, uncertain: [], billedSeconds: 8 });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(mockSettle).toHaveBeenCalledWith(expect.anything(), 'reservation-1', 8);
        expect(mockRelease).not.toHaveBeenCalled();
    });

    it('and silence is an answer, not an error', async () => {
        google = () => recognised(null, '3s');
        const { status, body } = await post();
        expect(status).toBe(200);
        expect(body).toMatchObject({ text: '', heard: false, message: 'Не ви чух. Кажете го пак.' });
        expect(mockSettle).toHaveBeenCalledWith(expect.anything(), 'reservation-1', 3);
    });

    it('even when the ledger could not be written afterwards', async () => {
        mockSettle.mockRejectedValue(new Error('database away'));
        expect((await post()).body.text).toBe(SAID);
    });

    it('passes on whether the farm data may go along', async () => {
        mockAiConsent.mockResolvedValue({ extraData: false });
        await post();
        expect(mockHints).toHaveBeenCalledWith(expect.anything(), { farmNames: false });
    });
});

describe('nothing is sent when', () => {
    afterEach(() => {
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockReserve).not.toHaveBeenCalled();
    });
    const refused = async (status: number, code: string, body?: Uint8Array | ReadableStream | null) => {
        const r = await post(body);
        expect({ status: r.status, code: r.body.error.code }).toEqual({ status, code });
        // Bulgarian, and a sentence: the code alone is what a missing entry gives.
        expect(r.body.error.message).toMatch(/[а-я].*\.$/i);
        return r.body.error;
    };

    it.each(['assistant.enabled', 'assistant.voice'])('%s is off', async (flag) => {
        mockFlag.mockImplementation(async (k) => {
            if (k === flag) throw codedNotFound('FEATURE_DISABLED', 'Not found');
        });
        expect((await post()).status).toBe(404);
        expect((await GET(new NextRequest(URL_), args)).status).toBe(404);
    });
    it('the farm has it turned off', async () => {
        mockFarmSwitch.mockResolvedValue(false);
        await refused(403, 'VOICE_DISABLED_FOR_FARM');
    });
    it('the person never agreed to the assistant', async () => {
        mockAiConsent.mockRejectedValue(codedForbidden('AI_CONSENT_REQUIRED', 'x', { provider: 'p' }));
        await refused(403, 'AI_CONSENT_REQUIRED');
    });
    it('the person has not agreed to dictation, or has withdrawn it', async () => {
        mockVoiceConsent.mockRejectedValue(codedForbidden('VOICE_CONSENT_REQUIRED', 'x', { provider: 'Google' }));
        await refused(403, 'VOICE_CONSENT_REQUIRED');
    });
    it('the farm may not use the assistant on its plan', async () => {
        mockTier.mockRejectedValue(codedForbidden('AI_TIER_NOT_ALLOWED', 'x'));
        expect((await post()).status).toBe(403);
    });
    it('the farm has spent its AI budget', async () => {
        mockBudget.mockRejectedValue(codedForbidden('AI_BUDGET_EXCEEDED', 'x'));
        expect((await post()).status).toBe(403);
    });
    it('an API key asks, with no person to speak', async () => {
        mockCtx.apiKeyId = 'key-1';
        expect((await post()).body.error.code).toBe('API_KEY_FAMILY_NOT_ENABLED');
    });
    it('no key is set on this installation', async () => {
        delete process.env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY;
        await refused(503, 'VOICE_UNAVAILABLE');
    });
    it('the body is empty', async () => {
        await refused(400, 'FILE_EMPTY', new Uint8Array());
    });
    it('the body is over 1 MB', async () => {
        expect(await refused(413, 'VOICE_TOO_LARGE', new Uint8Array(1024 * 1024 + 1))).toMatchObject({
            params: { limitBytes: 1024 * 1024 },
        });
    });
    it('the body is over 1 MB and declares less', async () => {
        let sent = 0;
        const endless = new ReadableStream({
            pull(c) {
                sent += 64 * 1024;
                c.enqueue(new Uint8Array(64 * 1024));
            },
        });
        const r = await post(endless, { headers: { 'content-length': '100', 'content-type': 'audio/mp4' } });
        expect(r.body.error.code).toBe('VOICE_TOO_LARGE');
        // Stopped at the limit, not after reading whatever was offered.
        expect(sent).toBeLessThanOrEqual(1024 * 1024 + 2 * 64 * 1024);
    });
    it('the bytes are not sound, whatever the header says', async () => {
        await refused(415, 'VOICE_FORMAT_NOT_SUPPORTED', new TextEncoder().encode('%PDF-1.7 not a recording'));
    });
    it('the recording says it is longer than a minute', async () => {
        const error = await refused(400, 'VOICE_TOO_LONG', m4a(75));
        expect(error.message).toContain('60');
    });
    it('the farm rows for the hints could not be read', async () => {
        mockHints.mockRejectedValue(new Error('database away'));
        expect((await post()).status).toBe(500);
    });
});

describe('the allowance', () => {
    it('used up is said with the day it comes back, and nothing is sent', async () => {
        mockReserve.mockRejectedValue(
            codedForbidden('VOICE_LIMIT_REACHED', 'x', { reason: 'person_day', availableAt: '2026-07-15T21:00:00.000Z' }),
        );
        const { status, body } = await post();
        expect(status).toBe(403);
        expect(body.error).toMatchObject({
            code: 'VOICE_LIMIT_REACHED',
            message: 'Използвахте диктуването си за днес. Пак от утре.',
            params: { reason: 'person_day', availableAt: '2026-07-15T21:00:00.000Z' },
        });
        expect(recognitions()).toHaveLength(0);
    });

    it('of unknown length: more than a minute billed is refused, and counted', async () => {
        google = () => recognised(SAID, '95s');
        const { status, body } = await post(webm());
        expect({ status, code: body.error.code }).toEqual({ status: 400, code: 'VOICE_TOO_LONG' });
        expect(mockSettle).toHaveBeenCalledWith(expect.anything(), 'reservation-1', 95);
    });

    it('takes the length of the recording when the service does not say what it billed', async () => {
        google = () => Response.json({ results: [{ alternatives: [{ transcript: SAID }] }] });
        expect((await post(wav(4))).body.billedSeconds).toBe(4);
        google = () => Response.json({ results: [{ alternatives: [{ transcript: SAID }] }] });
        expect((await post(webm())).body.billedSeconds).toBe(60);
    });
});

describe('when the service fails', () => {
    it.each([
        ['is down', () => new Response(`echo ${SAID}`, { status: 500 })],
        ['has too many requests', () => new Response(`echo ${SAID}`, { status: 429 })],
        ['answers with something else', () => new Response(`echo ${SAID}`, { status: 200 })],
        ['cannot be reached', () => Promise.reject(new TypeError(`fetch failed ${SAID}`))],
    ])('it %s: our fault in the sentence, and the minute goes back', async (_n, answer) => {
        google = answer as never;
        const { status, body } = await post();
        expect({ status, code: body.error.code }).toEqual({ status: 503, code: 'VOICE_SERVICE_FAILED' });
        expect(body.error.message).toContain('Проблемът не е във вас.');
        expect(mockRelease).toHaveBeenCalledWith(expect.anything(), 'reservation-1');
        expect(mockSettle).not.toHaveBeenCalled();
    });

    it('stops the call when the caller goes away', async () => {
        const gone = new AbortController();
        fetchMock.mockImplementationOnce(async () => Response.json({ access_token: 'token-one', expires_in: 3600 }) as never);
        fetchMock.mockImplementationOnce((_u, init) =>
            new Promise((_r, reject) => {
                init!.signal!.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')));
                setTimeout(() => gone.abort(), 5);
            }) as never,
        );
        const { status, body } = await post(m4a(7), { signal: gone.signal });
        expect({ status, code: body.error.code }).toEqual({ status: 499, code: 'VOICE_CANCELLED' });
        expect(mockSettle).toHaveBeenCalledWith(expect.anything(), 'reservation-1', 7);
    });
});

describe('nothing of it is written down', () => {
    const sound = m4a(7);
    const base64 = Buffer.from(sound).toString('base64');

    it.each([
        ['success', () => recognised(SAID)],
        ['a refusal that repeats the input', () => new Response(JSON.stringify({ error: { message: `${SAID} ${HINT} ${base64}` } }), { status: 400 })],
        ['a failure that repeats the input', () => new Response(`${SAID} ${HINT} ${base64}`, { status: 500 })],
        ['an exception that repeats the input', () => Promise.reject(new Error(`${SAID} ${HINT} ${base64}`))],
    ])('on %s', async (_n, answer) => {
        google = answer as never;
        const { status, body } = await post(sound);
        const out = printed.join('\n');
        // The log line is there, so an empty output is not what passes this.
        expect(out).toContain('voice.transcribe');
        for (const secret of [SAID, HINT, base64.slice(0, 24), 'token-one', 'PRIVATE KEY']) {
            expect(out).not.toContain(secret);
            if (status !== 200) expect(JSON.stringify(body)).not.toContain(secret);
        }
        // Nor handed to the one thing that writes a row.
        const stored = JSON.stringify([...mockReserve.mock.calls, ...mockSettle.mock.calls, ...mockRelease.mock.calls]);
        expect(stored).not.toMatch(/Тайна|ftyp/);
    });
});

describe('who may ask', () => {
    it('is not a mechanisator, until the owner opens the assistant to them', async () => {
        const role = mockCtx.role;
        mockCtx.role = 'MECHANISATOR';
        try {
            const { status, body } = await post();
            expect([status, body.error.code]).toEqual([403, 'OPERATOR_SCOPE']);
            expect(fetchMock).not.toHaveBeenCalled();
            mockOperatorsAllowed = true;
            expect((await post()).status).toBe(200);
        } finally {
            mockOperatorsAllowed = false;
            mockCtx.role = role;
        }
    });
});

describe('before the microphone is offered', () => {
    const ask = async () => (await GET(new NextRequest(URL_), args)).json();
    const limits = { maxSeconds: 60, maxBytes: 1024 * 1024 };

    it('says it is there', async () => {
        expect(await ask()).toEqual({ available: true, reason: null, speaks: false, limits });
        // The two switches are apart: a farm may listen, speak, or both.
        mockAiVoice = true;
        expect(await ask()).toEqual({ available: true, reason: null, speaks: true, limits });
        mockAiVoice = false;
    });
    it('says the farm has it off', async () => {
        mockFarmSwitch.mockResolvedValue(false);
        expect(await ask()).toEqual({ available: false, reason: 'farm_off', speaks: false, limits });
    });
    it('says this installation has none', async () => {
        delete process.env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY;
        expect(await ask()).toEqual({ available: false, reason: 'not_configured', speaks: false, limits });
    });
});
