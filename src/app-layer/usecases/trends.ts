/**
 * Market-price trends read usecase.
 *
 * Serves the GLOBAL MarketPriceSeries/Point cache grouped by (source, region)
 * so the chart can split lines by unit/currency (a BGN listings median and a
 * EUR EC cereal price must never share a Y axis). The response is Redis-cached
 * per (commodity, range) for 6h — the underlying data only refreshes weekly /
 * daily — and degrades to a live DB read on any Redis miss or hiccup.
 *
 * The data is tenant-agnostic (no tenantId), so the caller authenticates as a
 * tenant member but the payload is identical for every tenant.
 *
 * @module app-layer/usecases/trends
 */
import prisma from '@/lib/prisma';
import { localiseSeriesLabel } from '@/lib/market/series-labels';
import { PLATFORM_OVERRIDE_SOURCE as OVERRIDE_SOURCE } from './market-price-overrides';
import { LOCALES, type Locale } from '@/lib/i18n/locales';
import { getCacheRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';
import type { MarketReference } from '@/lib/market/contract-benchmark';
import {
    BENCHMARK_REGION,
    FEED_SOURCES,
    beatsTypedPrice,
    chooseFeedPrice,
    isPerTonneUnit,
} from '@/lib/market/price-choice';
import { cursorWhere, decodeFeedCursor, encodeFeedCursor } from '@/lib/news/feed-cursor';
import {
    RANGE_LOOKBACK_DAYS,
    type TrendCommodity,
    type TrendRange,
    type NewsCategory,
} from '@/app-layer/schemas/trends.schemas';

const CACHE_TTL_SECONDS = 21_600; // 6h — data refreshes weekly/daily
const NEWS_CACHE_TTL_SECONDS = 3_600; // 1h — the news pull runs daily
const MAX_SERIES = 100;
const MAX_POINTS_PER_SERIES = 1000;
const MAX_NEWS = 100;
const COMPONENT = 'trends';

/** Every range the read caches under — the invalidation key space. */
const TREND_RANGES = ['1m', '3m', '1y', 'all'] as const;

export interface TrendPoint {
    date: string; // yyyy-mm-dd
    price: number;
    /** Distinct-tenant sample size (listings series only). */
    count?: number;
}

export interface TrendSeries {
    source: string;
    /**
     * Where the figure was published, or null.
     *
     * Added #3143 after a correction worth recording: asked whether the series
     * carried one, I checked the COLUMN — which is populated, and which
     * `mzh-prices-pull` repoints at the current issue on every run — and said
     * yes. The column was never on the wire, so the client could not have
     * linked its attribution however long it waited. Existing is not mounted:
     * the question was about the payload and the answer described the
     * database.
     *
     * Nullable because most series have none. `ec-agrifood` and
     * `alpha-vantage` are API feeds with no per-series page, and a plausible
     * URL invented for them would be a link that answers a different question
     * from "where does this number come from".
     */
    sourceUrl: string | null;
    region: string;
    stage: string | null;
    unit: string;
    currency: string;
    label: string | null;
    /**
     * Date of the series' most recent observation ANYWHERE (yyyy-mm-dd), not
     * merely the newest point inside the requested range. Without it the
     * client cannot tell a series that reported this week from one that
     * stopped reporting in March: both hand back a `points` array whose last
     * entry looks equally current. The UI needs it for "as of {date}" and for
     * the stale warning.
     */
    lastObservedAt: string | null;
    points: TrendPoint[];
}

export interface TrendPricesResponse {
    commodity: TrendCommodity;
    range: TrendRange;
    /**
     * When this payload was computed (ISO instant). Staleness is
     * `generatedAt − lastObservedAt`, and it must be computed against the
     * SERVER's clock: the response is Redis-cached for 6h and a rural device
     * can be hours off, so deriving "how old is this" from the browser clock
     * would silently mis-state it.
     */
    generatedAt: string;
    series: TrendSeries[];
}

function cutoffFor(range: TrendRange): Date | null {
    const days = RANGE_LOOKBACK_DAYS[range];
    if (days == null) return null;
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - days);
    return d;
}

