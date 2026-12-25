/**
 * «Преброяване» — the count that starts deduction, read in Bulgarian.
 *
 * The numbers it sends become the stock, so what is pinned here is what it does
 * NOT send: a product nobody counted, and a day the person did not see.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';
import { axe } from 'jest-axe';
import { TooltipProvider } from '@/components/ui/tooltip';

jest.mock('next/navigation', () => ({ useRouter: () => ({ back: jest.fn() }) }));

jest.mock('next-intl', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bg = require('../helpers/catalogue').readCatalogue('bg');
    const lookUp = (path: string) =>
        path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], bg);
    return {
        useTranslations: (namespace: string) => {
            const t = (key: string, values: Record<string, unknown> = {}) =>
                String(lookUp(`${namespace}.${key}`) ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
            return t;
        },
        useLocale: () => 'bg',
    };
});

import { CountDialog, type StockCount } from '@/app/t/[tenantSlug]/(app)/inventory/CountDialog';
import { ApiClientError } from '@/lib/api-client';
import { restoreViewport, setViewport } from './viewport';

const KG = { id: 'u-kg', symbol: 'кг' };
const COUNT: StockCount = {
    stockUseFrom: null,
    days: ['2026-05-04', '2026-05-05'],
    usedToday: false,
    products: [
        { itemId: 'npk', name: 'NPK 16-16-16', unit: KG, onHand: 1250.5, hasLots: true },
        { itemId: 'urea', name: 'Карбамид', unit: KG, onHand: 0, hasLots: false },
    ],
};
const CATALOGUE = [
    { id: 'npk', name: 'NPK 16-16-16', category: 'FERTILIZER', defaultUnit: KG },
    { id: 'urea', name: 'Карбамид', category: 'FERTILIZER', defaultUnit: KG },
    { id: 'seed', name: 'Пшеница Авеню', category: 'SEED', defaultUnit: KG },
    { id: 'grain', name: 'Реколта пшеница', category: 'HARVESTED_PRODUCE', defaultUnit: KG },
];

const onSave = jest.fn();
beforeEach(() => {
    // The computer's dialog; the phone app has its own count.
    setViewport('desktop');
    onSave.mockReset().mockResolvedValue(undefined);
});
afterEach(() => restoreViewport());

const show = (count: Partial<StockCount> = {}) =>
    render(
        <TooltipProvider>
            <CountDialog open setOpen={jest.fn()} count={{ ...COUNT, ...count }} allProducts={CATALOGUE} onSave={onSave} />
        </TooltipProvider>,
    );
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => screen.getByRole('button', { name: 'Запиши преброяването' });
const NPK = 'NPK 16-16-16 (кг)';
const UREA = 'Карбамид (кг)';

describe('CountDialog', () => {
    it('sends only what was counted, and a counted zero is a count', async () => {
        show();
        expect(save()).toBeDisabled();
        type(NPK, '0');
        fireEvent.click(save());
        await waitFor(() =>
            expect(onSave).toHaveBeenCalledWith({ from: '2026-05-04', lines: [{ itemId: 'npk', quantity: 0 }] }),
        );
    });

    it('shows the book balance beside an empty field, never in it', () => {
        show();
        expect(screen.getByLabelText(NPK)).toHaveValue('');
        expect(document.body.textContent).toMatch(/В склада: 1\s?250,5 кг/);
    });

    it('starts tomorrow for somebody who already worked today, and says what to count', async () => {
        const user = userEvent.setup();
        show({ usedToday: true });
        expect(screen.getByRole('radio', { name: 'утре' })).toBeChecked();
        expect(screen.getByText('Въведете колко остава след работата днес.')).toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: 'днес' }));
        expect(screen.getByText('Въведете колко сте имали преди работата за деня.')).toBeInTheDocument();
        type(NPK, '3');
        await user.click(save());
        expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ from: '2026-05-04' }));
    });

    it('offers no choice when only tomorrow is left, and asks for what is left', () => {
        show({ days: ['2026-05-05'], stockUseFrom: '2026-05-05' });
        expect(screen.queryByRole('radio')).toBeNull();
        expect(screen.getByText('Въведете колко остава след работата днес.')).toBeInTheDocument();
    });

    it('asks for a price only where the count makes the first lot', async () => {
        show();
        type(NPK, '5');
        expect(screen.queryByLabelText('Цена за 1 кг (€)')).toBeNull();
        type(UREA, '200');
        type('Цена за 1 кг (€)', '0,55');
        fireEvent.click(save());
        await waitFor(() =>
            expect(onSave).toHaveBeenCalledWith({
                from: '2026-05-04',
                lines: [
                    { itemId: 'npk', quantity: 5 },
                    { itemId: 'urea', quantity: 200, unitCostAmount: 0.55 },
                ],
            }),
        );
    });

    it('drops a price whose quantity was taken back to zero', async () => {
        show();
        type(UREA, '200');
        type('Цена за 1 кг (€)', '0,55');
        type(UREA, '0');
        fireEvent.click(save());
        await waitFor(() =>
            expect(onSave).toHaveBeenCalledWith({ from: '2026-05-04', lines: [{ itemId: 'urea', quantity: 0 }] }),
        );
    });

    it('refuses a number it cannot read instead of leaving the product out', () => {
        show();
        type(NPK, '1.200,5');
        type(UREA, '3');
        expect(screen.getByText('Въведете число, например 25,5.')).toBeInTheDocument();
        expect(save()).toBeDisabled();
    });

    it('adds a product of the catalogue that is not listed, but no harvest', async () => {
        const user = userEvent.setup();
        show();
        await user.click(screen.getByRole('combobox'));
        expect(await screen.findByRole('option', { name: 'Пшеница Авеню' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Реколта пшеница' })).toBeNull();
        expect(screen.queryByRole('option', { name: 'Карбамид' })).toBeNull();
        await user.click(screen.getByRole('option', { name: 'Пшеница Авеню' }));
        type('Пшеница Авеню (кг)', '40');
        await user.click(save());
        expect(onSave).toHaveBeenCalledWith({ from: '2026-05-04', lines: [{ itemId: 'seed', quantity: 40 }] });
    });

    it('keeps what was typed when it was not saved, and says why', async () => {
        onSave.mockRejectedValue(new ApiClientError('boom', 'INTERNAL', 500));
        show();
        type(NPK, '5');
        fireEvent.click(save());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Сървърът не отговори. Натиснете „Запиши преброяването“ отново. Няма да се запише два пъти.',
        );
        expect(screen.getByLabelText(NPK)).toHaveValue('5');
        expect(save()).toBeEnabled();
    });

    it('has a name for every control', async () => {
        show();
        type(UREA, '5');
        expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations();
    });
});
