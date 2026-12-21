/**
 * P11.9 — `updateFarmBrand` sanitises the public profile's text at the
 * usecase (Epic C.5), and strips invisible / bidi controls from the name.
 *
 * Every one of these fields ends up on `/f/{handle}`, in the sitemap, on the
 * A6 card and in share messages — a page anyone can open. Before this the
 * usecase stored what zod's `trim`/`max` let through, so markup and
 * direction-override characters reached the public projection verbatim.
 *
 * The transaction is faked so the assertion is on the `data` actually handed
 * to Prisma — the one place that decides what is stored.
 */
const writes: Array<Record<string, unknown>> = [];
const fakeDb = {
    farmBrand: {
        findFirst: jest.fn(async () => ({ id: 'fb-1', published: false })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
            writes.push(data);
            return { id: 'fb-1' };
        }),
        create: jest.fn(),
    },
    fileRecord: { findMany: jest.fn(async () => []) },
};
jest.mock('@/lib/db-context', () => ({
    ...jest.requireActual('@/lib/db-context'),
    runInTenantContext: async (_ctx: unknown, fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
}));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn(async () => undefined) }));

import { updateFarmBrand } from '@/app-layer/usecases/public-farm-profile';
import { stripInvisibleControls } from '@/lib/security/sanitize';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('ADMIN');

async function save(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    writes.length = 0;
    await updateFarmBrand(ctx, input as never);
    expect(writes).toHaveLength(1);
    return writes[0];
}

describe('stripInvisibleControls', () => {
    it.each([
        ['RLO override', 'ЗК\u202EПобеда', 'ЗКПобеда'],
        ['LRE..PDF', '\u202AФерма\u202C', 'Ферма'],
        ['isolates', '\u2066Нива\u2069 3', 'Нива 3'],
        ['zero-widths', 'А\u200BБ\u200CВ\u200DГ\u2060Д\uFEFF', 'АБВГД'],
    ])('removes %s', (_l, input, out) => {
        expect(stripInvisibleControls(input)).toBe(out);
    });

    it('CONTROL: leaves ordinary Bulgarian, punctuation and spacing alone', () => {
        const s = 'ЗК „Победа“ — Иван & Петър, с. Ловец';
        expect(stripInvisibleControls(s)).toBe(s);
    });
});

describe('updateFarmBrand stores sanitised text', () => {
    it('strips markup from every free-text field', async () => {
        const data = await save({
            displayName: '<b>ЗК Победа</b>',
            tagline: '<img src=x onerror=alert(1)>Пшеница',
            about: 'Семейно <script>alert(1)</script>стопанство',
            crops: ['<i>пшеница</i>', 'царевица'],
        });
        expect(data).toMatchObject({
            displayName: 'ЗК Победа',
            tagline: 'Пшеница',
            about: 'Семейно стопанство',
            crops: ['пшеница', 'царевица'],
        });
    });

    it('strips direction overrides and zero-width characters from the name', async () => {
        const data = await save({ displayName: 'ЗК\u202E Победа\u200B' });
        expect(data.displayName).toBe('ЗК Победа');
    });

    it('refuses a name that is blank once sanitised', async () => {
        await expect(updateFarmBrand(ctx, { displayName: '<b></b>' } as never)).rejects.toMatchObject({
            code: 'FARM_BRAND_DISPLAY_NAME_REQUIRED',
        });
        await expect(updateFarmBrand(ctx, { displayName: '\u200B\u202E' } as never)).rejects.toMatchObject({
            code: 'FARM_BRAND_DISPLAY_NAME_REQUIRED',
        });
    });

    it('a tagline or about that sanitises to nothing is stored as cleared, and a blank crop is dropped', async () => {
        const data = await save({ tagline: '<br>', about: '<p></p>', crops: ['<b></b>', 'ечемик'] });
        expect(data).toMatchObject({ tagline: null, about: null, crops: ['ечемик'] });
    });

    it('CONTROL: null still clears, absent still leaves alone, and plain text is kept as typed', async () => {
        const data = await save({ displayName: 'Иван & Петър ООД', tagline: null });
        expect(data).toEqual({ displayName: 'Иван & Петър ООД', tagline: null });
    });
});
