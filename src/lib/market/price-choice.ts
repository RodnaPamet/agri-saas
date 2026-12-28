/**
 * Which price stands for a crop, in ONE place.
 *
 * The calculator, contracts, «Тенденции», the dashboard card, the strip above a
 * price channel, Админ → Цени and the assistant each show one figure for a crop, and three of them had a rule
 * of their own: on 2026-12-26 «Тенденции» quoted the EC average while the
 * calculator used МЗХ. The phone mirrors this rule in `TrendsModels.swift`.
 *
 * Owner rulings, in the order they apply:
 *
 *   1. ZarnoBorsa's Bulgarian farm-gate price, while it is at most a week old
 *      (2026-12-26: "Every page should choose zarnoborsa first").
 *   2. The price typed on Админ → Цени, until it is cleared (the same day:
 *      "and manual (if available) second"; until then it came first, #1587).
 *   3. The best of the feeds: a fresh price before a stale one, then
 *      ZarnoBorsa, МЗХ, EC, Alpha Vantage (#3136, #3550).
 *
 * Pure and importable from the client: no database, no server module.
 *
 * @module lib/market/price-choice
 */

/** `zarnoborsa-source-key-agrees` holds these to what the ingests write. */
export const SOURCE_ZARNOBORSA = 'zarnoborsa';
export const SOURCE_MZH = 'mzh';
export const SOURCE_EC_AGRIFOOD = 'ec-agrifood';
export const SOURCE_ALPHA_VANTAGE = 'alpha-vantage';
/** `PLATFORM_OVERRIDE_SOURCE`: typed on Админ → Цени. */
export const SOURCE_TYPED = 'platform';

/** The feeds a farmer's grain may be valued against. Never our own listings. */
export const FEED_SOURCES = [
    SOURCE_ZARNOBORSA,
    SOURCE_MZH,
    SOURCE_EC_AGRIFOOD,
    SOURCE_ALPHA_VANTAGE,
] as const;

/**
 * The farm's own market. `region` is a COUNTRY code; the product is
 * single-country by schema (ЕИК, УРН, ЕКАТТЕ), so this is a constant rather
 * than a lookup. No fallback abroad: a Greek farm-gate quote for a Bulgarian
 * farm is a different question answered confidently (#1072).
 */
export const BENCHMARK_REGION = 'BG';

/**
 * EC's national figure, preferred over a named delivery point because a farm
 * is not tied to one depot and the Bulgarian points disagree by tens of euros.
 * Sunflower has none, so this ranks candidates and does not filter them.
 * Matched loosely: the wording is EC's, and they have renamed stages before.
 */
export function isNationalAverage(stage: string | null): boolean {
    return (stage ?? '').trim().toLowerCase().includes('national average');
}

/**
 * How long a source's newest price stays current, in days (#3550). ZarnoBorsa
 * and Alpha Vantage quote every trading day, so a week without a point is a
 * stopped feed; МЗХ and EC publish weekly and a fortnight behind.
 */
export const CURRENT_FOR_DAYS: Readonly<Record<string, number>> = {
    [SOURCE_ZARNOBORSA]: 7,
    [SOURCE_ALPHA_VANTAGE]: 7,
    [SOURCE_MZH]: 21,
    [SOURCE_EC_AGRIFOOD]: 21,
};

/** One series, by its newest price. */
export interface PriceQuote {
    source: string;
    region: string;
    stage: string | null;
    unit: string;
    observedAt: Date;
    /** The last tie-break, so equal rows cannot resolve on input order. */
    id: string;
}

/**
 * Whether a series' `unit` is a price PER TONNE, the only base a crop is
 * compared on.
 *
 * Accepts both spellings in the store: `EUR/t` (ZarnoBorsa, EC, typed prices)
 * and a bare `t` (МЗХ, whose currency lives in its own column). The bare form
 * once failed this test, so МЗХ was never selected however it was ranked.
 *
 * Refused: per-bushel (`USd/bu`), per-1000-litres (`EUR/1000l`), `USD/mt`.
 */
export function isPerTonneUnit(unit: string): boolean {
    return /(^|\/)t$/i.test(unit.trim());
}

/** Which feed leads, lower first. An unknown one is last, not an error. */
function sourceRank(source: string): number {
    if (source === SOURCE_ZARNOBORSA) return 0;
    if (source === SOURCE_MZH) return 1;
    if (source === SOURCE_EC_AGRIFOOD) return 2;
    if (source === SOURCE_ALPHA_VANTAGE) return 3;
    return 4;
}

function stageRank(quote: PriceQuote): number {
    return quote.source === SOURCE_EC_AGRIFOOD && !isNationalAverage(quote.stage) ? 1 : 0;
}

