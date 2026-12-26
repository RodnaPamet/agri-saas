/**
 * The day's records as they travel to the website's forms (#3903). A field the
 * server adds to a draft and this reader does not know would make the whole
 * draft unreadable, and its button do nothing: so the two are held together.
 */
jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({ recordStageTiming: jest.fn() }));

import type { z } from 'zod';
import { PROPOSAL_KINDS, PROPOSAL_SCHEMAS } from '@/app-layer/ai/assistant/propose';
import { FARM_TASK_TYPE_KEYS } from '@/lib/agriculture/farm-task-types';
import {
    DAILY_FORMS,
    dailyFieldsOf,
    pageOfDailyForm,
    readDailyForm,
    type DailyFormName,
} from '@/lib/assistant/daily-forms';

/** One draft of each, whole, as the server's own schema takes it. */
const DRAFTS: Record<DailyFormName, Record<string, unknown>> = {
    treatment: {
        kind: 'SPRAY',
        occurredOn: '2026-05-01',
        productName: 'Тест Препарат',
        doseValue: 0.2,
        doseUnitLabel: 'л/дка',
        targetNote: 'ръжда',
        quarantinePeriodDays: 30,
        chosenParcels: [{ id: 'p1', label: 'Парцел 1', crop: 'Wheat' }],
    },
    cost: { category: 'FUEL', amount: 120.5, incurredOn: '2026-05-01', supplier: 'Тест', commodityCanonical: 'wheat' },
    stock_receipt: { quantity: 20, unitLabel: 'l', totalCostAmount: 300, productName: 'Тест', category: 'PESTICIDE' },
    task: { title: 'Оран', farmTaskType: FARM_TASK_TYPE_KEYS[0], dueOn: '2026-05-01', assignee: { id: 'u1', said: null } },
    weeds: { weeds: ['Avena fatua', 'див овес'], observedOn: '2026-05-01', chosenParcel: { id: 'p1', label: 'П' } },
    crop_season: { year: 2025, cropType: 'Wheat', yieldKgPerDca: 520, chosenParcel: { id: 'p1', label: 'П' } },
    listing: { side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 40, pricePerTonne: 210, expiresOn: '2026-06-01' },
};

const shapeOf = (form: DailyFormName): string[] => {
    let schema = PROPOSAL_SCHEMAS[form] as unknown as { shape?: Record<string, z.ZodTypeAny> };
    // A refined object keeps its fields one step down.
    for (let i = 0; i < 4 && schema.shape === undefined; i += 1) {
        const inner = schema as unknown as { _def?: { schema?: unknown; in?: unknown }; unwrap?: () => unknown };
        schema = (inner._def?.schema ?? inner._def?.in ?? inner.unwrap?.() ?? {}) as typeof schema;
    }
    return Object.keys(schema.shape ?? {});
};

it.each(DAILY_FORMS)('%s: every field of the draft has its place, and no other', (form) => {
    expect(PROPOSAL_KINDS).toContain(form);
    const fields = shapeOf(form);
    expect(fields.length).toBeGreaterThan(3);
    // The two that come from an attached paper and not from a draft.
    const read = dailyFieldsOf(form).filter((field) => field !== 'invoiceFileId' && field !== 'inCosts');
    expect([...read].sort()).toEqual(fields.sort());
});

it.each(DAILY_FORMS)('%s: reads what the server sends, and names its page', (form) => {
    const draft = DRAFTS[form];
    expect(PROPOSAL_SCHEMAS[form].safeParse(draft).error?.issues ?? []).toEqual([]);
    expect(readDailyForm(form, draft)).toEqual(draft);
    expect(pageOfDailyForm(form, draft)).toMatch(/^\/[a-z]/);
});

it('reads a draft whole or not at all', () => {
    expect(readDailyForm('cost', { amount: '5' })).toBeNull();
    expect(readDailyForm('cost', { amount: 5, somethingNew: 1 })).toBeNull();
    expect(readDailyForm('cost', { toString: 'x' })).toBeNull();
    expect(readDailyForm('weeds', { chosenParcel: { id: '../x', label: 'П' } })).toBeNull();
    expect(readDailyForm('cost', null)).toBeNull();
});

it('has no page without the parcel, or for a sowing', () => {
    expect(pageOfDailyForm('weeds', { weeds: ['Avena fatua'] })).toBeNull();
    expect(pageOfDailyForm('treatment', { kind: 'SEED', productName: 'Авеню' })).toBeNull();
    expect(pageOfDailyForm('crop_season', DRAFTS.crop_season)).toBe('/parcels/p1');
});
