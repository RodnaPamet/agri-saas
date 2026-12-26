/** What one cell of a farmer's table says (#3899). */
import { dayOrderOf, decimalOf, readDay, readMoney, readNumber, readUnit, splitUnit } from '@/lib/tables/cells';

describe('readNumber', () => {
    it.each([
        ['12', null, 12],
        ['12,5', null, 12.5],
        ['1 234,50', null, 1234.5],
        ['1.234,56', null, 1234.56],
        ['1,234.56', null, 1234.56],
        ['1.234.567', null, 1234567],
        ['0,125', null, 0.125],
        ['1.234', ',', 1234],
        ['1.234', '.', 1.234],
        [7.5, null, 7.5],
    ] as const)('%s (decimal %s) is %s', (cell, decimal, value) => {
        expect(readNumber(cell, decimal)).toEqual({ value });
    });

    it('does not choose between a thousand and a bit', () => {
        expect(readNumber('1.234', null)).toEqual({ problem: 'unclear' });
        expect(readNumber('1,234', null)).toEqual({ problem: 'unclear' });
    });

    it.each(['много', '-5', '1.23.4', '1,23.456', -3, '12а'])('refuses %s', (cell) => {
        expect(readNumber(cell, null)).toEqual({ problem: 'unreadable' });
    });

    it('takes the decimal mark from the rest of the column, when it agrees with itself', () => {
        expect(decimalOf(['1.234', '12,5'])).toBe(',');
        expect(decimalOf(['1.234', '5.678'])).toBeNull();
        expect(decimalOf(['12.5', '12,5'])).toBeNull();
    });
});

describe('readMoney', () => {
    it('is euro only', () => {
        expect(readMoney('12,50 €', null)).toEqual({ value: 12.5 });
        expect(readMoney('EUR 12.50', null)).toEqual({ value: 12.5 });
        expect(readMoney('24,45 лв.', null)).toEqual({ problem: 'currency' });
        expect(readMoney('$5', null)).toEqual({ problem: 'currency' });
    });
});

describe('readDay', () => {
    it.each([
        ['05.06.2026', null, '2026-06-05'],
        ['5.6.26 г.', null, '2026-06-05'],
        ['2026-06-05', null, '2026-06-05'],
        ['25/06/2026', null, '2026-06-25'],
        ['06/25/2026', null, '2026-06-25'],
        ['06/06/2026', null, '2026-06-06'],
        ['05/06/2026', 'DMY', '2026-06-05'],
        ['05/06/2026', 'MDY', '2026-05-06'],
        ['05.06.2026 14:30', null, '2026-06-05'],
        [46178, null, '2026-06-05'],
    ] as const)('%s (%s) is %s', (cell, order, day) => {
        expect(readDay(cell, order)).toEqual({ day });
    });

    it('asks whether 05/06 is May or June', () => {
        expect(readDay('05/06/2026', null)).toEqual({ problem: 'order' });
    });

    it.each(['31.02.2026', '05.25.2026', 'май', 12, '05.06.1926'])('refuses %s', (cell) => {
        expect(readDay(cell, 'DMY')).toEqual({ problem: 'unreadable' });
    });

    it('reads the order from a day that can only be one thing', () => {
        expect(dayOrderOf(['05/06/2026', '25/06/2026'])).toBe('DMY');
        expect(dayOrderOf(['05/06/2026', '06/25/2026'])).toBe('MDY');
        expect(dayOrderOf(['25/06/2026', '06/25/2026'])).toBeNull();
        expect(dayOrderOf(['05/06/2026', '25.06.2026'])).toBeNull();
    });
});

describe('units', () => {
    it('knows how people write them', () => {
        expect(['кг.', 'Т', 'л', 'бр.', 'KG', 'тон'].map(readUnit)).toEqual(['kg', 't', 'l', 'each', 'kg', 't']);
        expect(readUnit('чувал')).toBeNull();
    });

    it('takes one that stands beside the figure', () => {
        expect(splitUnit('1 200 кг')).toEqual({ amount: '1 200', unit: 'kg' });
        expect(splitUnit('12 чувала')).toEqual({ amount: '12 чувала', unit: null });
        expect(splitUnit(12)).toEqual({ amount: 12, unit: null });
    });
});
