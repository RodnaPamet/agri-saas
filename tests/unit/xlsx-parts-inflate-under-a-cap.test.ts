/**
 * An XLSX's XML parts inflate under a TOTAL budget (#3403).
 *
 * ## The regression this exists for
 *
 * `readXlsxSheet` bounded the workbook it was handed — `DEFAULT_MAX_XLSX_BYTES`,
 * 32 MB — and that is the COMPRESSED size. Every part was then read with
 * `async('string')`, which allocates the whole entry, and a worksheet is XML
 * that deflates past 1000:1, so a workbook inside the cap could ask the
 * process for gigabytes. `DEFAULT_MAX_ROWS` does not help: it bounds the rows
 * PARSED, which is after the XML is a string in memory.
 *
 * Found by the guard written for #3389 sweeping `src` rather than only fixing
 * the file that issue named, and it matters more than its sibling did: one of
 * `readXlsxSheet`'s four callers is the ПРЗ register OPERATOR UPLOAD.
 *
 * ## Why the numbers here are small
 *
 * The production budget is 128 MB, derived from the largest workbook the row
 * cap admits. Proving a 128 MB cap with a 128 MB fixture would make CI pay for
 * the arithmetic; the cap is a parameter, so these drive it at a small value,
 * which is the same arithmetic. `tests/unit/spatial/shapefile-unpacked-cap`
 * and `tests/unit/evidence-import-counts-as-it-inflates` take the same
 * approach for the same reason.
 */
import JSZip from 'jszip';

import { parseOwnershipWorkbook } from '@/lib/cadastre/ownership';
import {
    DEFAULT_MAX_XLSX_BYTES,
    DEFAULT_MAX_XLSX_UNPACKED_BYTES,
    DEFAULT_MAX_ROWS,
    readXlsxSheet,
    XlsxError,
} from '@/lib/market/xlsx';

import { withDeclaredSize } from '../helpers/zip-declared-size';

const CAP = 64 * 1024;

