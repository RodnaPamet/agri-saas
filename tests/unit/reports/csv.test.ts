/**
 * The one CSV writer: what Bulgarian and English Excel each need, which text a
 * spreadsheet would spoil, and that our own table reader gets the same table back.
 */
import { csvDay, csvNumber, spreadsheetSpoils, writeCsv, type CsvCell } from '@/lib/reports/csv';
import { readGrid } from '@/lib/tables/read-grid';

const line = (cells: CsvCell[], locale: 'bg' | 'en' = 'bg') => writeCsv([cells], locale).slice(1);

/** The cells as a spreadsheet takes them: a quote counts only at the start of a cell, and what follows the closing one is kept. */
function cellsOf(text: string, separator: string): string[] {
    const cells: string[] = [];
    const cell = new RegExp(`(?:^|(?<=[${separator}\\n]))(?:"((?:[^"]|"")*)(?:"|$))?([^${separator}\\r\\n]*)`, 'g');
    for (const [, quoted = '', rest] of text.matchAll(cell)) cells.push(quoted.replace(/""/g, '"') + rest);
    return cells;
}
/** Starts a formula. Our own `="12"` is one that can only answer 12, or none at all with this file's separator after it. */
const startsFormula = (cell: string) => /^[=+@-]/.test(cell) && !/^="[\d .,:/()+epamг-]+"(?:[;,]|$)/.test(cell);

describe('writeCsv', () => {
    it('Bulgarian: semicolons and a decimal comma; English: commas and a point', () => {
        const row = ['Пшеница', 12.5, -50, 0, null, undefined];
        expect(line(row)).toBe('Пшеница;12,5;-50;0;;');
        expect(line(row, 'en')).toBe('Пшеница,12.5,-50,0,,');
        expect(csvNumber(0.25, 'bg')).toBe('0,25');
        expect(csvNumber(NaN, 'bg')).toBe('');
    });

    it('starts with the UTF-8 mark, ends a line as Windows does, and has no `sep=` line', () => {
        expect(writeCsv([['а'], [], ['б']], 'bg')).toBe('\uFEFFа\r\n\r\nб');
        expect(writeCsv([], 'bg')).toBe('\uFEFF');
    });

    it.each(['bg', 'en'] as const)('%s: a separator, a quote or a line break inside text stays in its cell', (locale) => {
        expect(line(['a;b', 'a,b', 'a"b', 'a\nb'], locale).split(/[;,](?=")/)).toEqual(['"a;b"', '"a,b"', '"a""b"', '"a\nb"']);
    });

    it.each([
        '12-03', '0012', '131071587', '3/4', '68134.1.1', '68134.1', '1E5', '12e+3', '10:30', '10:30 PM', '1 234,5', '10-20-20', '+359 888 123 456', '-5', '(12)',
        '1-MAR', 'MAR1', 'Sept 12', '5 май 2026', 'март 2026', 'МАЙ-12', 'dec 5, 2026', '2026-01-02', ' 12 ', '12.03.2026 г.', '5 май 2026 г.', 'март 2026 г',
    ])('%s is kept as the text it is', (text) => {
        expect(spreadsheetSpoils(text)).toBe(true);
        for (const locale of ['bg', 'en'] as const) expect(line([text], locale)).toBe(`"=""${text}"""`);
    });

    it.each([
        'Пшеница', 'РЕКОЛТА-2026-А', 'L-12-03', '12A', '12 кг', 'Долна нива 5', 'Марков 12', 'Decis 25', 'May', 'не е известно', '35,5 %', '2026-04-26T00:00:00Z', '68134.1.1 (нива)', '', '№ 12',
    ])('%s needs nothing', (text) => {
        expect(spreadsheetSpoils(text)).toBe(false);
        expect(line([text], 'en').replace(/^"|"$/g, '')).toBe(text);
    });

    it('a formula is still disarmed, and never put inside `="…"`', () => {
        expect(line(['=1+1', '@SUM(A1)', '+лв', '-abc'])).toBe("'=1+1;'@SUM(A1);'+лв;'-abc");
        expect(line(['=HYPERLINK("http://evil";"x")'])).toBe(`"'=HYPERLINK(""http://evil"";""x"")"`);
        // Everything that is put there is digits, signs and a month: no quote, no letter that could be a function.
        for (const bad of ['12"&A1&"', '12\n=1', '1;2', '=12', '12-03"', 'SUM(1)', '12&3', '12*3']) expect(spreadsheetSpoils(bad)).toBe(false);
    });

    // The file is for one separator, and a computer may split on the other.
    it.each(['a,=1+1,b', 'a;=1+1;b', 'a,"=1+1&",b', 'a\n@SUM(A1),+x;-y', 'a\t=1'])('%j starts no formula on a computer that splits on the other separator', (text) => {
        for (const locale of ['bg', 'en'] as const) {
            for (const separator of [',', ';', '\t']) {
                expect(cellsOf(line(['Х', text, 'я'], locale), separator).filter(startsFormula)).toEqual([]);
            }
        }
    });

    it('nor do two texts that come together there, in 20,000 seeded rows', () => {
        expect(cellsOf(line(['1,-1+', '&LEN(CHAR(65))&1,x']), ',').filter(startsFormula)).toEqual([]);

        let seed = 7;
        const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
        const text = () => Array.from({ length: 1 + next(7) }, () => '=+-@,;"12.a &\n\t'[next(15)]).join('');
        for (let i = 0; i < 20_000; i += 1) {
            const row = [text(), text(), text()];
            const locale = i % 2 ? 'bg' : 'en';
            for (const separator of [';', ',', '\t']) {
                const found = cellsOf(line(row, locale), separator).filter(startsFormula);
                if (found.length > 0) throw new Error(`${JSON.stringify(row)} ${locale} ${separator}: ${JSON.stringify(found)}`);
            }
        }
    });

    it('leaves text longer than a formula may hold as it is', () => {
        expect(spreadsheetSpoils('1'.repeat(255))).toBe(true);
        expect(line(['1'.repeat(256)])).toBe('1'.repeat(256));
    });

    it('a day stays a date, and what is not a day is only text', () => {
        expect(line([csvDay('2026-04-25'), csvDay(null), csvDay('=1+1'), csvDay('12-03')])).toBe(`2026-04-25;;'=1+1;"=""12-03"""`);
    });
});

describe('our own table reader', () => {
    it.each(['bg', 'en'] as const)('%s: gets the same table back', async (locale) => {
        const texts = ['12-03', '0012', 'МАЙ-12', 'Иван "Ванката"; Петров, ООД', 'Пшеница'];
        const grid = await readGrid(Buffer.from(writeCsv([['Партида', 'ЕИК', 'Код', 'Име', 'Култура', 'Количество'], [...texts, 1234.5]], locale)));
        expect(grid.rows[1]).toEqual([...texts, csvNumber(1234.5, locale)]);
        expect(grid.decimal).toBe(locale === 'bg' ? ',' : '.');
    });
});
