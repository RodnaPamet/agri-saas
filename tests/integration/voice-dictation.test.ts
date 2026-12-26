/**
 * Dictation against the real database (#3901, #3902): the allowance, the farm
 * switch, the person's agreement and the hint list.
 *
 * The speech service is a double. Everything that decides whether a recording
 * may be sent, how much of the allowance it uses and which names go with it is
 * the real code on the real tables, under row-level security.
 */
import { randomUUID } from 'crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const mockTranscribe = jest.fn();
jest.mock('@/lib/speech/google-speech', () => ({ googleSpeech: { transcribe: (i: unknown) => mockTranscribe(i) } }));
jest.mock('@/lib/speech/config', () => ({ speechConfigured: () => true }));
const mockSpeak = jest.fn();
jest.mock('@/lib/speech/google-voice', () => ({ speakText: (...a: unknown[]) => mockSpeak(...a) }));

import { voiceHints } from '@/app-layer/usecases/voice-hints';
import {
    releaseVoiceSeconds,
    reserveSpeech,
    reserveVoiceSeconds,
    settleVoiceSeconds,
    SPEAK_FARM_MONTH_CHARACTERS,
    SPEAK_PERSON_DAY_CHARACTERS,
    VOICE_FARM_MONTH_SECONDS,
    VOICE_PERSON_DAY_SECONDS,
} from '@/app-layer/usecases/voice-allowance';
import { setVoiceSettings, voiceSettings } from '@/app-layer/usecases/voice-settings';
import { speakAnswer } from '@/app-layer/usecases/voice-speech';
import { transcribeVoice } from '@/app-layer/usecases/voice-transcription';
import { SpeechError } from '@/lib/speech/types';
import {
    assertVoiceConsent,
    recordVoiceConsent,
    withdrawVoiceConsent,
} from '@/lib/legal/voice-consent';
import { ALL_MODULES } from '@/lib/modules';
import { encryptField, hashForLookup } from '@/lib/security/encryption';

import { makeRequestContext } from '../helpers/make-context';
import { m4a } from '../helpers/speech-sound';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const FARM_A = `t-voice-a-${SFX}`;
const FARM_B = `t-voice-b-${SFX}`;
const ANA = `u-voice-ana-${SFX}`;
const BOYAN = `u-voice-boyan-${SFX}`;
/** Noon in Sofia in the middle of a month, so no test sits on a boundary. */
const NOON = new Date('2026-07-15T09:00:00Z');

const as = (userId: string, tenantId = FARM_A) =>
    makeRequestContext('OWNER', { userId, tenantId, tenantSlug: tenantId });

/** Seconds already used, written as the settled rows a real day leaves. */
const used = (seconds: number, at: Date, userId = ANA, tenantId = FARM_A) =>
    db.aiUsageEvent.create({
        data: {
            tenantId, userId, task: 'voice-transcribe', model: 'chirp_3', backend: 'google-speech',
            promptTokens: 0, completionTokens: 0, totalTokens: 0, costMicros: 0,
            promptHash: randomUUID(), billedSeconds: seconds, createdAt: at,
        },
    });
const rows = () => db.aiUsageEvent.findMany({ where: { tenantId: { in: [FARM_A, FARM_B] } }, orderBy: { createdAt: 'asc' } });
const refusal = (p: Promise<unknown>) =>
    p.then(() => null, (e: { code: string; status: number; params?: Record<string, unknown> }) => e);

