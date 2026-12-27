/** What a treatment will take from the store, on the step before it is saved (#4007). */
import { render, screen } from '@testing-library/react';

import { setTestLocale } from '../helpers/bilingual-intl';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
const asked = jest.fn();
let answer: unknown;
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (path: string | null) => {
        asked(path);
        return { data: path === null ? undefined : answer };
    },
}));

import { StockUseRows, type PlannedUse } from '@/app/t/[tenantSlug]/(app)/journal/StockUseRows';

const USE: PlannedUse = { productItemId: 'i1', doseValue: 5, doseUnitKey: 'l-per-ha', areaHa: 6, day: '2026-12-27' };
const TAKEN = { status: 'DEDUCTED', used: 30, before: 112, after: 82, unit: { key: 'l', symbol: 'л' }, cost: 78 };
const show = (use: Partial<PlannedUse> = {}) =>
    render(<dl><StockUseRows use={{ ...USE, ...use }} /></dl>);
const text = (id: string) => screen.getByTestId(id).textContent?.replace(/\s+/g, ' ');

afterAll(() => setTestLocale('en'));
beforeEach(() => {
    setTestLocale('bg');
    asked.mockClear();
    answer = TAKEN;
});

it('says what is there before and after, and what it costs', () => {
    show();
    expect(asked).toHaveBeenLastCalledWith('/items/i1/use-preview?dose=5&unit=l-per-ha&areaHa=6&day=2026-12-27');
    expect(text('treatment-stock-use')).toBe('От склада30 л. В склада: 112 → 82 л');
    expect(text('treatment-stock-cost')).toBe('Струва78,00 €');
});

it('not enough is said beside the figures, and an unknown price is no zero', () => {
    answer = { ...TAKEN, status: 'SHORT', before: 10, after: -10, used: 20, cost: null };
    show();
    expect(text('treatment-stock-use')).toContain('В склада не достигат 10 л.');
    expect(text('treatment-stock-cost')).toBe('Струвабез цена');
});

it('says why nothing is taken, and no cost then', () => {
    answer = { status: 'NO_STOCK', used: null, before: null, after: null, unit: null, cost: null };
    show();
    expect(text('treatment-stock-use')).toBe('От складаТози продукт го няма в склада.');
    expect(screen.queryByTestId('treatment-stock-cost')).toBeNull();
});

it.each(['DIARY_OFF', 'MODULE_OFF'])('shows nothing on a farm that does not deduct (%s)', (status) => {
    answer = { status, used: null, before: null, after: null, unit: null, cost: null };
    show();
    expect(screen.queryByTestId('treatment-stock-use')).toBeNull();
});

it('asks nothing without the area, the product or the unit', () => {
    for (const missing of [{ areaHa: null }, { productItemId: null }, { doseUnitKey: null }]) {
        const { unmount } = show(missing);
        expect(asked).toHaveBeenLastCalledWith(null);
        expect(screen.queryByTestId('treatment-stock-use')).toBeNull();
        unmount();
    }
});
