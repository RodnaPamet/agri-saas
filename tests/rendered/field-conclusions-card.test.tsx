/** What the records mean for a field, and «Защо?» (#4041). */
import { render, screen, within } from '@testing-library/react';

import { setTestLocale } from '../helpers/bilingual-intl';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('@/lib/tenant-context-provider', () => ({ useTenantHref: () => (path: string) => `/t/acme${path}` }));
let answer: unknown;
const asked = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({ useTenantSWR: (path: string | null) => { asked(path); return { data: answer }; } }));

import { FieldConclusionsCard } from '@/components/ag/field-conclusions-card';

const SPRAY = { kind: 'SPRAY', entryId: 'e1', product: 'Препарат А', day: '2026-06-01', periodDays: 21, parcels: ['Юг 1'] };
const show = (conclusions: unknown[], over: object = {}) => {
    answer = { day: '2026-06-10', conclusions, cut: false, registerOf: '2026-12-27', ...over };
    render(<FieldConclusionsCard parcelIds={['p1']} />);
};
const card = () => screen.queryByTestId('field-conclusions');

afterAll(() => setTestLocale('en'));
beforeEach(() => setTestLocale('bg'));

it('says it in one line, and why, with a link to each record', () => {
    show([{ code: 'PLAN_TOO_EARLY', planned: '2026-06-15', from: '2026-06-22', because: [{ kind: 'TASK', taskId: 't1', title: 'Жътва', day: '2026-06-15' }, SPRAY] }]);
    expect(asked).toHaveBeenLastCalledWith(expect.stringMatching(/^\/journal\/conclusions\?parcelIds=p1&day=\d{4}-\d{2}-\d{2}$/));
    expect(card()).toHaveTextContent('Планираното за 15.06.2026 прибиране е преди края на карантинния срок. Възможно е от 22.06.2026.');
    const why = screen.getByText('Защо?').closest('details')!;
    expect(within(why).getByRole('link', { name: /Задача „Жътва“/, hidden: true })).toHaveAttribute('href', '/t/acme/farm-tasks/t1');
    expect(within(why).getByRole('link', { name: /Препарат А.*21 дни карантинен срок/, hidden: true })).toHaveAttribute('href', '/t/acme/journal/e1');
    expect(card()).toHaveTextContent('Незаписаното не се знае.');
});

it('the register\'s finding is said with the unit as it is written', () => {
    show([{ code: 'NOT_IN_REGISTER', findings: [{ code: 'DOSE_ABOVE', limit: 50, unit: 'ml-per-dca' }], because: [{ ...SPRAY, entryId: null }] }]);
    expect(card()).toHaveTextContent('Записано пръскане не съвпада с регистъра на БАБХ от 27.12.2026.');
    expect(card()).toHaveTextContent('Най-високата разрешена доза за културата е 50 мл/дка.');
    expect(screen.queryByRole('link', { hidden: true })).toBeNull();
});

it('is not there when nothing follows, and says when not everything was checked', () => {
    show([]);
    expect(card()).toBeNull();
    document.body.innerHTML = '';
    show([], { cut: true });
    expect(card()).toHaveTextContent('не всичко е проверено');
});

it('with a period missing no day is said as possible (#4060)', () => {
    const open = { ...SPRAY, product: 'Препарат Б', periodDays: null };
    show([
        { code: 'HARVEST_WAITS', from: '2026-06-22', periodUnknown: true, because: [SPRAY, open] },
        { code: 'PLAN_TOO_EARLY', planned: '2026-06-15', from: '2026-06-22', periodUnknown: true, because: [SPRAY, open] },
    ]);
    expect(card()!.textContent!.match(/не по-рано от 22\.06\.2026, и то след проверка на етикета/giu)).toHaveLength(2);
    expect(card()).not.toHaveTextContent(/Възможно е от|Прибиране от/);
});