async function readFromDb(
    commodity: TrendCommodity,
    range: TrendRange,
    locale: Locale,
): Promise<TrendPricesResponse> {
    const cutoff = cutoffFor(range);
    const series = await prisma.marketPriceSeries.findMany({
        // `clearedAt: null` excludes a withdrawn platform override (#1587). A
        // feed series is never cleared — there is nobody to clear it and nothing
        // it would mean — so this filter is a no-op for every source but one,
        // and it is what makes "cleared" and "absent from the payload" the same
        // thing without the rows going anywhere.
        where: { commodity, clearedAt: null },
        take: MAX_SERIES,
        orderBy: [{ source: 'asc' }, { region: 'asc' }, { stage: 'asc' }],
        // `sourceUrl` rides the row that is already being read — no extra
        // query, and nothing else needs it resolved.
        include: {
            points: {
                // Points carry their OWN `clearedAt`, and the series filter
                // above is not sufficient for them. Re-typing after a clear
                // resolves to the same series row by the natural key, so a
                // re-typed series is live again while its previous run's points
                // must stay hidden. Only the point flag can express that.
                where: cutoff
                    ? { date: { gte: cutoff }, clearedAt: null }
                    : { clearedAt: null },
                // NEWEST first, then reversed below. Ascending + `take` hands
                // back the OLDEST 1000 points, so on range='all' a series with
                // a long history had its headline frozen in the past — the
                // "latest" price the tiles read was whatever the cap happened
                // to stop at, potentially years old, presented as current.
                orderBy: { date: 'desc' },
                take: MAX_POINTS_PER_SERIES,
                select: { date: true, price: true, meta: true },
            },
        },
    });

    // ── The override must never be the row the cap drops (#1587) ─────────
    //
    // `take: MAX_SERIES` with `orderBy: source asc` is a position in the
    // alphabet, not a guarantee. `'platform'` sorts between `'manual'` and
    // `'sofia-exchange'`, so a commodity carrying 100 series could truncate the
    // one series whose entire purpose is to outrank the others — and the
    // symptom would be a price silently reverting to the feed, with no error
    // anywhere and nothing in the payload to say a row was dropped.
    //
    // The cap has bitten here before: see the note further down, where 110
    // eligible series against MAX_SERIES = 100 dropped ten arbitrarily and a
    // whole commodity could vanish. That query is farm-wide; this one is scoped
    // to a single commodity, so 100 is generous and this branch should never
    // run in practice. It is written for the case where that stops being true,
    // and it costs ONE extra query only when the result is actually at the cap.
    if (series.length === MAX_SERIES && !series.some((sx) => sx.source === OVERRIDE_SOURCE)) {
        const override = await prisma.marketPriceSeries.findFirst({
            where: { commodity, source: OVERRIDE_SOURCE, clearedAt: null },
            orderBy: [{ region: 'asc' }, { stage: 'asc' }],
            include: {
                points: {
                    where: cutoff
                        ? { date: { gte: cutoff }, clearedAt: null }
                        : { clearedAt: null },
                    orderBy: { date: 'desc' },
                    take: MAX_POINTS_PER_SERIES,
                    select: { date: true, price: true, meta: true },
                },
            },
        });
        // Displace the LAST row rather than appending past the cap, so the
        // response size stays bounded by the same constant it always was.
        if (override) series.splice(MAX_SERIES - 1, 1, override);
    }

    // Newest observation per series REGARDLESS of the range window. It cannot
    // ride along on the `points` include — that relation is already filtered to
    // the window, so on range='1m' the last in-window point would masquerade as
    // the series' latest. One grouped aggregate over the same bounded id set
    // instead of a per-series read (query-shape guardrail D1: no reads in a
    // loop).
    const seriesIds = series.map((s) => s.id);
    const lastDates = new Map<string, Date>();
    if (seriesIds.length > 0) {
        const grouped = await prisma.marketPricePoint.groupBy({
            by: ['seriesId'],
            // A cleared point is a WITHDRAWN typed price (#1587). The points
            // relation above already drops it; without the same filter here a
            // re-typed price showed the withdrawn one's date as its latest.
            where: { seriesId: { in: seriesIds }, clearedAt: null },
            _max: { date: true },
        });
        for (const g of grouped) {
            if (g._max.date) lastDates.set(g.seriesId, g._max.date);
        }
    }

    // A typed price stands until it is cleared (OD77), so the range must not
    // hide it: typed before the window, it arrived with no points, and the feed
    // it replaces on every other screen was drawn instead (#3777). Its newest
    // point only, dated; the rest of its history stays outside the range.
    const typedBefore = series.filter(
        (s) => s.source === OVERRIDE_SOURCE && s.points.length === 0 && lastDates.has(s.id),
    );
    const typedNewest = new Map(
        typedBefore.length === 0
            ? []
            : (
                  await prisma.marketPricePoint.findMany({
                      where: {
                          clearedAt: null,
                          OR: typedBefore.map((s) => ({ seriesId: s.id, date: lastDates.get(s.id)! })),
                      },
                      take: typedBefore.length,
                      select: { seriesId: true, date: true, price: true, meta: true },
                  })
              ).map((p) => [p.seriesId, p] as const),
    );
    const pointsOf = (s: (typeof series)[number]) => {
        const typed = typedNewest.get(s.id);
        return typed ? [typed] : s.points;
    };

    // One resolution per DISTINCT label, not per series: a commodity with 30
    // series carries at most a couple of instruments between them, and this
    // keeps the map below synchronous rather than turning the projection into
    // a Promise.all over every row.
    const localisedLabels = new Map<string, string | null>();
    for (const raw of new Set(series.map((s) => s.label ?? ''))) {
        localisedLabels.set(raw, await localiseSeriesLabel(raw || null, locale));
    }

    const mapped: TrendSeries[] = series
        .map((s) => ({
            source: s.source,
            sourceUrl: s.sourceUrl ?? null,
            region: s.region,
            stage: s.stage,
            // МЗХ stores a bare `t` with its currency beside it. Served as every
            // other per-tonne series is, so they share an axis and a wording.
            unit: s.unit === 't' ? `${s.currency}/t` : s.unit,
            currency: s.currency,
            label: localisedLabels.get(s.label ?? '') ?? null,
            lastObservedAt: lastDates.get(s.id)?.toISOString().slice(0, 10) ?? null,
            // Restore chronological order for the chart + the delta helpers,
            // which both assume points ascend.
            points: [...pointsOf(s)].reverse().map((p) => {
                const count =
                    p.meta && typeof p.meta === 'object' && !Array.isArray(p.meta)
                        ? (p.meta as Record<string, unknown>).count
                        : undefined;
                return {
                    date: p.date.toISOString().slice(0, 10),
                    price: Number(p.price),
                    ...(typeof count === 'number' ? { count } : {}),
                };
            }),
        }))
        .filter((s) => s.points.length > 0);

    return { commodity, range, generatedAt: new Date().toISOString(), series: mapped };
}

