/**
 * Read МЗХ's two yearly counts out of the documents that publish them.
 *
 * No model: the register's table has kept one shape in every «Аграрен доклад»
 * checked (2024, 2025, 2026) and the campaign's closing news one sentence, so
 * each is matched exactly and a document that does not match yields NULL. A
 * number is then checked against ones already trusted (`acceptRegister`,
 * `acceptCampaign`) before anything is stored: a misread column must be
 * refused, because nobody reading the assistant's answer could tell.
 */
import type { SectorFigure } from './survey';

export interface ReadCount {
    readonly period: string;
    readonly value: number;
    readonly areaHa: number | null;
    readonly provisional: boolean;
    readonly asOf: string | null;
}

const MONTHS = [
    'януари', 'февруари', 'март', 'април', 'май', 'юни',
    'юли', 'август', 'септември', 'октомври', 'ноември', 'декември',
] as const;

const monthNumber = (word: string): string | null => {
    const i = MONTHS.indexOf(word.toLowerCase() as (typeof MONTHS)[number]);
    return i < 0 ? null : String(i + 1).padStart(2, '0');
};

const whole = (text: string): number => Number(text.replace(/[^\d]/g, ''));

/**
 * «Таблица ІІ.2. Земеделски стопани, регистрирани по реда на Наредба № 3»:
 * a row of farming years over a row of counts, oldest first. A star marks the
 * year still open, on its heading, its count or both.
 */
export function readRegisteredFarmers(text: string): ReadCount[] | null {
    for (const heading of text.matchAll(/регистрирани\s+по\s+реда\s+на\s+Наредба\s+№\s*3/gi)) {
        const from = (heading.index ?? 0) + heading[0].length;
        const table = text.slice(from, from + 2_000);
        const end = table.search(/Източник/i);
        if (end < 0) continue;
        const body = table.slice(0, end);
        const years = [...body.matchAll(/(20\d\d)\/(20\d\d)\s?(\*?)/g)];
        const counts = [...body.matchAll(/(?<!\d)(\d{2,3}[ \u00a0]\d{3})(?!\d)(\*?)/g)];
        if (years.length < 3 || years.length !== counts.length) continue;
        const consecutive = years.every((y, i) =>
            Number(y[2]) === Number(y[1]) + 1 && (i === 0 || Number(y[1]) === Number(years[i - 1]![1]) + 1));
        if (!consecutive) continue;
        const noted = /Данни\s+към\s+(?:м\.\s*)?([а-я]+)\s+(20\d\d)/i.exec(table.slice(end, end + 300));
        const month = noted ? monthNumber(noted[1]!) : null;
        return years.map((y, i) => {
            const provisional = y[3] === '*' || counts[i]![2] === '*';
            return {
                period: `${y[1]}/${y[2]}`,
                value: whole(counts[i]![1]!),
                areaHa: null,
                provisional,
                asOf: provisional && noted && month ? `${noted[2]}-${month}` : null,
            };
        });
    }
    return null;
}

/** The year whose applications a news title says have closed, or null. */
export function closedCampaignYear(title: string): number | null {
    // Without its first letter: the 2025 title begins with a Latin K.
    if (!/ампания/i.test(title) || !/приключи/i.test(title)) return null;
    const year = /20\d\d/.exec(title);
    return year ? Number(year[0]) : null;
}

/** «Общо 61 326 заявления за подпомагане … директни плащания … обща площ от 3 850 697 ха». */
export function readClosedCampaign(title: string, text: string): (ReadCount & { published: string | null }) | null {
    const year = closedCampaignYear(title);
    if (year === null) return null;
    const total = /общо\s+(\d{2,3}[ \u00a0]\d{3})\s+заявления\s+за\s+подпомагане[^.]{0,80}директни/i.exec(text);
    if (!total) return null;
    const area = /обща\s+площ(?:\s+от)?\s+(\d{1,2}[ \u00a0]\d{3}[ \u00a0]\d{3}(?:[.,]\d+)?)\s*(?:ха|хектар)/i.exec(text);
    const day = /(?:^|\n)\s*(\d{1,2})\s+([а-я]+)\s+(20\d\d)/i.exec(text);
    const month = day ? monthNumber(day[2]!) : null;
    return {
        period: String(year),
        value: whole(total[1]!),
        areaHa: area ? Math.round(Number(area[1]!.replace(/[ \u00a0]/g, '').replace(',', '.'))) : null,
        provisional: false,
        asOf: null,
        published: day && month ? `${day[3]}-${month}-${day[1]!.padStart(2, '0')}` : null,
    };
}

/** The newest survey year among the page's files, or null when it lists none. */
export function newestSurveyYear(html: string): number | null {
    const years = [...html.matchAll(/ifs(20\d\d)/gi)].map((m) => Number(m[1]));
    return years.length === 0 ? null : Math.max(...years);
}

/** A year-on-year change beyond this is a misread before it is news. */
const MAX_CHANGE = 0.2;
const near = (value: number, before: number): boolean => Math.abs(value - before) <= before * MAX_CHANGE;

/**
 * Every report repeats the years before it. At least two finished years must
 * be ones already known, and every one of those must read the same.
 */
export function acceptRegister(read: readonly ReadCount[], known: readonly SectorFigure[]): string | null {
    const trusted = new Map(
        known.filter((k) => k.kind === 'registered-farmers' && !k.provisional).map((k) => [k.period, k.value]),
    );
    const shared = read.filter((r) => !r.provisional && trusted.has(r.period));
    if (shared.length < 2) return 'fewer than two known years to compare with';
    const wrong = shared.find((r) => trusted.get(r.period) !== r.value);
    if (wrong) return `${wrong.period} reads ${wrong.value}, known as ${trusted.get(wrong.period)}`;
    const jump = read.findIndex((r, i) => i > 0 && !near(r.value, read[i - 1]!.value));
    return jump < 0 ? null : `${read[jump]!.period} reads ${read[jump]!.value}, too far from the year before`;
}

/** A campaign has only its own year, so it is held against the nearest known one. */
export function acceptCampaign(read: ReadCount, known: readonly SectorFigure[]): string | null {
    const others = known
        .filter((k) => k.kind === 'direct-payment-applications')
        .sort((a, b) => Math.abs(Number(a.period) - Number(read.period)) - Math.abs(Number(b.period) - Number(read.period)));
    const nearest = others[0];
    if (!nearest) return 'no known campaign to compare with';
    if (!near(read.value, nearest.value)) return `${read.period} reads ${read.value} applications, too far from ${nearest.period}`;
    if (read.areaHa !== null && nearest.areaHa !== null && !near(read.areaHa, nearest.areaHa)) {
        return `${read.period} reads ${read.areaHa} ha, too far from ${nearest.period}`;
    }
    return null;
}
