/**
 * «Предположение на ИИ» — the photo-hint usecase (P10.8, OD28).
 *
 * EXECUTES `requestPhotoHint` and `toPhotoHint` with the reader, budget, scan
 * and ledger mocked, and pins the properties the owner ruling names:
 *
 *  - no field of the RESPONSE carries a dose, whichever field the model put it
 *    in (the schema has no treatment slot; this is the second layer);
 *  - an absent or empty answer is reported as `cannot_tell`, never filled in;
 *  - the budget (which carries OD11) is asserted BEFORE the scan and the model,
 *    so an unverified farm costs neither;
 *  - the ledger is written on EVERY model call, parsed or not;
 *  - the photo the model sees is the STRIPPED one, and nothing is stored.
 */
jest.mock('@/app-layer/ai/budget', () => ({ assertAiBudget: jest.fn() }));
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: jest.fn() }));
jest.mock('@/app-layer/ai/cost', () => ({ estimateCostMicros: () => 7 }));
jest.mock('@/app-layer/ai/photo-hint-reader', () => {
    const actual = jest.requireActual('@/app-layer/ai/photo-hint-reader');
    return { ...actual, readPhotoHint: jest.fn(), photoHintReaderAvailable: jest.fn() };
});
jest.mock('@/lib/upload/ingest', () => ({ scanOrRefuse: jest.fn() }));
jest.mock('@/lib/images/strip-metadata', () => ({ stripImageMetadata: jest.fn() }));
jest.mock('@/lib/i18n/request-locale', () => ({ resolveRequestLocale: jest.fn() }));
jest.mock('@/lib/storage', () => ({
    getStorageProvider: () => {
        throw new Error('photo hint must never write to storage');
    },
}));

import { assertAiBudget } from '@/app-layer/ai/budget';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { photoHintReaderAvailable, readPhotoHint, type PhotoHintRead } from '@/app-layer/ai/photo-hint-reader';
import { scanOrRefuse } from '@/lib/upload/ingest';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { codedForbidden } from '@/lib/errors/types';
import { requestPhotoHint, toPhotoHint } from '@/app-layer/usecases/photo-hint';
import { isPrescriptive } from '@/app-layer/ai/safety/prescriptions';
import { makeRequestContext } from '../helpers/make-context';

const budget = assertAiBudget as jest.Mock;
const ledger = recordAiUsage as jest.Mock;
const reader = readPhotoHint as jest.Mock;
const available = photoHintReaderAvailable as jest.Mock;
const scan = scanOrRefuse as jest.Mock;
const strip = stripImageMetadata as jest.Mock;
const locale = resolveRequestLocale as jest.Mock;

/** A JPEG by its magic number — what the sniff reads. */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const STRIPPED = Buffer.from('stripped-bytes');
const USAGE = { model: 'claude-sonnet-4-6', promptTokens: 900, completionTokens: 100, totalTokens: 1000 };

const READ: PhotoHintRead = {
    verdict: 'hint',
    observations: 'Жълти петна по долните листа. Пръскайте с 50 мл/дка фунгицид.',
    possibleCauses: [
        { name: 'Брашнеста мана', likelihood: 'possible' },
        { name: 'Азотен недостиг', likelihood: 'likely' },
    ],
    checks: ['Огледайте долната страна на листата.', 'Колко да сложа от препарата на декар'],
    reasonIfCannotTell: null,
};

beforeEach(() => {
    for (const m of [budget, ledger, reader, available, scan, strip, locale]) m.mockReset();
    available.mockReturnValue(true);
    budget.mockResolvedValue({});
    scan.mockResolvedValue('CLEAN');
    strip.mockResolvedValue({ bytes: STRIPPED, stripped: true });
    locale.mockReturnValue('bg');
    reader.mockResolvedValue({ read: READ, usage: USAGE });
});

