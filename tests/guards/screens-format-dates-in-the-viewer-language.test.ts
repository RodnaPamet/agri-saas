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
import * as ts from 'typescript';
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

/**
 * A number formatted by the runtime, or by one language for everybody (#3879).
 *
 * `n.toLocaleString()` with no argument groups the way the SERVER or the
 * browser is set, not the way the farmer chose, and a hard-coded tag is right
 * for half the readers: rent showed "1 234,5" in English. `useNumberFormat()`
 * is the way.
 */
function formatsForNobody(source: string): boolean {
    const code = blankNonCode(source, { strings: false });
    return /(?:\.toLocale(?:Date|Time)?String|Intl\.(?:NumberFormat|DateTimeFormat))\(\s*(?:\)|undefined\b|\[\s*\])/.test(code)
        || /(?:Intl\.(?:NumberFormat|DateTimeFormat)|\.toLocale(?:Date|Time)?String)\(\s*['"`](?:bg|en)(?:-[A-Z]{2})?['"`]/.test(code);
}

/** Not text for a reader. By path, with the reason. */
const NOT_SHOWN: Record<string, string> = {
    'src/app/t/[tenantSlug]/(app)/journal/epord/EpordClient.tsx':
        'ЕПОРД takes one date format in its own form; the parts are read out of a fixed locale and reassembled.',
};

it('no screen formats a number or a date for nobody in particular', () => {
    expect(formatsForNobody('const s = total.toLocaleString();')).toBe(true);
    expect(formatsForNobody('n.toLocaleString(undefined, { maximumFractionDigits: 2 })')).toBe(true);
    expect(formatsForNobody('new Intl.NumberFormat().format(n)')).toBe(true);
    expect(formatsForNobody("new Intl.NumberFormat('bg-BG', { maximumFractionDigits: 2 }).format(n)")).toBe(true);
    expect(formatsForNobody("d.toLocaleDateString('en-GB')")).toBe(true);
    expect(formatsForNobody('new Intl.NumberFormat(locale).format(n)')).toBe(false);
    expect(formatsForNobody('// total.toLocaleString()')).toBe(false);
    const bad = population.filter((f) => formatsForNobody(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(bad.filter((f) => !(f in NOT_SHOWN))).toEqual([]);
    expect(Object.keys(NOT_SHOWN).filter((f) => !bad.includes(f))).toEqual([]);
});

/**
 * `n.toFixed(1)` writes a decimal POINT for everybody, and Bulgarian writes a
 * comma: «Климат» read "2.5 мм" and a chosen file "1.5 MB". `formatFixed` /
 * `formatDecimal` from `useNumberFormat()`, or `formatBytesIn`, are the way.
 *
 * Read from the syntax tree, because what separates text from arithmetic is
 * where the result goes. Not reported:
 *   · `toFixed()` / `toFixed(0)`, which write no decimal point;
 *   · a result parsed straight back, `Number(x.toFixed(4))`: rounding;
 *   · an SVG `translate(…)` / `scale(…)` string, and a `data-*` attribute.
 */
function printsAPoint(source: string, name = 'x.tsx'): string[] {
    // The name decides the grammar: `<T>(x: T) => …` in a `.ts` file is a JSX tag in a `.tsx` one.
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const calls: string[] = [];
    const notText = (call: ts.Node): boolean => {
        let node = call.parent;
        while (ts.isParenthesizedExpression(node)) node = node.parent;
        if (ts.isCallExpression(node)) return /^(?:Number|parseFloat|Number\.parseFloat)$/.test(node.expression.getText());
        if (ts.isPrefixUnaryExpression(node)) return node.operator === ts.SyntaxKind.PlusToken;
        if (ts.isTemplateSpan(node)) return /^(?:translate|scale)\([^)]*$/.test(node.parent.head.text);
        return ts.isJsxExpression(node) && ts.isJsxAttribute(node.parent) && node.parent.name.getText().startsWith('data-');
    };
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node)
            && ts.isPropertyAccessExpression(node.expression)
            && node.expression.name.text === 'toFixed'
            && node.arguments.length > 0
            && node.arguments[0].getText() !== '0'
            && !notText(node)
        ) {
            calls.push(node.getText());
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return calls;
}

/** A decimal point that is right, by path: the exact calls, and the reason. */
const POINT_ON_PURPOSE: Record<string, { calls: string[]; why: string }> = {
    'src/components/locations/FarmMarkers.tsx': {
        calls: ['point.lat.toFixed(5)', 'point.lon.toFixed(5)'],
        why: 'Coordinates: written with a point in every language, so they can be pasted into a map.',
    },
    'src/components/ui/filter/filter-examples.ts': {
        calls: ['(n / 10).toFixed(1)', '(Number(raw) / 10).toFixed(1)'],
        why: 'A worked example for developers. No screen imports it.',
    },
    'src/components/ui/StatusBreakdown.tsx': {
        calls: ['percent.toFixed(1)'],
        why: 'No screen imports it: the grain pages use `status-breakdown.tsx`.',
    },
};

it('no screen prints a decimal point with toFixed', () => {
    expect(printsAPoint('const s = v.toFixed(digits);')).toEqual(['v.toFixed(digits)']);
    expect(printsAPoint('const s = `${(b / 1024).toFixed(1)} KB`;')).toEqual(['(b / 1024).toFixed(1)']);
    expect(printsAPoint('const s = <p title={v?.toFixed(2)}>{v.toFixed(1)}</p>;')).toHaveLength(2);
    expect(printsAPoint('const s = String(v.toFixed(1));')).toHaveLength(1);
    expect(printsAPoint('const f = <T>(v: T) => v; const s = v.toFixed(1);', 'x.ts')).toHaveLength(1);
    expect(printsAPoint('const s = `${pct.toFixed(0)}% ${n.toFixed()}`;')).toEqual([]);
    expect(printsAPoint('const s = String(Number((dca / 10).toFixed(4))) + (+v.toFixed(2));')).toEqual([]);
    expect(printsAPoint('const s = `translate(${x.toFixed(2)},${y.toFixed(2)})` + `translate(0,${y.toFixed(2)})`;')).toEqual([]);
    expect(printsAPoint('const s = <i data-value={v.toFixed(2)} />;')).toEqual([]);
    expect(printsAPoint('// v.toFixed(1)')).toEqual([]);

    const bad: Record<string, string[]> = {};
    for (const f of population) {
        // An API answer is data: the client that reads it writes the number.
        if (f.startsWith('src/app/api/')) continue;
        const source = fs.readFileSync(path.join(ROOT, f), 'utf8');
        const calls = source.includes('toFixed') ? printsAPoint(source, f) : [];
        if (calls.length > 0) bad[f] = calls;
    }
    // Equality both ways: a new call fails, and so does an entry nobody needs.
    expect(bad).toEqual(Object.fromEntries(Object.entries(POINT_ON_PURPOSE).map(([f, e]) => [f, e.calls])));
});

/**
 * The same point by another road (#3879): `Math.round(v * 10) / 10`, or
 * `trimNumber(v)`, put straight into text. The map wrote "12.5 ha" that way.
 *
 * Only these two shapes, and only where the result IS the text: a JSX child, a
 * template string, or a value handed to a translation. The same rounding in
 * arithmetic, a chart point or a form value is left alone.
 *
 * A bare `{row.quantity}` or `` `${p.areaHa} ha` `` is NOT caught. The syntax
 * does not say whether a name holds a decimal, a whole number or an id, and a
 * list of names reported some 150 places for about 20 real ones. Those are held
 * by the tests that show a screen in both languages.
 */
function roundsIntoText(source: string, name = 'x.tsx'): string[] {
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const isText = (from: ts.Node): boolean => {
        let child = from;
        let node = from.parent;
        while (
            ts.isParenthesizedExpression(node)
            || (ts.isConditionalExpression(node) && node.condition !== child)
            || (ts.isBinaryExpression(node) && /^(?:\?\?|\|\||&&)$/.test(node.operatorToken.getText()))
        ) {
            child = node;
            node = node.parent;
        }
        if (ts.isTemplateSpan(node)) return !/^(?:translate|scale)\([^)]*$/.test(node.parent.head.text);
        if (ts.isJsxExpression(node)) return !ts.isJsxAttribute(node.parent);
        return (
            ts.isPropertyAssignment(node)
            && ts.isCallExpression(node.parent.parent)
            && /^t(?:[A-Z]\w*)?$/.test(node.parent.parent.expression.getText())
        );
    };
    const isRounding = (node: ts.Node): boolean => {
        if (ts.isCallExpression(node)) return node.expression.getText() === 'trimNumber';
        return (
            ts.isBinaryExpression(node)
            && node.operatorToken.kind === ts.SyntaxKind.SlashToken
            && /^10+$/.test(node.right.getText().replace(/_/g, ''))
            && ts.isCallExpression(node.left)
            && node.left.expression.getText() === 'Math.round'
        );
    };
    const visit = (node: ts.Node): void => {
        if (isRounding(node) && isText(node)) found.push(node.getText());
        ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
}

it('no screen rounds a decimal straight into its text', () => {
    expect(roundsIntoText('const s = <p>{Math.round(a * 10) / 10} ha</p>;')).toEqual(['Math.round(a * 10) / 10']);
    expect(roundsIntoText('const s = `${Math.round(a * 1_000) / 1_000} ha`;')).toHaveLength(1);
    expect(roundsIntoText("const s = t('k', { area: a == null ? null : Math.round(a * 100) / 100 });")).toHaveLength(1);
    expect(roundsIntoText('const s = <p>{a != null ? trimNumber(haToDca(a)) : null}</p>;')).toEqual(['trimNumber(haToDca(a))']);
    expect(roundsIntoText('const s = <p>{Math.round(a / b * 100)}%</p>;')).toEqual([]);
    expect(roundsIntoText('const v = Math.round(a * 10) / 10; set({ area: trimNumber(v) });')).toEqual([]);
    expect(roundsIntoText('const s = <Chart value={Math.round(a * 10) / 10} />;')).toEqual([]);
    expect(roundsIntoText('const s = `translate(${Math.round(x * 10) / 10}, 0)`;')).toEqual([]);

    const bad = population
        .filter((f) => !f.startsWith('src/app/api/'))
        .flatMap((f) => {
            const source = fs.readFileSync(path.join(ROOT, f), 'utf8');
            return /Math\.round|trimNumber/.test(source) ? roundsIntoText(source, f).map((call) => `${f}: ${call}`) : [];
        });
    expect(bad).toEqual([]);
});

it('no stale entries', () => {
    expect(Object.keys(FIXED_ON_PURPOSE).filter((f) => !found.includes(f))).toEqual([]);
});