/**
 * ZarnoBorsa's FOB is never a farmer's price: it is what a buyer pays at
 * Varna, separated from the farm gate by haulage. Only EXW counts.
 */
function isFarmerStage(quote: PriceQuote): boolean {
    return quote.source !== SOURCE_ZARNOBORSA || quote.stage === 'EXW';
}

function isCurrent(quote: Pick<PriceQuote, 'source' | 'observedAt'>, now: Date): boolean {
    // Whole days, so a price does not go out of date in the middle of one.
    const age = Math.floor((now.getTime() - quote.observedAt.getTime()) / 86_400_000);
    return age <= (CURRENT_FOR_DAYS[quote.source] ?? 21);
}

/** Below zero when `a` is the better quote. Two dates that tie are common: EC
 *  gives a whole week one date, so every axis must end in the id. */
type Order = (a: PriceQuote, b: PriceQuote) => number;

const currentFirst = (now: Date): Order => (a, b) => Number(isCurrent(b, now)) - Number(isCurrent(a, now));
const newestFirst: Order = (a, b) => b.observedAt.getTime() - a.observedAt.getTime();
const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The feed price that stands for a crop, or null when no feed quotes it per
 * tonne in Bulgaria.
 *
 * In two steps, the best WITHIN each source and then the best ACROSS them. As
 * one comparison over every row the relation is not transitive (stage decides
 * inside a source, rank between them) and six row orders gave three answers.
 */
export function chooseFeedPrice<T>(rows: readonly T[], quoteOf: (row: T) => PriceQuote | null, now: Date): T | null {
    const within: Order = (a, b) =>
        currentFirst(now)(a, b) ||
        stageRank(a) - stageRank(b) ||
        newestFirst(a, b) ||
        text(a.stage ?? '', b.stage ?? '') ||
        text(a.id, b.id);
    // Between two current prices the ranked source wins; between two old ones
    // the newer, so a feed that stopped does not stay the benchmark.
    const across: Order = (a, b) =>
        currentFirst(now)(a, b) ||
        (isCurrent(a, now) ? 0 : newestFirst(a, b)) ||
        sourceRank(a.source) - sourceRank(b.source);

    const best = new Map<string, { row: T; quote: PriceQuote }>();
    for (const row of rows) {
        const quote = quoteOf(row);
        if (!quote || quote.region !== BENCHMARK_REGION) continue;
        if (!(FEED_SOURCES as readonly string[]).includes(quote.source)) continue;
        if (!isPerTonneUnit(quote.unit) || !isFarmerStage(quote)) continue;
        const incumbent = best.get(quote.source);
        if (!incumbent || within(quote, incumbent.quote) < 0) best.set(quote.source, { row, quote });
    }
    return [...best.values()].sort((a, b) => across(a.quote, b.quote))[0]?.row ?? null;
}

/**
 * Whether the chosen feed price stands even where a price is typed: only
 * ZarnoBorsa's does, and only while it is current.
 */
export function beatsTypedPrice(feed: Pick<PriceQuote, 'source' | 'observedAt'>, now: Date): boolean {
    return feed.source === SOURCE_ZARNOBORSA && isCurrent(feed, now);
}

/** A series as `GET /trends/prices` serves it. */
export interface PriceSeriesLike {
    source: string;
    region: string;
    stage: string | null;
    unit: string;
    lastObservedAt: string | null;
    points: readonly { date: string }[];
}

/**
 * The series whose newest price stands for the commodity, out of a prices
 * payload: the same answer the calculator gets from the database. Null when
 * nothing is typed and no feed quotes it per tonne in Bulgaria (diesel, urea,
 * a crop only the EU average covers).
 *
 * `generatedAt` and not the device's clock: the payload may be hours old and a
 * phone's clock days off.
 */
export function choosePriceSeries<T extends PriceSeriesLike>(series: readonly T[], generatedAt: string): T | null {
    const now = new Date(generatedAt);
    const withPoints = series.filter((s) => s.points.length > 0);
    const observedAt = (s: T) => new Date(`${s.lastObservedAt ?? s.points[s.points.length - 1].date}T00:00:00Z`);
    const feed = chooseFeedPrice(
        withPoints,
        (s) => ({
            source: s.source,
            region: s.region,
            stage: s.stage,
            unit: s.unit,
            observedAt: observedAt(s),
            id: `${s.source}|${s.region}|${s.stage ?? ''}`,
        }),
        now,
    );
    if (feed && beatsTypedPrice({ source: feed.source, observedAt: observedAt(feed) }, now)) return feed;
    return withPoints.find((s) => s.source === SOURCE_TYPED) ?? feed;
}
