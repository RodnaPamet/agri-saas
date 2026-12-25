/**
 * What Agrent's own staff write, from a sentence (#3891): events, promotions,
 * advertisers, the prices of a day.
 *
 * What is held: only the platform farm has these forms. Another farm is not
 * told of them, and asking anyway reads nothing. The reads they use answer
 * for the whole of Agrent and leave the question of who is asking to the
 * caller, so the refusal has to come before them.
 */
const env: { PLATFORM_TENANT_SLUG?: string } = {};
jest.mock('@/env', () => ({
    env: new Proxy({}, {
        get: (_, key) => (key === 'PLATFORM_TENANT_SLUG'
            ? env.PLATFORM_TENANT_SLUG
            : (jest.requireActual('@/env') as { env: Record<string | symbol, unknown> }).env[key]),
    }),
}));
const mocks = {
    listAgriEventsForConsole: jest.fn<Promise<unknown>, unknown[]>(),
    listAllPromotions: jest.fn<Promise<unknown>, unknown[]>(),
    listCompanies: jest.fn<Promise<unknown>, unknown[]>(),
};
jest.mock('@/app-layer/usecases/agri-events', () => ({
    ...(jest.requireActual('@/app-layer/usecases/agri-events') as object),
    listAgriEventsForConsole: (...a: unknown[]) => mocks.listAgriEventsForConsole(...a),
}));
jest.mock('@/app-layer/usecases/promotion-admin', () => ({
    ...(jest.requireActual('@/app-layer/usecases/promotion-admin') as object),
    listAllPromotions: (...a: unknown[]) => mocks.listAllPromotions(...a),
    listCompanies: (...a: unknown[]) => mocks.listCompanies(...a),
}));

import { pageFormsFor } from '@/app-layer/ai/assistant/farm-drafts';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { PAGE_FORM, PAGE_FORMS, readPageForm } from '@/lib/assistant/page-forms';
import { makeRequestContext } from '../../helpers/make-context';

const PLATFORM = 'agrent-platform';
const staff = makeRequestContext('ADMIN', { tenantSlug: PLATFORM });
const farmer = makeRequestContext('OWNER', { tenantSlug: 'acme' });
const STAFF_FORMS = PAGE_FORMS.filter((form) => PAGE_FORM[form].staffOnly);
const access = { farmData: true, proposals: ['page_form'], pageForms: PAGE_FORMS } as const;
const ask = (args: Record<string, unknown>, ctx = staff) =>
    runTool(ctx, 'propose_staff_form', JSON.stringify(args), access);

beforeEach(() => {
    jest.clearAllMocks();
    env.PLATFORM_TENANT_SLUG = PLATFORM;
    mocks.listAgriEventsForConsole.mockResolvedValue({
        // 22:30 UTC on the 9th is already the 10th in Bulgaria.
        upcoming: [{ id: 'ev1', title: 'Изложба Тест', place: 'Пловдив', startsAt: '2027-02-09T22:30:00.000Z' }],
        past: [{ id: 'ev2', title: 'Обучение по торене', place: null, startsAt: '2026-11-05T08:00:00.000Z' }],
    });
    mocks.listAllPromotions.mockResolvedValue([
        { id: 'pr1', title: 'Пролетни семена', companyName: 'Семена Тест ООД' },
        { id: 'pr2', title: 'Торове на склад', companyName: 'Торове Тест ЕООД' },
    ]);
    mocks.listCompanies.mockResolvedValue([
        { id: 'co1', name: 'Семена Тест ООД', eik: '000000001', contactName: 'Елена Тестова' },
        { id: 'co2', name: 'Торове Тест ЕООД', eik: null, contactName: null },
        { id: 'co3', name: 'Торове Тест Юг ЕООД', eik: null, contactName: null },
    ]);
});

