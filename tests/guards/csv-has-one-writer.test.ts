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

/** They read, store or describe a CSV, and send none. */
const NAMES_THE_TYPE = [
    'src/app-layer/jobs/evidence-import.ts',
    'src/components/ui/file-icon-resolver.ts',
    'src/components/ui/file-upload.tsx',
    'src/lib/openapi/paths/cadastre-reports.paths.ts',
    'src/lib/openapi/paths/inventory.paths.ts',
    'src/lib/openapi/paths/journal.paths.ts',
    'src/lib/openapi/paths/org.paths.ts',
    'src/lib/storage.ts',
    'src/lib/storage/index.ts',
];

describe('a CSV has one writer', () => {
    it('is named as a type in one place that sends, and in those that only read one', () => {
        expect(using(/text\/csv/i)).toEqual(['src/lib/http/csv-response.ts', ...NAMES_THE_TYPE].sort());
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
