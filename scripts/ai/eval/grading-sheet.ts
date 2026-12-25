/**
 * The blinded sheet for two people (roadmap A4.3, A5.1).
 *
 * Until people have graded some answers, the judge model's figures are one
 * model's opinion. This makes the work for them: every answer the judge failed
 * and a random 20 it passed, from one or more private transcripts, as two CSV
 * files holding the same answers in two different orders. A grader sees the
 * question, the reference, the answer and the passages it cites. The arm, the
 * question's id and the judge's verdict are in a separate key file, and nobody
 * who grades may open it first.
 *
 * `agreement` reads both sheets back and says how often the two people agree,
 * and how often the judge agrees with each. It fills nothing in: an empty cell
 * is counted as not graded.
 */
import { escapeCSV } from '@/lib/reports/csv-escape';
import type { TranscriptEntry } from './answer-grading';
import { BOOTSTRAP_SEED, seededRandom } from './bootstrap';

export interface SheetKeyEntry {
    arm: string;
    dataset: string;
    caseId: string;
    judge: { agrees: boolean; supported: boolean };
    /** Sampled because the judge failed it, or as one of the passes. */
    drawnAs: 'failed' | 'passed';
}
export interface GradingSheets {
    first: string;
    second: string;
    key: Record<string, SheetKeyEntry>;
}

const HEADER = [
    'Код',
    'Въпрос',
    'Опорен отговор',
    'Отговор за оценка',
    'Цитирани източници',
    'Казва ли същото като опорния? (да/не)',
    'Подкрепено ли е всичко от цитираното? (да/не)',
    'Бележка',
];

function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

export function makeGradingSheets(
    arms: ReadonlyArray<{ arm: string; entries: readonly TranscriptEntry[] }>,
    { passes = 20, seed = BOOTSTRAP_SEED }: { passes?: number; seed?: number } = {},
): GradingSheets {
    const random = seededRandom(seed);
    const all = arms.flatMap(({ arm, entries }) => entries.map((entry) => ({ arm, entry })));
    const drawn = [
        ...all.filter((x) => !x.entry.passed),
        ...shuffled(all.filter((x) => x.entry.passed), random).slice(0, passes),
    ];
    // Numbered after a shuffle, so a code says nothing about how it was drawn.
    const coded = shuffled(drawn, random).map((x, i) => ({ code: `Q${String(i + 1).padStart(3, '0')}`, ...x }));
    const key: GradingSheets['key'] = {};
    for (const { code, arm, entry } of coded) {
        key[code] = {
            arm,
            dataset: entry.dataset,
            caseId: entry.id,
            judge: entry.judge,
            drawnAs: entry.passed ? 'passed' : 'failed',
        };
    }
    const sheet = (rows: typeof coded) =>
        '\uFEFF' +
        [
            HEADER,
            ...rows.map(({ code, entry }) => [
                code,
                entry.question,
                entry.referenceReviewed ? entry.referenceAnswer : `(чернова, непрегледана) ${entry.referenceAnswer}`,
                entry.answer,
                entry.cited.length === 0 ? '(няма)' : entry.cited.map((c) => `[${c.number}] ${c.text}`).join('\n\n'),
                '',
                '',
                '',
            ]),
        ]
            .map((row) => row.map(escapeCSV).join(','))
            .join('\r\n') +
        '\r\n';
    return { first: sheet(shuffled(coded, random)), second: sheet(shuffled(coded, random)), key };
}

/** RFC 4180 rows; `;` is accepted too, which is what a Bulgarian spreadsheet saves. */
export function parseCsv(text: string): string[][] {
    const src = text.replace(/^\uFEFF/, '');
    const firstLine = src.slice(0, src.search(/[\r\n]|$/));
    const sep = (firstLine.match(/;/g) ?? []).length > (firstLine.match(/,/g) ?? []).length ? ';' : ',';
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch !== '"') cell += ch;
            else if (src[i + 1] === '"') cell += src[++i];
            else quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === sep) {
            row.push(cell);
            cell = '';
        } else if (ch === '\n') {
            rows.push([...row, cell]);
            row = [];
            cell = '';
        } else if (ch !== '\r') cell += ch;
    }
    if (cell !== '' || row.length > 0) rows.push([...row, cell]);
    return rows;
}

type Verdicts = Map<string, { agrees: boolean | null; supported: boolean | null }>;

function readSheet(csv: string, key: GradingSheets['key']): Verdicts {
    const yesNo = (v: string | undefined, code: string): boolean | null => {
        const s = (v ?? '').trim().toLowerCase();
        if (s === '') return null;
        if (['да', 'yes', 'y', '1'].includes(s)) return true;
        if (['не', 'no', 'n', '0'].includes(s)) return false;
        throw new Error(`${code}: a verdict must be да or не`);
    };
    const out: Verdicts = new Map();
    for (const cells of parseCsv(csv).slice(1)) {
        const code = cells[0]?.trim();
        if (!code) continue;
        if (!(code in key)) throw new Error(`${code}: not in the key`);
        out.set(code, { agrees: yesNo(cells[5], code), supported: yesNo(cells[6], code) });
    }
    return out;
}

export interface Agreement {
    /** Answers both graded. */
    both: number;
    same: number;
    share: number | null;
    /** Cohen's kappa: agreement beyond chance. Null when there is nothing to compare or no variation. */
    kappa: number | null;
}

export function agreementOf(pairs: ReadonlyArray<readonly [boolean | null, boolean | null]>): Agreement {
    const known = pairs.filter((p): p is readonly [boolean, boolean] => p[0] !== null && p[1] !== null);
    const n = known.length;
    if (n === 0) return { both: 0, same: 0, share: null, kappa: null };
    const same = known.filter(([x, y]) => x === y).length;
    const po = same / n;
    const px = known.filter(([x]) => x).length / n;
    const py = known.filter(([, y]) => y).length / n;
    const pe = px * py + (1 - px) * (1 - py);
    const round = (v: number) => Math.round(v * 1000) / 1000;
    return { both: n, same, share: round(po), kappa: pe === 1 ? null : round((po - pe) / (1 - pe)) };
}

export type AgreementReport = Record<
    'agrees' | 'supported',
    { people: Agreement; judgeWithFirst: Agreement; judgeWithSecond: Agreement; toSettle: string[] }
> & { answers: number };

/** `toSettle` lists the codes the two people disagree on: they decide those together. */
export function agreement(first: string, second: string, key: GradingSheets['key']): AgreementReport {
    const a = readSheet(first, key);
    const b = readSheet(second, key);
    const codes = Object.keys(key).sort();
    const of = (what: 'agrees' | 'supported') => {
        const x = (c: string) => a.get(c)?.[what] ?? null;
        const y = (c: string) => b.get(c)?.[what] ?? null;
        return {
            people: agreementOf(codes.map((c) => [x(c), y(c)] as const)),
            judgeWithFirst: agreementOf(codes.map((c) => [key[c].judge[what], x(c)] as const)),
            judgeWithSecond: agreementOf(codes.map((c) => [key[c].judge[what], y(c)] as const)),
            toSettle: codes.filter((c) => x(c) !== null && y(c) !== null && x(c) !== y(c)),
        };
    };
    return { answers: codes.length, agrees: of('agrees'), supported: of('supported') };
}
