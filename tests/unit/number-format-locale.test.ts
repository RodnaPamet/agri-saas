/**
 * Numbers in the viewer's language (#3854).
 *
 * The comma is the DECIMAL sign in Bulgarian, so an en-US "12,500" t reads as
 * twelve and a half. The separators are written as code points: Bulgarian
 * groups with U+00A0, which a diff shows as an ordinary space.
 */
import { formatCompactCurrency, formatExactCurrency } from '@/lib/format-currency';
import { formatDecimal, formatFixed, withCurrencySymbol } from '@/lib/number-format';

const bg = (s: string) => s.replace(/ /g, '\u00A0');

describe('formatDecimal', () => {
    it.each<[string | number, number, string, string]>([
        ['12500', 2, '12,500', '12 500'],
        ['1234.5', 2, '1,234.5', '1 234,5'],
        [1234567.891, 2, '1,234,567.89', '1 234 567,89'],
        ['0.125', 3, '0.125', '0,125'],
        [-1234.5, 2, '-1,234.5', '-1 234,5'],
        [999, 2, '999', '999'],
    ])('%p (max %p) → %p in English, %p in Bulgarian', (value, digits, en, bulgarian) => {
        expect(formatDecimal(value, 'en', digits)).toBe(en);
        expect(formatDecimal(value, 'bg', digits)).toBe(bg(bulgarian));
    });

    it('falls back for a value that is not a number', () => {
        for (const value of [null, undefined, '', 'abc', Number.NaN]) {
            expect(formatDecimal(value, 'bg')).toBe('—');
        }
        expect(formatDecimal('abc', 'bg', 2, 'abc')).toBe('abc');
    });
});

it('formatFixed always shows its digits', () => {
    expect(formatFixed(12, 'en', 1)).toBe('12.0');
    expect(formatFixed(12, 'bg', 1)).toBe('12,0');
});

it('puts the currency symbol where each language puts it', () => {
    expect(formatExactCurrency(18750, '€', 'en')).toBe('€18,750');
    expect(formatExactCurrency(18750.5, '€', 'bg')).toBe(bg('18 750,5 €'));
    expect(formatExactCurrency(null, '€', 'bg')).toBe('—');
    // The org portfolio passes an unknown currency as "BGN " for the English
    // prefix; the space must not trail in Bulgarian.
    expect(withCurrencySymbol('5', 'BGN ', 'bg')).toBe(bg('5 BGN'));
});

it.each<[number, string, string]>([
    [1_234_567, '€1.2M', '1,2 млн. €'],
    [430_000, '€430K', '430 хил. €'],
    [900.4, '€900', '900 €'],
])('compact money: %p → %p in English, %p in Bulgarian', (value, en, bulgarian) => {
    expect(formatCompactCurrency(value, '€', 'en')).toBe(en);
    expect(formatCompactCurrency(value, '€', 'bg').replace(/\u00A0/g, ' ')).toBe(bulgarian);
});
