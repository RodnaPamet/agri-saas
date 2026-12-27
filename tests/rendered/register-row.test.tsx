/** The БАБХ register's row on the last step of a spraying (#4037): warnings only, or nothing. */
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

import { RegisterRow, type SprayToCompare } from '@/app/t/[tenantSlug]/(app)/journal/RegisterRow';

const SPRAY: SprayToCompare = { itemId: 'i1', product: 'Проба', number: null, crop: 'Wheat', dose: 200, unitKey: 'ml-per-dca', unitLabel: 'мл/дка', periodDays: 14 };
const show = (over: Partial<SprayToCompare> = {}) => render(<dl><RegisterRow spray={{ ...SPRAY, ...over }} /></dl>);
const row = () => screen.queryByTestId('treatment-register')?.textContent ?? null;

afterAll(() => setTestLocale('en'));
beforeEach(() => { setTestLocale('bg'); asked.mockClear(); });

it('says what does not agree, with the day of the register, and that saving is not stopped', () => {
    answer = { registerOf: '2026-12-27', unclear: [], findings: [{ code: 'DOSE_ABOVE', limit: 100, unit: 'ml-per-dca' }, { code: 'PERIOD_SHORTER', days: 28 }] };
    show();
    expect(asked).toHaveBeenLastCalledWith('/journal/register-check?itemId=i1&crop=Wheat&dose=200&unit=ml-per-dca&periodDays=14');
    expect(row()).toContain('Най-високата разрешена доза за културата е 100 мл/дка.');
    expect(row()).toContain('Карантинният срок за културата е 28 дни.');
    expect(row()).toContain('По регистъра от 27.12.2026. Записът може да се направи и така.');
});

it('names the crops it is for', () => {
    answer = { registerOf: '2026-12-27', unclear: [], findings: [{ code: 'OTHER_CROPS', crop: 'пшеница', crops: ['лозя', 'домати'] }] };
    show({ itemId: null });
    expect(asked).toHaveBeenLastCalledWith(expect.stringContaining('product='));
    expect(row()).toContain('Продуктът е разрешен за: лозя, домати. Културата „пшеница“ не е сред тях.');
});

it.each([
    ['all agrees', { registerOf: '2026-12-27', findings: [], unclear: [] }],
    ['the register is not clear', { registerOf: '2026-12-27', findings: [], unclear: ['DOSE'] }],
    ['no register is loaded', { registerOf: null, findings: [], unclear: [] }],
])('is silent when %s', (_when, given) => {
    answer = given;
    show();
    expect(row()).toBeNull();
});

it('asks nothing without a product or a crop', () => {
    show({ crop: null });
    expect(asked).toHaveBeenLastCalledWith(null);
    show({ itemId: null, product: null });
    expect(asked).toHaveBeenLastCalledWith(null);
});
