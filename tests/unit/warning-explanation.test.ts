/**
 * «Обясни» (#3773): what leaves the server, and what is allowed back.
 */
jest.mock('@/app-layer/ai/routing', () => ({ completeWithRouting: jest.fn() }));
jest.mock('@/lib/i18n/request-locale', () => ({ resolveRequestLocale: () => 'bg' }));
const db = {
    location: { findFirst: jest.fn() },
    parcel: { findMany: jest.fn() },
    weatherObservation: { findMany: jest.fn() },
};
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (d: typeof db) => unknown) => fn(db),
}));

import { completeWithRouting } from '@/app-layer/ai/routing';
import { requestWarningExplanation } from '@/app-layer/usecases/warning-explanation';
import { codedForbidden } from '@/lib/errors/types';
import { makeRequestContext } from '../helpers/make-context';

const model = completeWithRouting as jest.Mock;
const ctx = makeRequestContext('ADMIN');
const GOOD = {
    explanation: 'Вятърът е силен и препаратът ще се отнесе.',
    factors: ['Вятър 28 км/ч'],
    confidence: 'high',
};

function weather(days: number, over: Record<string, unknown> = {}) {
    return Array.from({ length: days }, (_, i) => ({
        obsDate: new Date(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10)),
        windMaxKmh: 28,
        precipMm: 0,
        tempMeanC: 18,
        humidityMean: 50,
        hourlyJson: null,
        utcOffsetSeconds: 0,
        ...over,
    }));
}
const sent = (call = 0): string =>
    model.mock.calls[call][2].messages.map((m: { content: string }) => m.content).join('\n');

beforeEach(() => {
    model.mockReset().mockResolvedValue({ text: '', parsed: GOOD });
    db.location.findFirst.mockReset().mockResolvedValue({ id: 'loc1', name: 'Голямата нива' });
    db.parcel.findMany.mockReset().mockResolvedValue([{ cropType: 'Пшеница', name: 'Парцел 7', cadastralId: '00000.1.2' }]);
    db.weatherObservation.findMany.mockReset().mockResolvedValue(weather(14));
});

describe('what is sent', () => {
    it('is the crop, ten days of weather and the warning — not the name or the place', async () => {
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).resolves.toEqual({
            kind: 'SPRAY_WINDOW',
            ...GOOD,
        });
        const prompt = model.mock.calls[0][2].messages[1].content as string;
        expect(prompt).toContain('Пшеница');
        expect(prompt).toContain('strongest wind 28 km/h');
        expect(prompt.match(/mean temperature/g)).toHaveLength(10);
        for (const secret of ['Голямата нива', 'Парцел 7', '00000.1.2', 'loc1', ctx.userId, ctx.tenantId]) {
            expect(sent()).not.toContain(secret);
        }
    });

    it('does not send a warning the block does not have', async () => {
        await expect(requestWarningExplanation(ctx, 'loc1', 'DISEASE_RISK')).rejects.toMatchObject({
            code: 'WARNING_NOT_ACTIVE',
            status: 409,
        });
        db.weatherObservation.findMany.mockResolvedValue([]);
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).rejects.toMatchObject({
            code: 'WARNING_NOT_ACTIVE',
        });
        db.location.findFirst.mockResolvedValue(null);
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).rejects.toMatchObject({
            code: 'LOCATION_NOT_FOUND',
        });
        expect(model).not.toHaveBeenCalled();
    });

    it('is nothing at all for an API key', async () => {
        await expect(
            requestWarningExplanation({ ...ctx, apiKeyId: 'key1', apiKeyScopes: ['*'] }, 'loc1', 'SPRAY_WINDOW'),
        ).rejects.toMatchObject({ code: 'API_KEY_FAMILY_NOT_ENABLED', status: 403 });
        expect(model).not.toHaveBeenCalled();
    });

    it('explains a high disease risk', async () => {
        db.weatherObservation.findMany.mockResolvedValue(weather(6, { windMaxKmh: 5, precipMm: 8, humidityMean: 92 }));
        await requestWarningExplanation(ctx, 'loc1', 'DISEASE_RISK');
        expect(sent()).toContain('High risk of leaf disease');
    });
});

describe('what is allowed back', () => {
    it('drops a sentence or a factor that states a dose', async () => {
        model.mockResolvedValue({
            text: '',
            parsed: { ...GOOD, explanation: `${GOOD.explanation} Използвайте доза 2 л/дка.`, factors: ['Доза 2 л/дка', 'Вятър 28 км/ч'] },
        });
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).resolves.toMatchObject(GOOD);
    });

    it('asks once more, in different words, after an unfit answer', async () => {
        model.mockResolvedValueOnce({ text: 'не е JSON' }).mockResolvedValueOnce({ text: '```json\n' + JSON.stringify(GOOD) + '\n```' });
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).resolves.toMatchObject(GOOD);
        // The same words would be answered from the cache with the same bad answer.
        expect(sent(1)).not.toBe(sent(0));
    });

    it('refuses Russian, and gives up after the second time', async () => {
        model.mockResolvedValue({ text: '', parsed: { ...GOOD, explanation: 'Сегодня сильный ветер, это опасно.' } });
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).rejects.toMatchObject({
            code: 'WARNING_EXPLANATION_UNAVAILABLE',
            status: 503,
        });
        expect(model).toHaveBeenCalledTimes(2);
    });
});

describe('when the provider fails', () => {
    it('says so with a code, and passes our own refusals through', async () => {
        model.mockRejectedValue(new Error('socket hang up'));
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).rejects.toMatchObject({
            code: 'WARNING_EXPLANATION_UNAVAILABLE',
        });
        model.mockRejectedValue(codedForbidden('AI_BUDGET_EXHAUSTED', 'No budget left.'));
        await expect(requestWarningExplanation(ctx, 'loc1', 'SPRAY_WINDOW')).rejects.toMatchObject({
            code: 'AI_BUDGET_EXHAUSTED',
        });
    });
});
