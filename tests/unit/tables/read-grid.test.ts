/** A table file into rows of cells (#3899). */
import JSZip from 'jszip';
import { readGrid, TABLE_MAX_ROWS } from '@/lib/tables/read-grid';

const csv = (text: string) => readGrid(Buffer.from(text, 'utf8'));

async function workbook(rows: string[]): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('xl/workbook.xml', '<workbook><sheets><sheet name="A" r:id="rId1"/></sheets></workbook>');
    zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>`);
    return zip.generateAsync({ type: 'nodebuffer' });
}

describe('readGrid', () => {
    it('reads what Excel in Bulgaria writes: semicolons, windows-1251, a decimal comma', async () => {
        // «тор» in windows-1251.
        const grid = await readGrid(Buffer.concat([Buffer.from([0xf2, 0xee, 0xf0]), Buffer.from(';12,5\r\n')]));
        expect(grid).toEqual({ rows: [['тор', '12,5']], lines: [1], decimal: ',' });
    });

    it('keeps a quoted delimiter, a doubled quote and a line inside a cell', async () => {
        const grid = await csv('a,b\n"x, ""y""\nz",2\n');
        expect(grid.rows).toEqual([['a', 'b'], ['x, "y" z', '2']]);
        expect(grid.decimal).toBe('.');
    });

    it('numbers the rows as the person sees them, and leaves out the empty ones', async () => {
        const grid = await csv('Списък;\n;\nа;б\n');
        expect(grid.lines).toEqual([1, 3]);
        expect(grid.rows).toEqual([['Списък', ''], ['а', 'б']]);
    });

    it('reads a workbook, with its numbers as numbers', async () => {
        const grid = await readGrid(await workbook([
            '<row><c r="A1" t="inlineStr"><is><t>Сума</t></is></c><c r="C1"><v>46000</v></c></row>',
        ]));
        expect(grid.rows).toEqual([['Сума', '', 46000]]);
        expect(grid.decimal).toBeNull();
    });

    it.each([
        ['nothing', '', 'FILE_EMPTY'],
        ['only empty cells', ';;\n;;\n', 'TABLE_EMPTY'],
        ['a picture', '\u0089PNG\u0000\u0001', 'TABLE_NOT_READABLE'],
        ['too many rows', 'a;b\n'.repeat(TABLE_MAX_ROWS + 501), 'TABLE_TOO_LONG'],
        ['too many columns', `${'a;'.repeat(50)}b\n`, 'TABLE_TOO_WIDE'],
    ])('refuses %s', async (_what, text, code) => {
        await expect(csv(text)).rejects.toMatchObject({ code });
    });

    it('refuses an archive that is no workbook, and a cell in the last column there is', async () => {
        await expect(readGrid(Buffer.from('PK\u0003\u0004broken'))).rejects.toMatchObject({ code: 'TABLE_NOT_READABLE' });
        await expect(readGrid(await workbook(['<row><c r="XFD1"><v>1</v></c></row>']))).rejects.toMatchObject({ code: 'TABLE_TOO_WIDE' });
    });
});
