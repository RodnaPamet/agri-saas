/**
 * The person's agreement to send their VOICE to the speech service (#3902):
 * `/api/account/voice-consent` and the gate `assertVoiceConsent`.
 */
import { NextRequest } from 'next/server';

type Row = Record<string, unknown> & { voiceConsentAt: Date | null; voiceConsentVersion: string | null };
let row: Row;
const updateMany = jest.fn(async (args: { where: { OR: unknown[] }; data: Partial<Row> }) => {
    // Mirrors the WHERE pinned below; the database evaluates the real one.
    const kept = (args.where.OR[1] as { NOT: { voiceConsentVersion: { in: string[] } } }).NOT.voiceConsentVersion.in;
    if (row.voiceConsentAt === null || !kept.includes(row.voiceConsentVersion ?? '')) row = { ...row, ...args.data } as Row;
    return { count: 1 };
});

jest.mock('@/lib/prisma', () => {
    const client = {
        user: {
            findUnique: jest.fn(async () => ({ ...row })),
            updateMany: (args: never) => updateMany(args),
            update: jest.fn(async (args: { data: Partial<Row> }) => (row = { ...row, ...args.data } as Row)),
        },
        aiConsentEvent: { createMany: jest.fn(async () => ({ count: 0 })) },
        $queryRaw: jest.fn(async () => []),
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(client)),
    };
    return { __esModule: true, prisma: client, default: client };
});
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId: 'u1' })),
}));

import { DELETE, GET, POST } from '@/app/api/account/voice-consent/route';
import { AI_CONSENT_VERSION, withdrawAiConsent } from '@/lib/legal/ai-consent';
import { assertVoiceConsent, VOICE_CONSENT_VERSION } from '@/lib/legal/voice-consent';

const URL = 'http://localhost/api/account/voice-consent';
const ctx = { params: Promise.resolve({}) };
const post = (body: unknown) =>
    POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), ctx);
const agree = () => post({ agree: true, version: VOICE_CONSENT_VERSION });
const gate = () => assertVoiceConsent('u1').then(() => null, (e: { code: string }) => e.code);

beforeEach(() => {
    row = { voiceConsentAt: null, voiceConsentVersion: null };
    updateMany.mockClear();
});

it('refuses until the person agrees, naming the company and the version to show', async () => {
    await expect(assertVoiceConsent('u1')).rejects.toMatchObject({
        status: 403,
        code: 'VOICE_CONSENT_REQUIRED',
        params: { provider: 'Google', currentVersion: VOICE_CONSENT_VERSION },
    });

    const res = await agree();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
        consentedAt: row.voiceConsentAt!.toISOString(),
        version: VOICE_CONSENT_VERSION,
        currentVersion: VOICE_CONSENT_VERSION,
        provider: 'Google',
        required: false,
    });
    expect(await gate()).toBeNull();
});

it('stops at once when the person withdraws', async () => {
    await agree();
    expect(await (await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx)).json()).toMatchObject({ required: true, consentedAt: null });
    expect(await gate()).toBe('VOICE_CONSENT_REQUIRED');
});

it('stops when the person withdraws from AI altogether, and does not come back with it', async () => {
    await agree();
    await withdrawAiConsent('u1', 'web');
    row = { ...row, aiConsentAt: new Date(), aiConsentVersion: AI_CONSENT_VERSION };
    expect(await gate()).toBe('VOICE_CONSENT_REQUIRED');
});

it('does not count an agreement to older words', async () => {
    row = { voiceConsentAt: new Date(), voiceConsentVersion: '2000-01-01' };
    expect(await gate()).toBe('VOICE_CONSENT_REQUIRED');
    expect(await (await GET(new NextRequest(URL), ctx)).json()).toMatchObject({ required: true, consentedAt: null, version: '2000-01-01' });
});

it('the words before the AI voice cover dictation, and not the voice', async () => {
    const voice = () => assertVoiceConsent('u1', 'ai_voice').then(() => null, (e: { code: string }) => e.code);
    const old = await post({ agree: true, version: '2026-12-24' });
    // A phone with those words is not asked again.
    expect(await old.json()).toMatchObject({ required: false, version: '2026-12-24', currentVersion: VOICE_CONSENT_VERSION });
    expect([await gate(), await voice()]).toEqual([null, 'VOICE_CONSENT_REQUIRED']);

    await agree();
    expect([await gate(), await voice()]).toEqual([null, null]);
    // A second phone, with the old words, takes nothing away.
    await post({ agree: true, version: '2026-12-24' });
    expect([row.voiceConsentVersion, await voice()]).toEqual([VOICE_CONSENT_VERSION, null]);
});

it('keeps the first time when the person agrees twice', async () => {
    await agree();
    expect(updateMany.mock.calls[0][0].where).toEqual({
        id: 'u1',
        OR: [{ voiceConsentAt: null }, { NOT: { voiceConsentVersion: { in: [VOICE_CONSENT_VERSION, VOICE_CONSENT_VERSION] } } }],
    });
});

it.each([
    [{ agree: 'yes', version: VOICE_CONSENT_VERSION }, 'VOICE_CONSENT_NOT_GIVEN'],
    [{}, 'VOICE_CONSENT_NOT_GIVEN'],
    [{ agree: true, version: '2000-01-01' }, 'VOICE_CONSENT_VERSION_MISMATCH'],
    // The text consent's version is not this one's.
    [{ agree: true, version: AI_CONSENT_VERSION }, 'VOICE_CONSENT_VERSION_MISMATCH'],
])('writes nothing for %j', async (body, code) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(code);
    expect(updateMany).not.toHaveBeenCalled();
});
