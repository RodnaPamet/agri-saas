/**
 * #3081 — the two spellings of the ZarnoBorsa source key must agree.
 *
 * `price-choice.ts` declares the keys as LITERALS rather than importing them
 * from the jobs that write them: it runs in the browser too, and importing
 * would pull a job's module graph there for a string.
 *
 * The cost of the duplication is that the two can drift, and the drift would
 * be SILENT in the worst direction: the ingest would keep writing series under
 * `zarnoborsa` while the reference resolver looked for something else, so the
 * prices would appear in «Тенденции» and the calculator would quietly go on
 * using the EC average. Nothing would fail; the owner's ruling would simply
 * stop holding.
 *
 * Also pins the marker duplication in the extractor, which exists for a
 * harder reason: that function is stringified into a browser page, so a
 * module-scope reference is a `ReferenceError` there — and when that happened,
 * a fail-safe dressed it as a paywall and discarded 110 good rows.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { ZARNOBORSA_SOURCE } from '@/app-layer/jobs/zarnoborsa-ingest';
import { ZARNOBORSA_LOCKED_MARKER } from '@/lib/market/zarnoborsa-extract';
import { MZH_SOURCE } from '@/app-layer/jobs/mzh-prices-pull';
import { PLATFORM_OVERRIDE_SOURCE } from '@/app-layer/usecases/market-price-overrides';
import { FEED_SOURCES, SOURCE_MZH, SOURCE_TYPED, SOURCE_ZARNOBORSA } from '@/lib/market/price-choice';

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('#3081 — duplicated constants stay in step', () => {
    it('the price rule looks for the keys the ingests WRITE', () => {
        expect(SOURCE_ZARNOBORSA).toBe(ZARNOBORSA_SOURCE);
        expect(SOURCE_MZH).toBe(MZH_SOURCE);
        expect(SOURCE_TYPED).toBe(PLATFORM_OVERRIDE_SOURCE);
    });

    it('and the benchmark query SELECTS every one of them', () => {
        // The filter is the half that hides: a source it does not name is
        // invisible to the rule rather than outranked (#3136 shipped so).
        expect(FEED_SOURCES).toEqual(['zarnoborsa', 'mzh', 'ec-agrifood', 'alpha-vantage']);
        expect(read('src/app-layer/usecases/trends.ts')).toContain('source: { in: [...FEED_SOURCES] }');
    });

    it('the extractor inlines the SAME paywall marker it exports', () => {
        const extract = read('src/lib/market/zarnoborsa-extract.ts');
        // The inlined copy inside `isZarnoBorsaLocked`, which must equal the
        // exported constant the fixtures assert against.
        const m = /const marker = '([^']+)';/.exec(extract);
        expect(m).not.toBeNull();
        expect(m?.[1]).toBe(ZARNOBORSA_LOCKED_MARKER);
    });

    it('`isZarnoBorsaLocked` references NO module-scope binding', () => {
        // The rule the module docblock states and that function once broke.
        // It is stringified into the page, so any module-scope name is a
        // ReferenceError there — and the caller's fail-safe turned that into a
        // false paywall for a whole run.
        /*
         * COMMENTS STRIPPED FIRST, and the first version of this test failed
         * on its own docblock: the function explains that it *used* to
         * reference the constant, and a raw match reads that explanation as
         * the defect. A comment hit almost always means the pattern was
         * REMOVED — which is exactly backwards from what the guard is for.
         */
        const extract = blankNonCode(read('src/lib/market/zarnoborsa-extract.ts'));
        const start = extract.indexOf('export function isZarnoBorsaLocked');
        expect(start).toBeGreaterThan(-1);
        const body = extract.slice(start, extract.indexOf('\n}', start));
        // The control: the body must still contain the inlined literal, or
        // this is passing over an empty extraction.
        expect(body).toContain('const marker =');
        expect(body).not.toContain('ZARNOBORSA_LOCKED_MARKER');
    });
});
