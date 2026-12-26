import { parseEuroPrice, oilseedCurrencyForRegion } from '@/lib/market/price-parse';

describe('parseEuroPrice', () => {
    it('parses the EC cereals comma-decimal shape "€178,00"', () => {
        expect(parseEuroPrice('€178,00')).toBe(178);
    });

    it('parses the EC oilseeds dot-decimal shape "€512.00"', () => {
        expect(parseEuroPrice('€512.00')).toBe(512);
    });

    it('treats a comma as the decimal separator and dots as thousands', () => {
        expect(parseEuroPrice('€1.234,56')).toBe(1234.56);
    });

    it('treats a dot as the decimal separator and commas as thousands', () => {
        expect(parseEuroPrice('1,234.56')).toBe(1234.56);
    });

    it('parses a bare integer', () => {
        expect(parseEuroPrice('200')).toBe(200);
    });

    it('accepts a numeric input unchanged', () => {
        expect(parseEuroPrice(42.5)).toBe(42.5);
    });

    it('returns null for non-numeric / empty / nullish values', () => {
        expect(parseEuroPrice(':')).toBeNull();
        expect(parseEuroPrice('n/a')).toBeNull();
        expect(parseEuroPrice('')).toBeNull();
        expect(parseEuroPrice(null)).toBeNull();
        expect(parseEuroPrice(undefined)).toBeNull();
    });
});

describe('oilseedCurrencyForRegion', () => {
    it('maps BG → EUR (Bulgaria adopted the euro in 2026)', () => {
        expect(oilseedCurrencyForRegion('BG')).toBe('EUR');
    });

    it('maps RO → EUR, whatever the unit label says', () => {
        // 265 weeks of Romanian sunflower sit at the Bulgarian EUR price; in
        // lei they would be about five times higher.
        expect(oilseedCurrencyForRegion('RO')).toBe('EUR');
    });

    it('maps EL and EU → EUR (and any unknown region defaults to EUR)', () => {
        expect(oilseedCurrencyForRegion('EL')).toBe('EUR');
        expect(oilseedCurrencyForRegion('EU')).toBe('EUR');
        expect(oilseedCurrencyForRegion('XX')).toBe('EUR');
    });
});
