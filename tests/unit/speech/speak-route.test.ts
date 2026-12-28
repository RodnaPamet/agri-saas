/** `/api/t/{slug}/assistant/speak`: every gate in front of the AI voice, and the sound. */
import { NextRequest } from 'next/server';

const mockFlag = jest.fn();
const mockAiConsent = jest.fn();
const mockVoiceConsent = jest.fn();
const mockSpeak = jest.fn();
const mockCtx: Record<string, unknown> = {};
let mockConfigured = true;
let mockAiVoice = true;

jest.mock('@/app-layer/context', () => ({ getTenantCtx: jest.fn(async () => mockCtx) }));
jest.mock('@/lib/feature-flags', () => ({
    assertFeatureEnabled: (...a: unknown[]) => mockFlag(...a),
    isFeatureEnabled: async () => false,
}));
jest.mock('@/lib/legal/ai-consent', () => ({ assertAiConsent: (...a: unknown[]) => mockAiConsent(...a) }));
jest.mock('@/lib/legal/voice-consent', () => ({ assertVoiceConsent: (...a: unknown[]) => mockVoiceConsent(...a) }));
jest.mock('@/lib/billing/entitlements', () => ({ assertAiTierAllowed: async () => undefined }));
jest.mock('@/app-layer/ai/budget', () => ({ assertAiBudget: async () => undefined }));
jest.mock('@/lib/speech/config', () => ({ speechConfigured: () => mockConfigured }));
jest.mock('@/app-layer/usecases/voice-settings', () => ({ voiceSettings: async () => ({ enabled: false, aiVoice: mockAiVoice, voice: 'charon' }) }));
jest.mock('@/app-layer/usecases/voice-speech', () => ({
    ...jest.requireActual('@/app-layer/usecases/voice-speech'),
    speakAnswer: (...a: unknown[]) => mockSpeak(...a),
}));

import { POST } from '@/app/api/t/[tenantSlug]/assistant/speak/route';
import { codedForbidden, codedNotFound } from '@/lib/errors/types';

import { makeRequestContext } from '../../helpers/make-context';

const post = (body: unknown = { text: ' Имате двеста килограма. ' }) =>
    POST(
        new NextRequest('http://localhost/api/t/farm/assistant/speak', { method: 'POST', body: JSON.stringify(body) }),
        { params: Promise.resolve({ tenantSlug: 'farm' }) },
    );

beforeEach(() => {
    jest.clearAllMocks();
    mockConfigured = true;
    mockAiVoice = true;
    for (const k of Object.keys(mockCtx)) delete mockCtx[k];
    Object.assign(mockCtx, makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' }));
    mockFlag.mockResolvedValue(undefined);
    mockAiConsent.mockResolvedValue({ extraData: true });
    mockVoiceConsent.mockResolvedValue(undefined);
    mockSpeak.mockResolvedValue(Buffer.from('MP3'));
});

it('answers the sound, which nobody may store', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('MP3');
    // In the voice the farm chose.
    expect(mockSpeak.mock.calls[0].slice(1, 3)).toEqual(['Имате двеста килограма.', 'charon']);
    expect(mockVoiceConsent).toHaveBeenCalledWith('u1', 'ai_voice');
});

it.each([
    ['the flag is off', () => mockFlag.mockRejectedValue(codedNotFound('NOT_FOUND', 'x')), 404, 'NOT_FOUND'],
    ['it is not set up', () => { mockConfigured = false; }, 503, 'SPEAK_UNAVAILABLE'],
    ['the farm has it off', () => { mockAiVoice = false; }, 403, 'SPEAK_DISABLED_FOR_FARM'],
    ['no agreement to AI', () => mockAiConsent.mockRejectedValue(codedForbidden('AI_CONSENT_REQUIRED', 'x')), 403, 'AI_CONSENT_REQUIRED'],
    ['no agreement to the voice', () => mockVoiceConsent.mockRejectedValue(codedForbidden('VOICE_CONSENT_REQUIRED', 'x')), 403, 'VOICE_CONSENT_REQUIRED'],
    ['a key', () => { mockCtx.apiKeyId = 'k1'; }, 403, 'API_KEY_FAMILY_NOT_ENABLED'],
])('sends nothing when %s', async (_why, arrange, status, code) => {
    (arrange as () => void)();
    const res = await post();
    expect([res.status, (await res.json()).error.code]).toEqual([status, code]);
    expect(mockSpeak).not.toHaveBeenCalled();
});

it('takes one part of an answer, and nothing else', async () => {
    for (const bad of [{ text: '' }, { text: 'а'.repeat(2001) }, { text: 'а', voice: 'other' }, {}]) {
        expect((await post(bad)).status).toBe(400);
    }
    expect(mockSpeak).not.toHaveBeenCalled();
    expect((await post({ text: 'а'.repeat(2000) })).status).toBe(200);
});

it('a mechanisator is refused until the owner opens the assistant to them', async () => {
    mockCtx.role = 'MECHANISATOR';
    const res = await post({ text: 'а' });
    expect([res.status, (await res.json()).error.code]).toEqual([403, 'OPERATOR_SCOPE']);
    expect(mockSpeak).not.toHaveBeenCalled();
});
