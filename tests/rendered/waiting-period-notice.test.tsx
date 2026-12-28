/** The warning beside a harvest inside a spray's waiting period (#4036). */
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

import { WaitingPeriodNotice } from '@/components/ag/waiting-period-notice';

const SPRAY = { product: 'Препарат А', sprayedOn: '2026-06-01', periodDays: 21, harvestFrom: '2026-06-22', parcels: [{ id: 'p1', name: 'Юг 1' }] };
const NOTHING = { day: '2026-06-10', harvestFrom: null, waiting: [], unknown: [] };
const ON = new Date('2026-06-10T09:00:00Z');
const notice = () => screen.queryByTestId('waiting-period-notice')?.textContent?.replace(/\s+/g, ' ') ?? null;

afterAll(() => setTestLocale('en'));
beforeEach(() => {
    setTestLocale('bg');
    asked.mockClear();
    answer = { ...NOTHING, harvestFrom: '2026-06-22', waiting: [SPRAY] };
});

it('names the spray, its period and the first allowed day, and that saving is not stopped', () => {
    render(<WaitingPeriodNotice parcelIds={['p2', 'p1']} on={ON} />);
    expect(asked).toHaveBeenLastCalledWith('/journal/waiting-period?parcelIds=p1%2Cp2&day=2026-06-10');
    expect(notice()).toMatch(/Карантинният срок не е изтекъл\. Прибиране от 22/);
    expect(notice()).toMatch(/Препарат А, пръскано на 01\.06\.2026: 21 дни карантинен срок.*Парцели: Юг 1\./);
    expect(notice()).toContain('Записът може да се направи и сега.');
    expect(screen.getByRole('status')).toBeInTheDocument();
});

it('a spray with no period recorded is said, never passed over', () => {
    answer = { ...NOTHING, unknown: [{ ...SPRAY, periodDays: null, harvestFrom: null }] };
    render(<WaitingPeriodNotice locationIds={['b1']} on={ON} />);
    expect(asked).toHaveBeenLastCalledWith('/journal/waiting-period?locationIds=b1&day=2026-06-10');
    expect(notice()).toMatch(/^Няма записан карантинен срок/);
    expect(notice()).toContain('Проверете етикета.');
});

it('is silent when nothing stands in the way, and asks nothing without a field or a day', () => {
    answer = NOTHING;
    const { rerender } = render(<WaitingPeriodNotice parcelIds={['p1']} on={ON} />);
    expect(notice()).toBeNull();
    rerender(<WaitingPeriodNotice on={ON} />);
    expect(asked).toHaveBeenLastCalledWith(null);
    rerender(<WaitingPeriodNotice parcelIds={['p1']} on={null} />);
    expect(asked).toHaveBeenLastCalledWith(null);
});

it('a missing period beside a known one: the title gives no day as allowed (#4060)', () => {
    answer = { ...NOTHING, waiting: [SPRAY], unknown: [{ ...SPRAY, product: 'Препарат Б', periodDays: null, harvestFrom: null }] };
    const { container } = render(<WaitingPeriodNotice parcelIds={['p1']} on={new Date('2026-06-10T09:00:00Z')} />);
    const text = container.textContent!;
    expect(text).toMatch(/Не по-рано от 22\.06\.2026, а за друго пръскане няма записан срок|Not before .*another spraying has no period recorded/);
    expect(text).not.toMatch(/Прибиране от|може да се прибира|Harvest from|harvest from/);
    expect(text).toContain('Препарат Б');
});
