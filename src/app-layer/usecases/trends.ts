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
/** Source slugs eligible to benchmark an owned price. */
/**
 * #3081 — the ZarnoBorsa feed's source key.
 *
 * A LITERAL here rather than an import from `@/app-layer/jobs/zarnoborsa-ingest`,
 * matching how `SOURCE_EC_AGRIFOOD` is spelled directly beside it: this
 * module is a usecase and that one is a job, so importing it would pull a
 * job's module graph into the request path for one string. The two are held in
 * step by `zarnoborsa-source-key-agrees`.
 */
const SOURCE_ZARNOBORSA = 'zarnoborsa';
/**
 * МЗХ's weekly «изкупни цени» (#3136).
 *
 * A LITERAL for the reason the line above is, and held in step with
 * `MZH_SOURCE` by `zarnoborsa-source-key-agrees`, which covers both keys
 * because both carry the same silent-drift exposure: the ingest would keep
 * writing under one spelling while the resolver looked for another, the
 * prices would still appear in «Тенденции», and the reference would quietly
 * stay on the EC average.
 */
const SOURCE_MZH = 'mzh';
const SOURCE_EC_AGRIFOOD = 'ec-agrifood';
const SOURCE_ALPHA_VANTAGE = 'alpha-vantage';

/**
 * The region whose quotes benchmark a farm, and the stage within it.
 *
 * `region` on `MarketPriceSeries` is a COUNTRY code — production carries BG,
 * EL, RO, EU and (for Alpha Vantage) GLOBAL — while `stage` is the delivery
 * point or market stage within it. Both matter, and until #1072 this read
 * filtered on NEITHER.
 *
 * ── Why BG is a constant and not a lookup ──
 *
 * There is no country field to read. `FarmProfile` carries `eik`, `urn`,
 * `registrationEkatte`, `odbhCity` and `agricultureDirectorateCity` — every
 * one a Bulgarian registry concept — so the schema is structurally
 * single-country and a per-tenant country column would be inventing a
 * dimension the product does not have. This constant is the ONE place to
 * change when that stops being true; a lookup would spread the assumption
 * instead of naming it.
 *
 * ── Why no fallback to another country ──
 *
 * Measured on production: the 21 EC wheat series sharing 2026-07-20 span
 * 178.00–250.00 EUR/t, bottom a Bulgarian depot and top a Greek farm gate.
 * Benchmarking a Bulgarian farm against a Greek quote is not a degraded
 * answer, it is a different question answered confidently — the same
 * objection the own-listings median already carries above. A commodity with
 * no BG series therefore yields NO reference, which `grain-net-worth`
 * already surfaces as the `NO_MARKET_PRICE` refusal rather than a silent
 * zero.
 *
 * That also excludes Alpha Vantage, whose region is GLOBAL and whose prices are
 * in USD — so the reference can no longer arrive in a currency the caller did
 * not expect.
 */
const BENCHMARK_REGION = 'BG';

/**
 * The national figure, as EC spells it — verified as the only `stage` value
 * on production matching `%National%`. Preferred over a named delivery point
 * because a farm is not tied to one depot, and the nine Bulgarian points for
 * wheat disagree by tens of euros.
 *
 * Not every commodity has one: wheat, maize and barley do; sunflower's only
 * BG series is `FGATE`. So this ranks candidates, it does not filter them.
 */