describe('on the platform farm', () => {
    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
        ['an event',
            { form: 'agri_event', title: 'Агра', eventKind: 'fair', startDate: '2027-02-24', startTime: '09:30', endDate: '2027-02-28', place: 'Пловдив', link: 'https://example.com/agra', contents: 'Панаир.' },
            { form: 'agri_event', title: 'Агра', category: 'fair', startDate: '2027-02-24', startTime: '09:30', endDate: '2027-02-28', place: 'Пловдив', url: 'https://example.com/agra', description: 'Панаир.', web: '/admin/agri-events' }],
        ['a promotion',
            { form: 'promotion', supplier: 'Семена Тест ООД', title: 'Есен', promotionKind: 'seeds', startDate: '2027-01-01', endDate: '2027-01-31' },
            { form: 'promotion', companyName: 'Семена Тест ООД', title: 'Есен', category: 'seeds', validFrom: '2027-01-01', validTo: '2027-01-31', web: '/admin/promotions' }],
        ['the prices of a day',
            { form: 'day_prices', day: '2026-12-25', wheat: 190.5, ammoniumNitrate: 340, diesel: 1.19 },
            { form: 'day_prices', priceDay: '2026-12-25', wheat: 190.5, 'ammonium-nitrate': 340, diesel: 1.19, web: '/admin/market-prices' }],
        ['a saved event, by the day it is in Bulgaria',
            { form: 'agri_event', correct: 'Изложба Тест 10.02.2027', place: 'София' },
            { form: 'agri_event', record: { id: 'ev1', label: 'Изложба Тест, 10.02.2027' }, place: 'София', web: '/admin/agri-events' }],
        ['a past event',
            { form: 'agri_event', correct: 'обучение по торене', endTime: '16:00' },
            { form: 'agri_event', record: { id: 'ev2', label: 'Обучение по торене, 05.11.2026' }, endTime: '16:00', web: '/admin/agri-events' }],
        ['a saved promotion, back by the words it was named with',
            { form: 'promotion', correct: 'пролетни', endDate: '2027-04-30' },
            { form: 'promotion', record: { id: 'pr1', label: 'пролетни' }, validTo: '2027-04-30', web: '/admin/promotions' }],
        ['an advertiser',
            { form: 'company', correct: 'Семена Тест', phone: '0888 000 000' },
            { form: 'company', record: { id: 'co1', label: 'Семена Тест' }, contactPhone: '0888 000 000', web: '/admin/companies' }],
    ])('%s carries only what was said, and the browser can read it', async (_what, args, draft) => {
        const out = await ask(args);
        expect(out.proposal).toEqual({ kind: 'page_form', draft });
        expect(readPageForm(out.proposal?.draft)).not.toBeNull();
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
        ['an event with no day', { form: 'agri_event', title: 'Агра' }, /which day/],
        ['a promotion of nobody', { form: 'promotion', title: 'Есен' }, /whose promotion/],
        ['a new advertiser', { form: 'company', name: 'Нова ООД' }, /which company/],
        ['two advertisers of one name', { form: 'company', correct: 'Торове', phone: '1' }, /whole name/],
        ['a link that is not an address', { form: 'agri_event', title: 'Агра', startDate: '2027-02-24', link: 'agra.example' }, /does not take/],
        ['a permit number', { form: 'promotion', supplier: 'x', title: 'y', registrationNumber: '01-ПРЗ' }, /./],
        ['a price with three decimals', { form: 'day_prices', diesel: 1.195 }, /./],
        ['a price of nothing', { form: 'day_prices', wheat: 0 }, /./],
    ])('%s is asked about', async (_what, args, says) => {
        const out = await ask(args);
        expect(out.proposal ?? null).toBeNull();
        expect(out.content).toMatch(says);
    });

    it('the other advertisers\' names and people never go to the model', async () => {
        const { content } = await ask({ form: 'company', correct: 'Торове', phone: '1' });
        expect(content).not.toMatch(/ЕООД|Елена|000000001/);
    });

    it('is for administrators, and reads nothing for anybody else', async () => {
        const out = await ask({ form: 'company', correct: 'Семена', phone: '1' }, makeRequestContext('EDITOR', { tenantSlug: PLATFORM }));
        expect(out.proposal ?? null).toBeNull();
        expect(mocks.listCompanies).not.toHaveBeenCalled();
    });
});

describe('on every other farm', () => {
    it('the forms are not there, so the model is not told of them', () => {
        expect(STAFF_FORMS.length).toBeGreaterThan(0);
        expect(pageFormsFor(staff, PAGE_FORMS)).toEqual(PAGE_FORMS);
        const pageForms = pageFormsFor(farmer, PAGE_FORMS);
        expect(pageForms).toEqual(PAGE_FORMS.filter((form) => !STAFF_FORMS.includes(form)));
        const told = (forms: readonly (typeof PAGE_FORMS)[number][]) =>
            toolDefs({ ...access, pageForms: forms }).map((d) => d.name).includes('propose_staff_form');
        expect(told(PAGE_FORMS)).toBe(true);
        expect(told(pageForms)).toBe(false);
    });

    it.each([
        ['a farm\'s owner', PLATFORM],
        ['anybody, where no platform farm is set', undefined],
    ])('%s who asks anyway gets nothing, and nothing is read', async (_who, slug) => {
        env.PLATFORM_TENANT_SLUG = slug;
        for (const args of [
            { form: 'agri_event', correct: 'Агра', place: 'x' },
            { form: 'promotion', correct: 'пролетни', title: 'x' },
            { form: 'company', correct: 'Семена', phone: '1' },
            { form: 'day_prices', wheat: 190 },
        ]) {
            expect((await ask(args, slug === undefined ? staff : farmer)).proposal ?? null).toBeNull();
        }
        for (const read of Object.values(mocks)) expect(read).not.toHaveBeenCalled();
    });
});