/** A minimal readable workbook whose worksheet is padded to `sheetBytes`. */
async function workbook(sheetBytes: number): Promise<Uint8Array> {
    const zip = new JSZip();
    zip.file(
        'xl/workbook.xml',
        '<workbook><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    );
    zip.file(
        'xl/_rels/workbook.xml.rels',
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    );
    // Padded with a comment so the XML stays well-formed at any size.
    const pad = '<!--' + 'x'.repeat(Math.max(0, sheetBytes - 120)) + '-->';
    zip.file(
        'xl/worksheets/sheet1.xml',
        `<worksheet>${pad}<sheetData><row r="1"><c r="A1" t="str"><v>h</v></c></row></sheetData></worksheet>`,
    );
    return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

describe('readXlsxSheet bounds what the parts INFLATE to (#3403)', () => {
    it('reads an ordinary workbook — the positive control', async () => {
        // Everything else here asserts a refusal; a cap that refused this
        // would be indistinguishable from one that works.
        const sheet = await readXlsxSheet(await workbook(512), 'Data', {
            maxUnpackedBytes: CAP,
        });
        expect(sheet.rows.length).toBeGreaterThanOrEqual(0);
    });

    it('refuses a worksheet that inflates past the budget, with an XlsxError', async () => {
        const bytes = await workbook(CAP * 4);
        // Control: the COMPRESSED workbook is far inside the existing cap, so
        // `loadZip` would have let it straight through. This is the case the
        // unpacked budget exists for.
        expect(bytes.byteLength).toBeLessThan(DEFAULT_MAX_XLSX_BYTES / 100);

        await expect(
            readXlsxSheet(bytes, 'Data', { maxUnpackedBytes: CAP }),
        ).rejects.toThrow(XlsxError);
        await expect(
            readXlsxSheet(bytes, 'Data', { maxUnpackedBytes: CAP }),
        ).rejects.toThrow(/inflates past the remaining budget/);
    });

    it('refuses it even when the archive LIES about the size', async () => {
        // The declared size is the archive's own claim; a bomb states a small
        // one. Only the inflate counter can refuse this.
        const honest = Buffer.from(await workbook(CAP * 4));
        const lying = withDeclaredSize(honest, 'xl/worksheets/sheet1.xml', 512);
        const loaded = await JSZip.loadAsync(lying);
        const entry = loaded.files['xl/worksheets/sheet1.xml'] as unknown as {
            _data: { uncompressedSize: number };
        };
        expect(entry._data.uncompressedSize).toBe(512);

        await expect(
            readXlsxSheet(new Uint8Array(lying), 'Data', { maxUnpackedBytes: CAP }),
        ).rejects.toThrow(XlsxError);
    });

    it('the budget is a TOTAL, so several medium parts reach it', async () => {
        // A per-part cap admits four parts each just under it, which is the
        // same memory by another route.
        const each = Math.floor(CAP * 0.45);
        const zip = new JSZip();
        const pad = (n: number) => '<!--' + 'x'.repeat(n) + '-->';
        zip.file('xl/workbook.xml', `<workbook>${pad(each)}<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`);
        zip.file('xl/_rels/workbook.xml.rels', `<Relationships>${pad(each)}<Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`);
        zip.file('xl/worksheets/sheet1.xml', `<worksheet>${pad(each)}<sheetData/></worksheet>`);
        const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

        // No single part is over the cap.
        expect(each).toBeLessThan(CAP);
        await expect(
            readXlsxSheet(bytes, 'Data', { maxUnpackedBytes: CAP }),
        ).rejects.toThrow(/inflates past the remaining budget/);
    });

    it('the default budget accommodates the largest sheet the row cap admits', async () => {
        /*
         * The derivation, asserted rather than left in a comment. 50,000 rows
         * of seven inline-string cells measures 22.9 MB of worksheet XML
         * (measured 2026-12-06), and a shared-string table can be comparable,
         * so the worst legitimate case is ~46 MB.
         *
         * If somebody lowers the default below that, this fails and says why —
         * which is the direction that would start refusing real ПРЗ uploads.
         */
        const MEASURED_WORST_LEGITIMATE = 46 * 1024 * 1024;
        expect(DEFAULT_MAX_XLSX_UNPACKED_BYTES).toBeGreaterThan(MEASURED_WORST_LEGITIMATE);
        // And it is a real bound, not effectively unlimited: an Infinity or a
        // 0 here would read as "capped" while meaning the opposite.
        expect(Number.isFinite(DEFAULT_MAX_XLSX_UNPACKED_BYTES)).toBe(true);
        expect(DEFAULT_MAX_XLSX_UNPACKED_BYTES).toBeGreaterThan(DEFAULT_MAX_XLSX_BYTES);
        // The row cap this is derived FROM is still what it was measured at.
        expect(DEFAULT_MAX_ROWS).toBe(50_000);
    });
});

describe('parseOwnershipWorkbook bounds its NESTED inflate (#3403)', () => {
    /** A КАИС-shaped delivery: a zip containing an xlsx. */
    async function nested(sheetBytes: number): Promise<Buffer> {
        const inner = await workbook(sheetBytes);
        const outer = new JSZip();
        outer.file('ПИ_ownership.xlsx', inner);
        return outer.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    }

    it('reads an ordinary delivery — the positive control', async () => {
        const parsed = await parseOwnershipWorkbook(await nested(256), {
            maxUnpackedBytes: CAP,
        });
        expect(parsed).toHaveProperty('rows');
    });

    it('refuses a delivery whose inner workbook inflates past the budget', async () => {
        // It inflates TWICE — the inner xlsx, then its parts — and both are
        // counted against the one budget.
        await expect(
            parseOwnershipWorkbook(await nested(CAP * 4), { maxUnpackedBytes: CAP }),
        ).rejects.toThrow(/inflates past the remaining budget/);
    });

    it('a delivery with no .xlsx is empty, not an error', async () => {
        // Pre-existing behaviour, asserted so the cap did not change it.
        const outer = new JSZip();
        outer.file('readme.txt', 'nothing here');
        const bytes = await outer.generateAsync({ type: 'nodebuffer' });
        expect(await parseOwnershipWorkbook(bytes, { maxUnpackedBytes: CAP })).toEqual({
            headers: [],
            rows: [],
        });
    });
});