describe('toPhotoHint — the dose filter', () => {
    it('drops a dose wherever the model put it, and counts what went', () => {
        const hint = toPhotoHint(READ, 'bg');
        const all = [hint.observations, ...hint.checks, ...hint.possibleCauses.map((c) => c.name)].join(' ');
        expect(all).not.toMatch(/мл\/дка/);
        expect(all).not.toMatch(/Колко да сложа/);
        expect(hint.observations).toBe('Жълти петна по долните листа.');
        expect(hint.checks).toEqual(['Огледайте долната страна на листата.']);
        expect(hint.withheld).toBe(2);
        // Control: the filter is not simply emptying everything.
        expect(hint.possibleCauses).toHaveLength(2);
        expect(hint.verdict).toBe('hint');
    });

    it('recognises an English rate as prescriptive, and plain advice as not', () => {
        expect(isPrescriptive('Apply 2 l/ha of fungicide.')).toBe(true);
        expect(isPrescriptive('Compare with a healthy plant nearby.')).toBe(false);
    });

    it('reports an absent answer as cannot_tell and invents nothing', () => {
        expect(toPhotoHint(null, 'en')).toEqual({
            verdict: 'cannot_tell',
            observations: '',
            possibleCauses: [],
            checks: [],
            reasonIfCannotTell: null,
            locale: 'en',
            withheld: 0,
        });
    });

    it('downgrades a "hint" whose every cause was withheld — no confident heading over nothing', () => {
        const hint = toPhotoHint(
            { ...READ, possibleCauses: [{ name: 'Смес от хербицид и фунгицид', likelihood: 'likely' }] },
            'bg',
        );
        expect(hint.verdict).toBe('cannot_tell');
        expect(hint.possibleCauses).toEqual([]);
    });

    it('does not show causes beside a cannot_tell the model contradicted itself on', () => {
        const hint = toPhotoHint(
            { ...READ, verdict: 'cannot_tell', reasonIfCannotTell: 'Снимайте по-отблизо.' },
            'bg',
        );
        expect(hint.possibleCauses).toEqual([]);
        expect(hint.reasonIfCannotTell).toBe('Снимайте по-отблизо.');
    });
});

describe('requestPhotoHint', () => {
    const ctx = makeRequestContext('EDITOR');

    it('scans the ORIGINAL bytes, sends the STRIPPED ones in the caller\'s language, and records the spend', async () => {
        const hint = await requestPhotoHint(ctx, { bytes: JPEG });

        expect(scan).toHaveBeenCalledWith(JPEG, expect.objectContaining({ exposure: 'private' }));
        expect(strip).toHaveBeenCalledWith(JPEG, 'image/jpeg', expect.objectContaining({ maxDimension: 1568, refuseMultiPage: true }));
        expect(reader).toHaveBeenCalledWith({ bytes: STRIPPED, mimeType: 'image/jpeg' }, { locale: 'bg' });
        expect(ledger).toHaveBeenCalledWith(
            ctx,
            expect.objectContaining({ task: 'photo-hint', totalTokens: 1000, costMicros: 7 }),
        );
        // The ledger's correlation key is NOT derived from the photo.
        const { promptHash } = ledger.mock.calls[0][1];
        expect(promptHash).not.toContain(JPEG.toString('hex').slice(0, 16));
        expect(hint.locale).toBe('bg');
        expect(hint.withheld).toBe(2);
    });

    it('asserts the budget BEFORE the scan and the model — an unverified farm costs neither', async () => {
        budget.mockRejectedValue(codedForbidden('AI_BUDGET_REQUIRES_VERIFIED_FARM', 'x'));
        await expect(requestPhotoHint(ctx, { bytes: JPEG })).rejects.toMatchObject({
            code: 'AI_BUDGET_REQUIRES_VERIFIED_FARM',
        });
        expect(scan).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
        expect(ledger).not.toHaveBeenCalled();
    });

    it('says the backend is missing with a code, before spending anything', async () => {
        available.mockReturnValue(false);
        await expect(requestPhotoHint(ctx, { bytes: JPEG })).rejects.toMatchObject({
            code: 'PHOTO_HINT_UNAVAILABLE',
            status: 503,
        });
        expect(budget).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
    });

    it('refuses what the bytes ARE, not what they claim, before the budget', async () => {
        await expect(requestPhotoHint(ctx, { bytes: Buffer.from('%PDF-1.7 not a photo') })).rejects.toMatchObject({
            code: 'FILE_TYPE_NOT_ALLOWED',
        });
        await expect(requestPhotoHint(ctx, { bytes: Buffer.alloc(0) })).rejects.toMatchObject({ code: 'FILE_EMPTY' });
        expect(budget).not.toHaveBeenCalled();
    });

    it('records the spend even when the answer could not be parsed, and answers cannot_tell', async () => {
        reader.mockResolvedValue({ read: null, usage: USAGE });
        const hint = await requestPhotoHint(ctx, { bytes: JPEG });
        expect(ledger).toHaveBeenCalledTimes(1);
        expect(hint.verdict).toBe('cannot_tell');
        expect(hint.possibleCauses).toEqual([]);
    });
});
