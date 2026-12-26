/** Which column is which, and what is never read (#3899). */
import { looksLikeEgn } from '@/lib/bg-identifiers';
import { costCategoryNamed, productCategoryNamed } from '@/lib/tables/categories';
import { guessColumns, guessKind, headerRowOf, isTotalRow, withoutPersonalNumbers } from '@/lib/tables/columns';

/** Invented, and valid by its checksum. */
const EGN = Array.from({ length: 10 }, (_, d) => `750101001${d}`).find(looksLikeEgn)!;

describe('columns', () => {
    it('are found by their headings, whatever is written after the word', () => {
        expect(guessColumns('stock', ['№', 'Продукт', 'Количество (кг)', 'Ед. цена, €', 'Стойност', 'Доставчик'])).toEqual({
            product: 1, quantity: 2, unitPrice: 3, totalPrice: 4, supplier: 5,
        });
        expect(guessColumns('costs', ['Дата', 'Вид разход', 'Сума'])).toEqual({ day: 0, category: 1, amount: 2 });
    });

    it('does not take a word for the beginning of another', () => {
        expect(guessColumns('stock', ['Торба'])).toEqual({});
    });

    it('say what the table is', () => {
        expect(guessKind(['Продукт', 'Количество', 'Мярка', 'Цена'])).toBe('stock');
        expect(guessKind(['Дата', 'Сума', 'Доставчик', 'Описание'])).toBe('costs');
        expect(guessKind(['Парцел', 'Култура', 'Землище', 'Местност'])).toBe('fields');
    });

    it('are named under the title of the table', () => {
        expect(headerRowOf([['Наличности към 01.12', ''], ['Продукт', 'Количество'], ['Тор', 5]])).toBe(1);
        expect(headerRowOf([['а', 'б'], [1, 2]])).toBe(0);
    });
});

describe('personal numbers', () => {
    const grid = (rows: string[][]) => ({ rows, lines: rows.map((_, i) => i + 1), decimal: null });

    it('go with their whole column, by its heading or by what is in it', () => {
        const read = withoutPersonalNumbers(grid([['Име', 'ЕГН', 'Номер'], ['А', '1', EGN], ['Б', '', EGN]]), 0);
        expect(read.grid.rows).toEqual([['Име'], ['А'], ['Б']]);
        expect(read.droppedColumns).toBe(2);
    });

    it('are blanked where one stands among other words', () => {
        const read = withoutPersonalNumbers(grid([['Описание', 'Сума'], [`рента ${EGN}`, '10'], ['нафта', '20'], ['тор', '30']]), 0);
        expect(read.grid.rows[1]).toEqual(['рента', '10']);
        expect(read.blankedCells).toBe(1);
        expect(JSON.stringify(read)).not.toContain(EGN);
    });
});

it('a row of totals is not one more record', () => {
    expect(isTotalRow(['Общо:', '', 500])).toBe(true);
    expect(isTotalRow(['', 'ВСИЧКО', 500])).toBe(true);
    expect(isTotalRow(['Общобългарска', 5])).toBe(false);
});

it('categories are read from the words people use', () => {
    expect(['Торове', 'Нафта', 'Заплати м. май', 'Ремонт на комбайн', 'Торби', 'FUEL', 'Друго'].map(costCategoryNamed)).toEqual([
        'FERTILIZER', 'FUEL', 'PAYROLL', 'SERVICE', null, 'FUEL', 'OTHER',
    ]);
    expect(['Семена', 'Подобрител', 'Хербицид', 'Заплати'].map(productCategoryNamed)).toEqual(['SEED', 'AMENDMENT', 'PESTICIDE', null]);
});
