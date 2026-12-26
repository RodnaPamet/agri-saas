/**
 * A screen takes its dates from the locale-aware helpers (#3864).
 *
 * The functions `@/lib/format-date` exports are bound to en-GB, so a component
 * importing one shows "16 Apr 2026" to a Bulgarian reader. A client component
 * uses `useDateFormat()` and a server page `getDateFormat()`; both hand back
 * functions with the same names. `formatRelativeTime` is left out: it takes the
 * locale as an argument.
 *
 * A month list typed by hand is the same fault without an import to see: the
 * farm map's image date read "30 Jun" that way.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');
const ENGLISH_HELPERS =
    /\b(?:formatDate|formatDateTime|formatDateTimeLong|formatDateShort|formatDateLong|formatDateCompact|formatDateRange)\b/;

/**
 * `src/app` + `src/components` files that mean to be fixed to English, by path
 * and with the reason (an export, a PDF, a log). None today: those live in
 * `src/lib/pdf` and the jobs, outside this population.
 */
const FIXED_ON_PURPOSE: Record<string, string> = {};

/** A named import, a re-export, or the whole namespace, by alias or relative path. */
function importsEnglishHelper(source: string): boolean {
    const clauses = blankNonCode(source, { strings: false }).matchAll(
        /(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s*from\s*['"][^'"]*\/format-date['"]/g,
    );
    return [...clauses].some((m) => m[1].startsWith('*') || ENGLISH_HELPERS.test(m[1]));
}

const population = collectSourceFiles({
    roots: ['src/app', 'src/components'],
    // `.ts` too: a chart helper there exported an English axis label.
    extensions: ['.ts', '.tsx'],
    skipDirs: ['node_modules'],
    floor: 900,
}).map((f) => path.relative(ROOT, f));
/** `'Jan'`, `"January"` or `` `Jan` `` in code: a hand-written month list. */
function spellsEnglishMonths(source: string): boolean {
    return /(['"`])Jan(?:uary)?\1/.test(blankNonCode(source, { strings: false }));
}

const found = population.filter((f) => importsEnglishHelper(fs.readFileSync(path.join(ROOT, f), 'utf8')));

it('the detector sees an import and ignores a comment and the locale-aware hook', () => {
    expect(importsEnglishHelper("import { formatDate } from '@/lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("import {\n  toDate,\n  formatDateLong,\n} from '@/lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("import * as dates from '@/lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("import { formatDateTime as when } from '../../lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("import { formatRelativeTime } from '@/lib/format-date';")).toBe(false);
    expect(importsEnglishHelper("// import { formatDate } from '@/lib/format-date';")).toBe(false);
    expect(importsEnglishHelper("import { useDateFormat } from '@/lib/i18n/use-date-format';")).toBe(false);
});

it('no screen takes an en-GB date helper', () => {
    expect(found.filter((f) => !(f in FIXED_ON_PURPOSE))).toEqual([]);
});

it('no screen spells the months itself', () => {
    expect(spellsEnglishMonths("const m = ['Jan', 'Feb'][d.getUTCMonth()];")).toBe(true);
    expect(spellsEnglishMonths('const m = ["January", "February"];')).toBe(true);
    expect(spellsEnglishMonths("// renders 'Jan' in English")).toBe(false);
    expect(population.filter((f) => spellsEnglishMonths(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual([]);
});

it('no stale entries', () => {
    expect(Object.keys(FIXED_ON_PURPOSE).filter((f) => !found.includes(f))).toEqual([]);
});