/** Read the price trends for one commodity + range, Redis-cached (6h). */
export async function getPriceTrends(
    commodity: TrendCommodity,
    range: TrendRange,
    /**
     * The READER's language. Required, not defaulted: the payload is cached,
     * so a forgotten locale would not merely mis-render one response — it
     * would poison the cache for every later reader of that commodity.
     * `resolveRecipientLocale(user.uiLanguage)` is the caller's source, NOT
     * the request cookie, because a native client sends a bearer token and
     * no cookie and would silently get the unauthenticated default.
     */
    locale: Locale,
): Promise<TrendPricesResponse> {
    // v2: the payload gained `generatedAt` + per-series `lastObservedAt`. A
    // v1 entry deserialises without them, so the UI would render "as of
    // undefined" and treat every series as unjudgeable for up to the 6h TTL.
    // Bumping the version retires those entries instantly.
    // v3: series labels are now localised at read time, so the payload is
    // language-specific and the LOCALE is part of its identity. Without it
    // whichever language asked first would be served to everyone until the
    // TTL expired.
    // v4: МЗХ's bare `t` is served as `EUR/t`.
    const cacheKey = `trends:prices:v4:${locale}:${commodity}:${range}`;
    const redis = getCacheRedis();

    if (redis) {
        try {
            const cached = await redis.get(cacheKey);
            if (cached) return JSON.parse(cached) as TrendPricesResponse;
        } catch {
            /* redis hiccup — fall through to a live DB read */
        }
    }

    const payload = await readFromDb(commodity, range, locale);

    if (redis) {
        try {
            await redis.set(cacheKey, JSON.stringify(payload), 'EX', CACHE_TTL_SECONDS);
        } catch (err) {
            // Non-fatal — the response is already computed, just uncached.
            logger.warn('trends: redis set failed', {
                component: COMPONENT,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return payload;
}

// ── News ──────────────────────────────────────────────────────────────

export interface NewsItem {
    id: string;
    /** Origin feed slug. */
    source: string;
    /** 'market' | 'policy' | 'general'. */
    category: string;
    title: string;
    summary: string | null;
    url: string;
    imageUrl: string | null;
    /** ISO-8601 publish time. */
    publishedAt: string;
    /**
     * Stable ASCII slugs, possibly empty, order not significant.
     *
     * A client must IGNORE a slug it does not recognise rather than error on
     * it: the vocabulary grows on the server, and a client that threw would
     * break on a deploy it knew nothing about. `GET …/trends/news/tags`
     * carries the labels.
     */
    tags: string[];
}

export interface TrendNewsResponse {
    /**
     * The requested filter ('all' when unfiltered).
     *
     * KEPT, and not optional: the installed iOS build decodes it as a required
     * String, so dropping it would break Новини on this deploy. Its purpose
     * also survives the addition of more filters — it echoes what produced
     * this payload so a client can tell a stale response from the one it
     * asked for, which matters MORE once there are three filters to reconcile
     * rather than one.
     */
    category: NewsCategory | 'all';
    /**
     * The tags ACTUALLY APPLIED — sorted, de-duplicated, unknown keys dropped.
     *
     * This is how a client discovers that a stored preference has been
     * renamed away: it asked for `['wheat', 'gone']` and got `['wheat']`.
     * Without the echo it would have to infer that from a feed that looks
     * wider than it expected.
     */
    tags: string[];
    /** The search term applied, or null. Echoed for the same reason. */
    q: string | null;
    items: NewsItem[];
    /** Pass back as `?cursor=` for the next page. `null` at the end. */
    nextCursor: string | null;
}

async function readNewsFromDb(
    category: NewsCategory | 'all',
    limit: number,
    filters: { tags: readonly string[]; q: string | null; cursor: string | null },
): Promise<TrendNewsResponse> {
    const take = Math.min(limit, MAX_NEWS);
    const cursor = decodeFeedCursor(filters.cursor);

    // AND-ed clauses, each omitted when its filter is absent. `tags` is
    // ANY-OF within itself (`hasSome`) — opting into Пшеница and Субсидии
    // means "either", which is what a feed filter means to a reader; all-of
    // would make two choices narrower than one.
    //
    // An EMPTY tag list means unfiltered, never match-nothing. That is the
    // every-key-unrecognised case, and `hasSome: []` matches no rows at all —
    // so a client passing a renamed preference would get an empty feed rather
    // than the full one the contract promises.
    const and: Record<string, unknown>[] = [];
    if (category !== 'all') and.push({ category });
    if (filters.tags.length > 0) and.push({ tags: { hasSome: [...filters.tags] } });
    if (filters.q) {
        and.push({
            OR: [
                { title: { contains: filters.q, mode: 'insensitive' } },
                { summary: { contains: filters.q, mode: 'insensitive' } },
            ],
        });
    }
    const cw = cursorWhere(cursor);
    if (cw) and.push(cw);

    // One past the page, so `nextCursor` is set from whether a further row
    // EXISTS rather than from `rows.length === take` — which is wrong exactly
    // once per feed, on the page that happens to end on the boundary, and
    // hands the reader a cursor to an empty page.
    const rows = await prisma.marketNewsItem.findMany({
        where: and.length > 0 ? { AND: and } : undefined,
        take: take + 1,
        // `id` is the tie-break the cursor's tuple comparison depends on.
        // Without it the sort is unstable across rows sharing a `publishedAt`
        // — four feeds publish on the hour — and a page boundary inside that
        // second would skip or repeat rows.
        orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
        select: {
            id: true,
            source: true,
            category: true,
            title: true,
            summary: true,
            url: true,
            imageUrl: true,
            publishedAt: true,
            tags: true,
        },
    });

    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;

    const items: NewsItem[] = page.map((r) => ({
        id: r.id,
        source: r.source,
        category: r.category,
        title: r.title,
        summary: r.summary,
        url: r.url,
        imageUrl: r.imageUrl,
        publishedAt: r.publishedAt.toISOString(),
        tags: r.tags,
    }));

    const last = page[page.length - 1];
    return {
        category,
        tags: [...filters.tags],
        q: filters.q,
        items,
        nextCursor: hasMore && last ? encodeFeedCursor(last) : null,
    };
}

/** How far back «important» looks — the window the pull ranks (#3473). */
const TOP_NEWS_WINDOW_HOURS = 48;

/**
 * The highest-scored articles of the last 48 hours, then the newest unscored
 * ones to fill the page (#3473). The same filters as the feed; one page.
 *
 * Topped up rather than scored-only, so a pull whose ranking failed (no key,
 * budget spent, a model error) still fills the strip — with the newest, which
 * is what it showed before ranking existed.
 */
async function readTopNewsFromDb(
    category: NewsCategory | 'all',
    limit: number,
    filters: { tags: readonly string[]; q: string | null },
): Promise<TrendNewsResponse> {
    const take = Math.min(limit, MAX_NEWS);
    const since = new Date(Date.now() - TOP_NEWS_WINDOW_HOURS * 3_600_000);
    const and: Record<string, unknown>[] = [{ publishedAt: { gte: since } }];
    if (category !== 'all') and.push({ category });
    if (filters.tags.length > 0) and.push({ tags: { hasSome: [...filters.tags] } });
    if (filters.q) {
        and.push({
            OR: [
                { title: { contains: filters.q, mode: 'insensitive' } },
                { summary: { contains: filters.q, mode: 'insensitive' } },
            ],
        });
    }
    const select = {
        id: true, source: true, category: true, title: true, summary: true,
        url: true, imageUrl: true, publishedAt: true, tags: true,
    } as const;
    const ranked = await prisma.marketNewsItem.findMany({
        where: { AND: [...and, { importance: { not: null } }] },
        orderBy: [{ importance: 'desc' }, { publishedAt: 'desc' }, { id: 'desc' }],
        take,
        select,
    });
    const rest = ranked.length < take
        ? await prisma.marketNewsItem.findMany({
            where: { AND: [...and, { importance: null }] },
            orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
            take: take - ranked.length,
            select,
        })
        : [];
    const items: NewsItem[] = [...ranked, ...rest].map((r) => ({
        id: r.id,
        source: r.source,
        category: r.category,
        title: r.title,
        summary: r.summary,
        url: r.url,
        imageUrl: r.imageUrl,
        publishedAt: r.publishedAt.toISOString(),
        tags: r.tags,
    }));
    return { category, tags: [...filters.tags], q: filters.q, items, nextCursor: null };
}

/**
 * Read the aggregated agri-news feed, newest first, optionally filtered by
 * category, tags and a search term, and paged by an opaque cursor.
 *
 * Redis-cached for 1h — the pull runs daily — degrading to a live DB read on
 * any miss or hiccup. Tenant-agnostic payload (`MarketNewsItem` carries no
 * tenantId), which is what makes one cache entry serveable to every reader.
 *
 * ## EVERY filter is in the cache key
 *
 * This is the single most dangerous line in the Новини work and the contract
 * says so: adding a parameter to the query WITHOUT adding it to the key
 * serves the previous caller's filtered payload to the next one. It fails as
 * a wrong answer, not as an error — reader B asks for all news and receives
 * reader A's wheat-only feed, for up to an hour, with nothing logged.
 *
 * `tags` is sorted by the schema before it arrives, so `wheat,barley` and
 * `barley,wheat` are one entry rather than two.
 *
 * ## `q` BYPASSES the cache
 *
 * The key space of a free-text search is unbounded, so caching per query
 * would churn the cache for one-off searches and evict the hot unfiltered
 * feed that every reader shares. A search is a database read every time. The
 * ETag still applies — it is computed over the response — so a repeated
 * identical search still answers 304 and costs no bytes.
 *
 * `q` is nonetheless part of the key. That is not redundancy: the key is the
 * thing that must be right if the bypass is ever removed, and a key that
 * silently omitted `q` would then serve one reader's search results to
 * another. Cheaper to be correct now than to remember later.
 */
export async function getMarketNews(
    category: NewsCategory | 'all',
    limit: number,
    filters: {
        tags?: readonly string[];
        q?: string | null;
        cursor?: string | null;
        /** #3473 — `important` is the «Начало» top ten. */
        sort?: 'newest' | 'important';
    } = {},
): Promise<TrendNewsResponse> {
    const tags = filters.tags ?? [];
    const q = filters.q ?? null;
    const sort = filters.sort ?? 'newest';
    // A ranked list is one page: a cursor means nothing to it.
    const cursor = sort === 'important' ? null : (filters.cursor ?? null);

    // `sort` is a filter like the others, so it is in the key (see below) —
    // appended for `important` only, so every existing newest-first key is
    // byte-identical to what it was.
    const cacheKey = `trends:news:v1:${category}:${tags.join(',')}:${q ?? ''}:${limit}:${cursor ?? ''}`
        + (sort === 'important' ? ':important' : '');
    // A search is never cached — see the docblock. Resolved to a nullable
    // handle so the read and the write below cannot disagree about it.
    const redis = q == null ? getCacheRedis() : null;

    if (redis) {
        try {
            const cached = await redis.get(cacheKey);
            if (cached) return JSON.parse(cached) as TrendNewsResponse;
        } catch {
            /* redis hiccup — fall through to a live DB read */
        }
    }

    const payload = sort === 'important'
        ? await readTopNewsFromDb(category, limit, { tags, q })
        : await readNewsFromDb(category, limit, { tags, q, cursor });

    if (redis) {
        try {
            await redis.set(cacheKey, JSON.stringify(payload), 'EX', NEWS_CACHE_TTL_SECONDS);
        } catch (err) {
            logger.warn('trends: news redis set failed', {
                component: COMPONENT,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return payload;
}

// ─── Cache invalidation ──────────────────────────────────────────────

/**
 * Drop the cached price payloads for the given commodities.
 *
 * Without this the 20-minute Barchart cron was pure waste. `schedules.ts`
 * runs it every 20 min on trading days for "near-real-time" data, the read
 * caches for 6h, and the pull performed no invalidation — so licensed
 * requests were spent writing rows that no reader would see for up to six
 * hours. The intraday feed was, in effect, a daily one.
 *
 * Invalidating beats a shorter TTL: a per-source TTL would have to be the
 * MINIMUM across sources touching a commodity, which would drop the weekly
 * EC data to the intraday cadence and multiply cold reads for no gain.
 *
 * Best-effort by construction. A Redis hiccup here means a reader sees data
 * up to one TTL old — exactly the status quo, never an error, and never a
 * reason to fail a pull whose rows are already committed.
 */
export async function invalidatePriceTrendsCache(
    commodities: readonly string[],
): Promise<number> {
    const redis = getCacheRedis();
    if (!redis) return 0;
    const wanted = [...new Set(commodities.filter(Boolean))];
    if (wanted.length === 0) return 0;

    // Enumerated rather than SCAN/KEYS: the key space is
    // (commodity x range) and both are small closed sets, so the exact list
    // is cheap to build and carries none of the production hazards of a
    // pattern scan on a shared Redis.
    // Every LOCALE, not just every range — the key gained a locale segment in
    // v3, and an invalidation that swept only one language would leave the
    // others serving pre-invalidation data for the rest of the TTL. That is
    // the failure mode a cache-key change causes in the invalidator rather
    // than in the reader, so it is invisible at the call site that changed.
    const keys = wanted.flatMap((c) =>
        TREND_RANGES.flatMap((r) => LOCALES.map((l) => `trends:prices:v4:${l}:${c}:${r}`)),
    );
    try {
        await redis.del(...keys);
        return keys.length;
    } catch (err) {
        logger.warn('trends: cache invalidation failed', {
            component: COMPONENT,
            keys: keys.length,
            detail: err instanceof Error ? err.message : String(err),
        });
        return 0;
    }
}

// ─── Market references for cross-surface comparison ──────────────────

/**
 * Latest market price per commodity, for benchmarking OWNED numbers against.
 *
 * This is the read that ends Trends' isolation. Nothing outside the trends
 * components consumed market prices, so the product could show a farmer what
 * wheat costs and, on the next screen, a wheat contract — and never put the
 * two in the same sentence. `Contract.commodityCanonical` gave them a join
 * key; this gives them a value.
 *
 * The choice is `@/lib/market/price-choice`, which every other screen uses
 * too. **The own-listings median is excluded** — it is the
 * median asking price on our own noticeboard, so benchmarking a farmer's
 * contract against it would be telling them how they compare to their
 * neighbours' hopes and calling it the market.
 *
 * Global data, no tenant scope. Bounded by the caller's commodity list.
 */
/**
 * The per-tonne price each commodity's FEEDS give, before any typed override.
 *
 * Split out of {@link getMarketReferences} so Админ → Цени can show «От
 * източник» beside a typed price and mean the figure farms get once the typed
 * one is cleared. That screen had a rule of its own (the freshest series of any
 * region), so it named a Greek or EU price no farm was being shown.
 */
export async function getFeedReferences(
    commodities: readonly string[],
    now: Date = new Date(),
): Promise<Map<string, MarketReference>> {
    const wanted = [...new Set(commodities.filter(Boolean))];
    if (wanted.length === 0) return new Map();

    const series = await prisma.marketPriceSeries.findMany({
        where: {
            commodity: { in: wanted },
            // Never our own noticeboard. A source missing from this list is not
            // ranked last, it is never SELECTED.
            source: { in: [...FEED_SOURCES] },
            // The farm's own market. See BENCHMARK_REGION.
            region: BENCHMARK_REGION,
        },
        // A TOTAL ORDER, not decoration. Without it "first row wins" below is
        // whatever the planner returned, so a vacuum or a plan change could
        // move a displayed price with no code change (#1072).
        orderBy: [{ commodity: 'asc' }, { id: 'asc' }],
        take: MAX_SERIES,
        select: {
            id: true,
            commodity: true,
            source: true,
            currency: true,
            unit: true,
            stage: true,
            points: { orderBy: { date: 'desc' }, take: 1, select: { date: true, price: true } },
        },
    });

    // A `take` at or below the eligible population is a SILENT cap — the
    // guardrail budget only looks for a MISSING `take:`, so one that is
    // merely too small is invisible to it. This was live: 110 eligible
    // series against MAX_SERIES = 100, dropping ten arbitrarily, and
    // sunflower had only five series in total so a whole commodity could
    // vanish. Saying so costs one branch and makes the next occurrence
    // findable.
    if (series.length === MAX_SERIES) {
        logger.warn('trends: market-reference query hit its row cap', {
            component: COMPONENT,
            cap: MAX_SERIES,
            commodities: wanted.length,
        });
    }

    const rows = new Map<string, typeof series>();
    for (const s of series) rows.set(s.commodity, [...(rows.get(s.commodity) ?? []), s]);

    const byCommodity = new Map<string, MarketReference>();
    for (const [commodity, mine] of rows) {
        const chosen = chooseFeedPrice(
            mine,
            (s) =>
                s.points[0]
                    ? {
                          source: s.source,
                          region: BENCHMARK_REGION,
                          stage: s.stage,
                          unit: s.unit,
                          observedAt: s.points[0].date,
                          id: s.id,
                      }
                    : null,
            now,
        );
        if (!chosen) continue;
        const [latest] = chosen.points;
        byCommodity.set(commodity, {
            commodity: commodity as MarketReference['commodity'],
            pricePerTonne: Number(latest.price),
            currency: chosen.currency,
            observedAt: latest.date.toISOString().slice(0, 10),
            source: chosen.source,
            stage: chosen.stage,
        });
    }

    return byCommodity;
}

export async function getMarketReferences(
    commodities: readonly string[],
    now: Date = new Date(),
): Promise<Map<string, MarketReference>> {
    const wanted = [...new Set(commodities.filter(Boolean))];
    if (wanted.length === 0) return new Map();

    const byCommodity = await getFeedReferences(wanted, now);

    // ── A typed price SUPPRESSES the feed, unless ZarnoBorsa is current ──
    //
    // Owner ruling 2026-12-26, which replaces "a typed price always wins"
    // (#1587): ZarnoBorsa first, the typed price second. Once ZarnoBorsa has
    // been silent for a week the typed price stands again by itself, until it
    // is cleared.
    //
    // SUPPRESSED, not averaged and not offered alongside as comparable: the
    // house rule is that consumers group by currency or refuse, never blend.
    const overrides = await prisma.marketPriceSeries.findMany({
        where: {
            commodity: { in: wanted },
            source: OVERRIDE_SOURCE,
            // A withdrawn override is not an override. The points of its run are
            // stamped too, so this filter and the point filter below agree.
            clearedAt: null,
        },
        // Deterministic for the same reason as the query above: without a total
        // order, two live override rows for one commodity would resolve to
        // whatever the planner returned. The write path refuses to create that
        // state, so this is a belt on top of a brace rather than the only guard.
        orderBy: [{ commodity: 'asc' }, { id: 'asc' }],
        take: MAX_SERIES,
        select: {
            commodity: true,
            source: true,
            currency: true,
            unit: true,
            stage: true,
            points: {
                where: { clearedAt: null },
                // LATEST by observation DATE, not by write time: a superuser
                // correcting yesterday's figure today must not have the
                // correction beat today's price.
                orderBy: { date: 'desc' },
                take: 1,
                select: { date: true, price: true },
            },
        },
    });

    for (const o of overrides) {
        const latest = o.points[0];
        if (!latest) continue;
        // Per-tonne only, exactly as above. Diesel's override is EUR/l and is
        // excluded here by design — `getMarketReferences` answers "what is a
        // tonne of this crop worth", and the pull job's comment says the same
        // filter is why diesel can never reach it.
        if (!isPerTonneUnit(o.unit)) continue;
        const feed = byCommodity.get(o.commodity);
        if (feed && beatsTypedPrice({ source: feed.source, observedAt: new Date(feed.observedAt) }, now)) continue;

        byCommodity.set(o.commodity, {
            commodity: o.commodity as MarketReference['commodity'],
            pricePerTonne: Number(latest.price),
            currency: o.currency,
            observedAt: latest.date.toISOString().slice(0, 10),
            // The DTO carries the override's own source, non-negotiably. An
            // overridden price that looks like a market price is worse than no
            // override — a farmer is entitled to know which they are seeing.
            source: o.source,
            stage: o.stage,
        });
    }

    return byCommodity;
}
