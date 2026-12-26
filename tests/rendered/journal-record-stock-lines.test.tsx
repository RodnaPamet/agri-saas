/** «Склад» on a journal record: what it took from the store, or why nothing. */
import { render, screen } from '@testing-library/react';

// The project-wide next-intl mock renders ENGLISH, and does not fill in a number.
jest.mock('next-intl', () => {
    const bg = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('bg');
    const get = (path: string): unknown =>
        path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), bg);
    return {
        useTranslations: (ns: string) => (key: string, values: Record<string, unknown> = {}) =>
            String(get(`${ns}.${key}`) ?? key).replace(/\{(\w+)[^}]*\}/g, (_m, v: string) => String(values[v])),
    };
});

import { RecordStockLines } from '@/app/t/[tenantSlug]/(app)/journal/[id]/RecordStockLines';
import { RECORD_STOCK_STATUSES, type RecordStock } from '@/lib/inventory/record-stock';

const litre = { key: 'l', symbol: 'l' };
const lot = (lotId: string, lotCode: string, quantity: number) => ({ lotId, lotCode, quantity, unit: litre, priced: true });

function show(stock: RecordStock | null) {
    render(<RecordStockLines stock={stock} />);
    return screen.queryByTestId('journal-stock');
}

it('names every lot the record took from, and nothing else when all of it was there', () => {
    const box = show({
        status: 'DEDUCTED',
        used: { quantity: 30, unit: litre },
        lots: [lot('a', 'L-1', 20), lot('b', 'L-2', 10)],
        shortBy: null,
    });
    expect(box).toHaveTextContent('L-1');
    expect(box).toHaveTextContent('L-2');
    expect(box!.querySelectorAll('p.text-content-muted')).toHaveLength(0);
});

it('says how much was missing', () => {
    const box = show({
        status: 'SHORT',
        used: { quantity: 30, unit: litre },
        lots: [lot('a', 'L-1', 30)],
        shortBy: 12,
    });
    expect(box).toHaveTextContent('L-1');
    expect(box!.querySelector('p.text-content-muted')).toHaveTextContent('12');
});

it.each(['DIARY_OFF', 'MODULE_OFF'] as const)('shows nothing on a farm that does not deduct (%s)', (status) => {
    expect(show({ status, used: null, lots: [], shortBy: null })).toBeNull();
});

it('shows nothing for a record the store has no part in', () => {
    expect(show(null)).toBeNull();
});

it.each(RECORD_STOCK_STATUSES.filter((s) => !['DEDUCTED', 'DIARY_OFF', 'MODULE_OFF'].includes(s)))(
    'has a Bulgarian sentence for %s',
    (status) => {
        const line = show({ status, used: null, lots: [], shortBy: null })!.querySelector('p.text-content-muted');
        expect(line).toHaveTextContent(/[а-я]{3}/);
        expect(line).not.toHaveTextContent('undefined');
    },
);
