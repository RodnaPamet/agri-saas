/** The register's names under the product's search, from the third letter (#4037). */
import { fireEvent, render, screen } from '@testing-library/react';

const asked = jest.fn();
const PRODUCTS = ['АКРОПОЛ 50', 'МЕГА АКРО', 'ПАКРОН', 'АКВАТЕСТ', 'БЕТА'].map((name, i) => ({ name, number: `${i}-ПРЗ-1` }));
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (path: string | null) => {
        asked(path);
        return { data: path === null ? undefined : { products: PRODUCTS } };
    },
}));

import { RegisterHints } from '@/app/t/[tenantSlug]/(app)/journal/RegisterHints';
import { hintsFor } from '@/lib/agro/register-names';

const names = () => screen.queryAllByRole('button').map((b) => b.textContent);

it('is silent for two letters, begins at the third and narrows with every next', () => {
    const { rerender } = render(<RegisterHints typed="ак" onPick={jest.fn()} />);
    expect(asked).toHaveBeenLastCalledWith(null);
    expect(names()).toEqual([]);
    rerender(<RegisterHints typed="акр" onPick={jest.fn()} />);
    expect(asked).toHaveBeenLastCalledWith('/journal/register-products');
    expect(names()).toEqual(['АКРОПОЛ 50', 'МЕГА АКРО', 'ПАКРОН']);
    rerender(<RegisterHints typed="акроп" onPick={jest.fn()} />);
    expect(names()).toEqual(['АКРОПОЛ 50']);
    rerender(<RegisterHints typed="акропх" onPick={jest.fn()} />);
    expect(screen.queryByTestId('register-hints')).toBeNull();
});

it('hands over the name with its number', () => {
    const onPick = jest.fn();
    render(<RegisterHints typed="бет" onPick={onPick} />);
    fireEvent.click(screen.getByRole('button', { name: 'БЕТА' }));
    expect(onPick).toHaveBeenCalledWith({ name: 'БЕТА', number: '4-ПРЗ-1' });
});

it('finds a name begun on the Latin keyboard, and never offers more than a row', () => {
    expect(hintsFor('AKP', PRODUCTS).map((p) => p.name)).toContain('АКРОПОЛ 50');
    expect(hintsFor('тест', Array.from({ length: 20 }, (_, i) => ({ name: `ТЕСТ ${i}`, number: '' })))).toHaveLength(8);
});