describeFn('dictation, on the database', () => {
    beforeAll(async () => {
        for (const id of [FARM_A, FARM_B]) await db.tenant.create({ data: { id, name: id, slug: id } });
        for (const [id, name] of [[ANA, 'Ана Примерна'], [BOYAN, 'Боян Примерен']]) {
            const email = `${id}@example.test`;
            await db.$executeRawUnsafe(
                `INSERT INTO "User"("id","emailEncrypted","emailHash","nameEncrypted","updatedAt") VALUES ($1,$2,$3,$4,NOW())`,
                id, encryptField(email), hashForLookup(email), encryptField(name),
            );
        }
        await db.tenantMembership.create({ data: { tenantId: FARM_A, userId: ANA, role: 'OWNER', status: 'ACTIVE' } });
        await db.tenantMembership.create({ data: { tenantId: FARM_B, userId: BOYAN, role: 'OWNER', status: 'ACTIVE' } });
    });
    beforeEach(async () => {
        await db.aiUsageEvent.deleteMany({ where: { tenantId: { in: [FARM_A, FARM_B] } } });
        mockTranscribe.mockReset();
    });
    afterAll(async () => {
        await db.aiUsageEvent.deleteMany({ where: { tenantId: { in: [FARM_A, FARM_B] } } });
        await db.$disconnect();
    });

    describe('the allowance', () => {
        it('holds a whole minute before the call and keeps what was billed after it', async () => {
            const id = await reserveVoiceSeconds(as(ANA), NOON);
            expect(await rows()).toMatchObject([
                { tenantId: FARM_A, userId: ANA, task: 'voice-transcribe', billedSeconds: 60, totalTokens: 0 },
            ]);
            await settleVoiceSeconds(as(ANA), id, 12);
            // $0.016 a minute, in millionths of a dollar.
            expect(await rows()).toMatchObject([{ id, billedSeconds: 12, costMicros: 3200 }]);
        });

        it('gives the minute back', async () => {
            await releaseVoiceSeconds(as(ANA), await reserveVoiceSeconds(as(ANA), NOON));
            expect(await rows()).toEqual([]);
        });

        it('lets only one of two requests through when one minute is left', async () => {
            await used(VOICE_PERSON_DAY_SECONDS - 60, NOON);
            const results = await Promise.all([1, 2, 3, 4].map(() => refusal(reserveVoiceSeconds(as(ANA), NOON))));
            expect(results.filter((r) => r === null)).toHaveLength(1);
            expect(results.filter(Boolean).map((r) => r!.code)).toEqual(Array(3).fill('VOICE_LIMIT_REACHED'));
        });

        it('lets only one of two PEOPLE through when the farm has one minute left', async () => {
            await used(VOICE_FARM_MONTH_SECONDS - 60, new Date('2026-07-02T09:00:00Z'), 'somebody-else');
            const results = await Promise.all([ANA, BOYAN].map((u) => refusal(reserveVoiceSeconds(as(u), NOON))));
            expect(results.filter((r) => r === null)).toHaveLength(1);
        });

        it("says when the person's day comes back, on the farm's clock", async () => {
            await used(VOICE_PERSON_DAY_SECONDS, NOON);
            expect(await refusal(reserveVoiceSeconds(as(ANA), NOON))).toMatchObject({
                status: 403,
                code: 'VOICE_LIMIT_REACHED',
                params: { reason: 'person_day', availableAt: '2026-07-15T21:00:00.000Z' },
            });
            // 23:59 in Sofia is still that day; one minute later is not.
            expect(await refusal(reserveVoiceSeconds(as(ANA), new Date('2026-07-15T20:59:00Z')))).not.toBeNull();
            expect(await refusal(reserveVoiceSeconds(as(ANA), new Date('2026-07-15T21:00:00Z')))).toBeNull();
        });

        it("says when the farm's month comes back, over the end of the year", async () => {
            // 1 December 00:30 in Sofia is still November in UTC.
            await used(VOICE_FARM_MONTH_SECONDS, new Date('2026-11-30T22:30:00Z'), 'somebody-else');
            const december = new Date('2026-12-31T21:00:00Z'); // 23:00 in Sofia
            expect(await refusal(reserveVoiceSeconds(as(ANA), december))).toMatchObject({
                params: { reason: 'farm_month', availableAt: '2026-12-31T22:00:00.000Z' },
            });
            expect(await refusal(reserveVoiceSeconds(as(ANA), new Date('2026-12-31T22:00:00Z')))).toBeNull();
        });

        it("counts one person's day over all their farms, and nobody else's", async () => {
            await used(VOICE_PERSON_DAY_SECONDS, NOON, ANA, FARM_B);
            expect(await refusal(reserveVoiceSeconds(as(ANA), NOON))).not.toBeNull();
            expect(await refusal(reserveVoiceSeconds(as(BOYAN), NOON))).toBeNull();
        });

        it("cannot settle or release another farm's row", async () => {
            const id = await reserveVoiceSeconds(as(ANA), NOON);
            await settleVoiceSeconds(as(BOYAN, FARM_B), id, 1);
            await releaseVoiceSeconds(as(BOYAN, FARM_B), id);
            expect(await rows()).toMatchObject([{ id, billedSeconds: 60 }]);
        });
    });

    describe('one recording', () => {
        const ask = (signal = new AbortController().signal) =>
            transcribeVoice(as(ANA), { bytes: m4a(7), signal, farmNames: false });

        it('keeps what was billed, and nothing of what was said', async () => {
            mockTranscribe.mockResolvedValue({ text: 'пръскай Блок едно', uncertain: [], billedSeconds: 8 });
            await expect(ask()).resolves.toMatchObject({ text: 'пръскай Блок едно', billedSeconds: 8 });
            const stored = await rows();
            expect(stored).toMatchObject([{ billedSeconds: 8 }]);
            expect(JSON.stringify(stored)).not.toContain('Блок');
        });

        it.each(['service', 'timeout', 'too_long', 'bad_audio', 'unavailable'] as const)(
            'gives the minute back after «%s»',
            async (kind) => {
                mockTranscribe.mockRejectedValue(new SpeechError(kind));
                expect(await refusal(ask())).not.toBeNull();
                expect(await rows()).toEqual([]);
            },
        );

        it('keeps the length of the recording when the caller leaves after it was sent', async () => {
            const gone = new AbortController();
            mockTranscribe.mockImplementation(async () => {
                gone.abort();
                throw new SpeechError('aborted');
            });
            expect(await refusal(ask(gone.signal))).toMatchObject({ code: 'VOICE_CANCELLED' });
            expect(await rows()).toMatchObject([{ billedSeconds: 7 }]);
        });
    });

    describe('an answer read aloud', () => {
        const speak = (text = 'Имате двеста килограма в Блок Тайна.') => speakAnswer(as(ANA), text, 'kore', new AbortController().signal);

        it('keeps what it cost, and nothing of what was said', async () => {
            mockSpeak.mockResolvedValue(Buffer.from('MP3'));
            await expect(speak()).resolves.toEqual(Buffer.from('MP3'));
            const stored = await rows();
            // $30 for a million characters.
            expect(stored).toMatchObject([{ task: 'voice-speak', costMicros: 36 * 30, billedSeconds: null, totalTokens: 0 }]);
            expect(JSON.stringify(stored)).not.toContain('Тайна');
        });

        it('a failure uses nothing up', async () => {
            mockSpeak.mockRejectedValue(new SpeechError('service', 500));
            expect(await refusal(speak())).toMatchObject({ status: 503, code: 'SPEAK_SERVICE_FAILED' });
            expect(await rows()).toEqual([]);
        });

        it('has an allowance of its own, for the person and for the farm', async () => {
            await reserveSpeech(as(ANA), SPEAK_PERSON_DAY_CHARACTERS - 10, NOON);
            expect(await refusal(reserveSpeech(as(ANA), 11, NOON))).toMatchObject({
                status: 403, code: 'SPEAK_LIMIT_REACHED', params: { reason: 'person_day', availableAt: '2026-07-15T21:00:00.000Z' },
            });
            expect(await refusal(reserveSpeech(as(ANA), 10, NOON))).toBeNull();
            // Dictation is counted apart, both ways.
            expect(await refusal(reserveVoiceSeconds(as(ANA), NOON))).toBeNull();
            await db.aiUsageEvent.updateMany({
                where: { tenantId: FARM_A, task: 'voice-speak' }, data: { userId: 'somebody-else', costMicros: (SPEAK_FARM_MONTH_CHARACTERS * 30) / 2 },
            });
            expect(await refusal(reserveSpeech(as(ANA), 1, NOON))).toMatchObject({ params: { reason: 'farm_month' } });
        });
    });

    describe('the farm switches', () => {
        it('dictation is on and the AI voice off, until somebody changes one of them', async () => {
            expect(await voiceSettings(as(BOYAN, FARM_B))).toEqual({ enabled: true, aiVoice: false, voice: 'sulafat' });
            expect(await setVoiceSettings(as(BOYAN, FARM_B), { aiVoice: true })).toEqual({ enabled: true, aiVoice: true, voice: 'sulafat' });
            // No row means "every module on", so creating one must not mean "none".
            const row = await db.tenantModuleSettings.findUnique({ where: { tenantId: FARM_B } });
            expect(row!.enabledModules).toEqual([...ALL_MODULES]);
            // Another farm is as it was, and the other switch too.
            expect(await voiceSettings(as(ANA))).toEqual({ enabled: true, aiVoice: false, voice: 'sulafat' });
            await setVoiceSettings(as(BOYAN, FARM_B), { voice: 'charon' });
            await setVoiceSettings(as(BOYAN, FARM_B), { enabled: false });
            expect(await voiceSettings(as(BOYAN, FARM_B))).toEqual({ enabled: false, aiVoice: true, voice: 'charon' });
        });

        it('is not for somebody who does not run the farm', async () => {
            const editor = makeRequestContext('EDITOR', { userId: ANA, tenantId: FARM_A });
            expect(await refusal(setVoiceSettings(editor, { aiVoice: true }))).toMatchObject({ status: 403 });
        });
    });

    it('the agreement is stored, and withdrawing it works from the next request', async () => {
        expect(await refusal(assertVoiceConsent(ANA))).toMatchObject({ code: 'VOICE_CONSENT_REQUIRED' });
        const first = await recordVoiceConsent(ANA);
        expect((await recordVoiceConsent(ANA)).consentedAt).toBe(first.consentedAt);
        expect(await refusal(assertVoiceConsent(ANA))).toBeNull();
        await withdrawVoiceConsent(ANA);
        expect(await refusal(assertVoiceConsent(ANA))).toMatchObject({ code: 'VOICE_CONSENT_REQUIRED' });
    });

    describe('the hints', () => {
        beforeAll(async () => {
            const unit = await db.unit.create({ data: { key: `voice-${SFX}`, name: 'Litre', symbol: 'L', measure: 'VOLUME' } });
            const defaultUnitId = unit.id;
            const seed = async (tenantId: string, tag: string) => {
                const block = await db.location.create({ data: { tenantId, name: `Блок ${tag}` } });
                await db.location.create({ data: { tenantId, name: `Изтрит блок ${tag}`, deletedAt: new Date() } });
                await db.parcel.create({ data: { tenantId, locationId: block.id, name: `001-${tag}`, displayName: `Нива ${tag}`, cropType: `Култура ${tag}` } });
                // A bare number helps nobody hear a name.
                await db.parcel.create({ data: { tenantId, locationId: block.id, name: '12345.67.8' } });
                await db.item.create({ data: { tenantId, name: `Препарат ${tag}`, category: 'PESTICIDE', defaultUnitId } });
                await db.item.create({ data: { tenantId, name: `Изтрит препарат ${tag}`, category: 'PESTICIDE', defaultUnitId, deletedAt: new Date() } });
                await db.cropType.create({ data: { tenantId, name: `Сорт ${tag}` } });
            };
            await seed(FARM_A, 'Алфа');
            await seed(FARM_B, 'Бета');
        });

        it("hold this farm's names and the units, and nothing of another farm", async () => {
            const hints = await voiceHints(as(ANA), { farmNames: true });
            expect(hints).toEqual(
                expect.arrayContaining(['Блок Алфа', 'Нива Алфа', 'Препарат Алфа', 'Сорт Алфа', 'Култура Алфа', 'Ана Примерна', 'евро', 'декара', 'литра', 'килограма']),
            );
            const all = hints.join('|');
            expect(all).not.toMatch(/Бета|Боян|Изтрит|12345|@/);
            expect(new Set(hints).size).toBe(hints.length);
        });

        it('hold only the units when the person keeps the farm data to themselves', async () => {
            const hints = await voiceHints(as(ANA), { farmNames: false });
            expect(hints).toContain('декара');
            expect(hints.join('|')).not.toMatch(/Алфа|Ана/);
        });

        it('come in the same order every time', async () => {
            expect(await voiceHints(as(ANA), { farmNames: true })).toEqual(await voiceHints(as(ANA), { farmNames: true }));
        });
    });
});