const NATIONAL_AVERAGE_STAGE = 'National Average - Not Specified';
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
            unit: s.unit,
            currency: s.currency,
            label: localisedLabels.get(s.label ?? '') ?? null,
            lastObservedAt: lastDates.get(s.id)?.toISOString().slice(0, 10) ?? null,
            // Restore chronological order for the chart + the delta helpers,
            // which both assume points ascend.
            points: [...s.points].reverse().map((p) => {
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
    const cacheKey = `trends:prices:v3:${locale}:${commodity}:${range}`;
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
        TREND_RANGES.flatMap((r) => LOCALES.map((l) => `trends:prices:v3:${l}:${c}:${r}`)),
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
 * Preference order per commodity is deliberate and matches what the Prices
 * tab treats as the headline: the official EC quote first, then the
 * reference benchmark. **The own-listings median is excluded** — it is the
 * median asking price on our own noticeboard, so benchmarking a farmer's
 * contract against it would be telling them how they compare to their
 * neighbours' hopes and calling it the market.
 *
 * Global data, no tenant scope. Bounded by the caller's commodity list.
 */
/**
 * Does a candidate beat the incumbent?
 *
 * Deliberately written as "strictly better on the first axis that differs",
 * with the caller's iteration order as the final tie-break — because the
 * previous version was
 *
 *     candidate.observedAt > existing.observedAt
 *
 * and that NEVER FIRED on this data. EC quotes every series for a week on the
 * same date, so 21 Bulgarian and foreign wheat series shared 2026-07-20 and
 * every comparison was false. The winner was therefore the first row Postgres
 * happened to return, across a 178–250 EUR/t spread, in a figure a farmer
 * plans against (#1072).
 *
 * A strict comparison over data that TIES is not a preference, it is a coin
 * flip wearing one. The fix is two-part and both halves are required: rank on
 * an axis that actually discriminates (the national figure vs a delivery
 * point), and make the residual order deterministic — which the `orderBy` on
 * the query now guarantees, so "first one wins" is stable rather than
 * arbitrary.
 */
/**
 * Which SOURCE leads, lower first (#3081).
 *
 * Owner ruling 2026-11-15: a typed platform price still wins, and ZarnoBorsa
 * fills every crop that is not typed — ahead of the EC national average. The
 * typed price is not ranked here at all: it SUPPRESSES the feed further down
 * (#1587 contract §4), which is a stronger relationship than winning a
 * comparison.
 *
 * Owner ruling 2026-11-16 adds МЗХ ABOVE EC (#3136). It covers the same five
 * commodities as ZarnoBorsa, so in steady state it leads nothing — its value
 * is as the fallback when the ZarnoBorsa fetch is ABSENT, where the
 * alternative was EC's lagging national average.
 *
 * **And when it is STALE, since #3550.** Measured in production 2026-12-18: a
 * ZarnoBorsa series last updated 2026-11-19 was still the benchmark while MZH
 * had points to 2026-12-02, because `isBetter` compared SOURCE first with no
 * staleness term. The owner ruled the same day that a stale source yields
 * (`STALE_AFTER_DAYS`): freshness is compared first, then this rank. An official weekly Bulgarian
 * изкупна figure from САПИ is the better answer to "what are buyers paying
 * here" than an EU-wide national average, which is the comparison the ruling
 * turned on.
 *
 * Corroboration rather than proof, measured 2026-11-16: ZarnoBorsa EXW wheat
 * is 188.65 and the МЗХ figure for the week to 30.09 is 188 — close enough
 * that the fallback does not move the number a farmer sees by much, which is
 * what makes it a safe fallback rather than a different claim.
 *
 * Ranked ABOVE stage, deliberately. ZarnoBorsa quotes EXW and FOB, neither of
 * which is `NATIONAL_AVERAGE_STAGE`, so under the old order every EC national
 * figure would have beaten it on stage alone and the ruling would have had no
 * effect — the series would be stored, shown in «Тенденции», and silently
 * never used as the reference.
 *
 * An unknown source sorts last rather than throwing: a new feed must not
 * become the benchmark by arriving.
 */
function sourceRank(source: string): number {
    if (source === SOURCE_ZARNOBORSA) return 0;
    if (source === SOURCE_MZH) return 1;
    if (source === SOURCE_EC_AGRIFOOD) return 2;
    if (source === SOURCE_ALPHA_VANTAGE) return 3;
    return 4;
}

/**
 * How long a source's newest price stays current, in days (#3550). A feed
 * that stops must stand down: owner ruling 2026-12-18, "stale yields" — the
 * ranked-first source leads only while it is fresh, and a fresher source wins
 * once it is not. Per source, because a daily feed and a weekly one do not go
 * stale at the same rate: ZarnoBorsa and Alpha Vantage quote every trading
 * day, so a week without a point is a stopped feed; МЗХ and EC publish weekly
 * and a fortnight behind, so three weeks is their ordinary lag, not a stop.
 */
export const STALE_AFTER_DAYS: Readonly<Record<string, number>> = {
    [SOURCE_ZARNOBORSA]: 7,
    [SOURCE_ALPHA_VANTAGE]: 7,
    [SOURCE_MZH]: 21,
    [SOURCE_EC_AGRIFOOD]: 21,
};

function isFresh(source: string, observedAt: Date, now: Date): boolean {
    const days = STALE_AFTER_DAYS[source] ?? 21;
    return now.getTime() - observedAt.getTime() <= days * 86_400_000;
}

/**
 * Rank of a series' STAGE within its source — lower is better. EC: the
 * national average first, then any delivery point (see
 * NATIONAL_AVERAGE_STAGE). Every other source has one admitted stage per
 * commodity, so they all rank 0.
 */
function stageRank(source: string, stage: string | null): number {
    if (source === SOURCE_EC_AGRIFOOD) return stage === NATIONAL_AVERAGE_STAGE ? 0 : 1;
    return 0;
}

/**
 * ZarnoBorsa's FOB quote is never a benchmark. FOB is the Black Sea port —
 * what a buyer pays at Varna, separated from the farm gate by haulage — and a
 * fresh FOB used to beat a fresh МЗХ figure on source rank once EXW was a week
 * old (205 instead of 192 for a farmer's grain). Only EXW is admitted, which
 * is what iOS already leads with. FOB stays visible as its own line in
 * «Тенденции»; this decides only what a farmer's grain is valued against.
 */
function isBenchmarkStage(source: string, stage: string | null): boolean {
    return source !== SOURCE_ZARNOBORSA || stage === 'EXW';
}

interface Ranked {
    /** `sourceRank`. */
    source: number;
    stage: number;
    observedAt: Date;
    fresh: boolean;
    /** Series id — the last tie-break, so equal rows cannot resolve on input order. */
    id: string;
}

/**
 * The best series WITHIN one source: fresh, then stage, then the newer date,
 * then the id. A total order, so the answer cannot depend on row order.
 */
function isBetterWithinSource(candidate: Ranked, incumbent: Ranked): boolean {
    if (candidate.fresh !== incumbent.fresh) return candidate.fresh;
    if (candidate.stage !== incumbent.stage) return candidate.stage < incumbent.stage;
    const dc = candidate.observedAt.getTime();
    const di = incumbent.observedAt.getTime();
    if (dc !== di) return dc > di;
    return candidate.id < incumbent.id;
}

/**
 * Between the WINNERS of different sources (#3550, owner ruling 2026-12-18):
 * a fresh price beats a stale one whatever its source; between two fresh
 * prices the ranked source wins (`sourceRank`); between two stale prices the
 * newer wins, then the ranked source — a feed that stopped a month ago must
 * not stay the benchmark, and when nothing fresher exists the stale price is
 * still the answer, dated, as the owner asked.
 *
 * The two comparisons used to be ONE, applied pairwise across every row:
 * stage and date decided within a source while date and rank decided across
 * them, and that relation is not transitive. With every feed stale, three
 * sources and two stages produced a cycle, and six row orders gave three
 * answers. Choosing within each source first and then across the winners
 * makes each step a total order.
 */
function isBetterAcrossSources(candidate: Ranked, incumbent: Ranked): boolean {
    if (candidate.fresh !== incumbent.fresh) return candidate.fresh;
    if (!candidate.fresh) {
        const dc = candidate.observedAt.getTime();
        const di = incumbent.observedAt.getTime();
        if (dc !== di) return dc > di;
    }
    return candidate.source < incumbent.source;
}

/**
 * Whether a series' `unit` is a price PER TONNE — the only base
 * `getMarketReferences` compares on.
 *
 * Accepts both spellings in the store: `EUR/t` (ZarnoBorsa, EC, overrides)
 * and a bare `t` (МЗХ, `MZH_UNIT`, whose currency lives in its own column).
 * The bare form failed the old `/\/t$/i` test, so МЗХ was never SELECTED as a
 * benchmark however its rank was set — the 2026-11-16 and 2026-12-18 rulings
 * were inert. The unit is part of the series' unique key, so the fix is here
 * rather than in the constant: changing it would start a second МЗХ series.
 *
 * Still refused: per-bushel (`USd/bu`), per-1000-litres (`EUR/1000l`), and
 * `USD/mt` — anything whose last segment is not exactly `t`.
 */
export function isPerTonneUnit(unit: string): boolean {
    return /(^|\/)t$/i.test(unit.trim());
}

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
            // Never benchmark against our own noticeboard — see above.
            // #3081 — ZarnoBorsa joins the benchmark set and LEADS it, per
            // the owner's ruling. Still never our own noticeboard.
            // `SOURCE_MZH` belongs in the FILTER as well as in the rank, and
            // the filter is the half that would have been easy to miss: a
            // source absent from here is not ranked last, it is never
            // SELECTED — invisible to the resolver rather than merely
            // outranked, and no amount of ranking would have shown it.
            source: {
                in: [SOURCE_ZARNOBORSA, SOURCE_MZH, SOURCE_EC_AGRIFOOD, SOURCE_ALPHA_VANTAGE],
            },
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

    // Two passes: the best series per (commodity, source), then the best of
    // those per commodity. See `isBetterAcrossSources` for why one pass over
    // every row is not the same thing.
    const perSource = new Map<string, Map<number, { ref: MarketReference; rank: Ranked }>>();
    for (const s of series) {
        const latest = s.points[0];
        if (!latest) continue;
        // Per-tonne only. A per-bushel quote is a different base, and the
        // no-conversion invariant forbids making it look like the same one.
        if (!isPerTonneUnit(s.unit)) continue;
        if (!isBenchmarkStage(s.source, s.stage)) continue;

        const ref: MarketReference = {
            commodity: s.commodity as MarketReference['commodity'],
            pricePerTonne: Number(latest.price),
            currency: s.currency,
            observedAt: latest.date.toISOString().slice(0, 10),
            source: s.source,
            stage: s.stage,
        };
        const rank: Ranked = {
            source: sourceRank(s.source),
            stage: stageRank(s.source, s.stage),
            observedAt: latest.date,
            fresh: isFresh(s.source, latest.date, now),
            id: s.id,
        };
        let bySource = perSource.get(s.commodity);
        if (!bySource) {
            bySource = new Map();
            perSource.set(s.commodity, bySource);
        }
        const incumbent = bySource.get(rank.source);
        if (!incumbent || isBetterWithinSource(rank, incumbent.rank)) {
            bySource.set(rank.source, { ref, rank });
        }
    }

    const byCommodity = new Map<string, MarketReference>();
    for (const [commodity, bySource] of perSource) {
        let best: { ref: MarketReference; rank: Ranked } | undefined;
        for (const entry of bySource.values()) {
            if (!best || isBetterAcrossSources(entry.rank, best.rank)) best = entry;
        }
        if (best) byCommodity.set(commodity, best.ref);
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

    // ── The superuser override SUPPRESSES the feed (#1587 contract §4) ────
    //
    // Owner ruling 2026-10-10: a typed price always wins, for every farm and
    // every surface, until it is cleared. Applied as a post-pass rather than by
    // folding `'platform'` into the admit-list above, and that is deliberate:
    // the ranking in that loop encodes #1072's fix — an `isBetter` that never
    // fired because EC quotes every series for a week on the same date, so the
    // winner across a 178-250 EUR/t spread was whichever row Postgres returned
    // first. An override does not compete on that axis at all; it replaces the
    // result. Mixing it into the comparison would put a hard-won total order at
    // risk to express a rule that has nothing to do with it.
    //
    // SUPPRESSED, not averaged and not offered alongside as comparable. The
    // house rule is that consumers group by currency or refuse, never blend —
    // and urea against the Pink Sheet's USD/mt makes that concrete: preferring
    // one series needs no conversion, combining them needs a rate nobody has.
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
