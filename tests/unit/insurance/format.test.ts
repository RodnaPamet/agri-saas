import { formatCents } from '@/lib/insurance/format';

// U+00A0, spelled out: in a diff it looks exactly like an ASCII space.
const NBSP = '\u00A0';

describe('formatCents — cents are ALWAYS shown', () => {
    it.each<[number, string, string, string]>([
        [1_000_000, '€10,000.00', '10 000,00 €', 'the worked example'],
        [333_334, '€3,333.34', '3 333,34 €', 'the first instalment of €10,000 in 3'],
        [333_330, '€3,333.30', '3 333,30 €', 'the case formatExactCurrency gets wrong'],
        [30, '€0.30', '0,30 €', 'under a euro'],
        [5, '€0.05', '0,05 €', 'a single-digit cent'],
        [0, '€0.00', '0,00 €', 'zero'],
    ])('%p -> %p / %p (%s)', (cents, en, bg) => {
        expect(formatCents(cents, '€', 'en')).toBe(en);
        expect(formatCents(cents, '€', 'bg')).toBe(bg.replace(/ /g, NBSP));
    });

    it('accepts a custom symbol', () => {
        expect(formatCents(1_000_000, 'лв', 'en')).toBe('лв10,000.00');
        expect(formatCents(1_000_000, 'лв', 'bg')).toBe(`10${NBSP}000,00${NBSP}лв`);
    });
});
