/**
 * The two pure helpers under «Нова доставка»: what a typed number means, and
 * which existing products look like the name being typed.
 */
import { sameProductName, similarProducts } from '@/lib/inventory/similar-products';
import { parseTypedNumber } from '@/lib/inventory/typed-number';

describe('parseTypedNumber', () => {
    it.each([
        ['100', 100],
        ['1,5', 1.5],
        ['1.5', 1.5],
        ['1 200,75', 1200.75],
        ['1 200', 1200],
        ['0', 0],
    ])('reads %j as %d', (raw, value) => {
        expect(parseTypedNumber(raw)).toBe(value);
    });

    it('tells an empty field from an unreadable one', () => {
        // Null is "nothing typed" and is a legal price; NaN never is.
        expect(parseTypedNumber('  ')).toBeNull();
        for (const raw of ['abc', '-5', '1,2,3', '1.200,5', '10kg', '1e5', ',', '0x10']) {
            expect(parseTypedNumber(raw)).toBeNaN();
        }
    });
});

describe('similarProducts', () => {
    const items = ['Амониева селитра', 'Калиева селитра', 'Карбамид', 'Дизелово гориво', 'NPK 15-15-15', 'Царевица P9241'].map(
        (name, i) => ({ id: `i${i}`, name }),
    );
    const names = (typed: string) => similarProducts(typed, items).map((i) => i.name);

    it('finds the same product written another way, best first', () => {
        expect(names('амониева селитра')[0]).toBe('Амониева селитра');
        expect(names('Амониева  силитра')[0]).toBe('Амониева селитра');
        expect(names('амониева')).toContain('Амониева селитра');
        expect(names('NPK 15:15:15')).toEqual(['NPK 15-15-15']);
        expect(names('карбамит')).toEqual(['Карбамид']);
    });

    it('stays quiet for a name that is new, or too short to judge', () => {
        expect(names('Пшеница')).toEqual([]);
        expect(names('Ка')).toEqual([]);
        expect(names('')).toEqual([]);
    });

    it('calls two names the same whatever the case, spacing and punctuation', () => {
        expect(sameProductName(' АМОНИЕВА  селитра ', 'Амониева селитра')).toBe(true);
        expect(sameProductName('NPK 15:15:15', 'NPK 15-15-15')).toBe(true);
        expect(sameProductName('Калиева селитра', 'Амониева селитра')).toBe(false);
        // A name of punctuation only is not "the same" as another such name.
        expect(sameProductName('—', '…')).toBe(false);
    });
});
