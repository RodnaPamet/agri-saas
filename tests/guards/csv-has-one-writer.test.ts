/**
 * Every CSV a route sends is written by `writeCsv` and sent by `csvResponse`.
 *
 * Four exports each wrote their own, all with commas, which Excel in Bulgaria
 * puts in one column. A fifth would start the same way.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = join(__dirname, '..', '..');
const sources = collectSourceFiles({ roots: ['src'] }).map((file) => ({
    file: file.slice(ROOT.length + 1),
    code: blankNonCode(readFileSync(file, 'utf8'), { strings: false }),
}));

const using = (pattern: RegExp) => sources.filter(({ code }) => pattern.test(code)).map(({ file }) => file).sort();

/** As a header value. An upload's list of accepted types names it with no charset. */
const SENT = /Content-Type['"]?\s*:\s*['"`]text\/csv|text\/csv\s*;\s*charset/i;

describe('a CSV has one writer', () => {
    it('is sent from one place', () => {
        expect(SENT.test(`headers: { 'Content-Type': 'text/csv' }`)).toBe(true);
        expect(using(SENT)).toEqual(['src/lib/http/csv-response.ts']);
    });

    it('is escaped in one place', () => {
        expect(using(/\bescapeCSV\b/)).toEqual(['src/lib/reports/csv-escape.ts', 'src/lib/reports/csv.ts']);
    });

    it('reads every source file, and the exports that use it', () => {
        const exports = using(/\bcsvResponse\(/).filter((f) => f.endsWith('route.ts'));
        console.log(`[csv-has-one-writer] ${sources.length} source files, ${exports.length} routes send a CSV`);
        expect(sources.length).toBeGreaterThan(1500);
        expect(exports.length).toBeGreaterThanOrEqual(4);
    });
});
