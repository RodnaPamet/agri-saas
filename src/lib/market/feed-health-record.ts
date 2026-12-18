/**
 * What each market price feed's last run produced — one Redis key per source,
 * no TTL (#3551).
 *
 * ## The question this answers
 *
 * ZarnoBorsa's trial lapsed around 2026-11-20 and the feed delivered nothing
 * for 29 days while looking healthy. The sidecar kept fetching and parsing
 * perfectly — `rawRows=112, parsedRows=107` — and every row carried
 * `locked: true`, because a lapsed subscription masks the prices while the
 * page structure still parses. The ingest correctly stored none of it. Nobody
 * was told.
 *
 * `parsedRows: 107` is the SHAPE OF SUCCESS, and `locked` is the
 * discriminator. It sat in a log line that nothing escalates, because this
 * deployment runs no Prometheus/Alertmanager — the live alerting is one GCP
 * uptime check on `/api/readyz`. So the signal belongs where that probe can
 * carry it.
 *
 * ## Why `locked` cannot come from the database
 *
 * A locked fetch writes no rows, so in `MarketPricePoint` a dead subscription
 * and a source with nothing new to say are the SAME observation: no new
 * points. They mean opposite things — one is a bill that went unpaid, the
 * other is a quiet market. Only the job knows which, so only the job can
 * record it. That is the whole reason this record exists rather than the
 * capability reading `max(date)` and calling it a day.
 *
 * ## Nothing here is re-derived
 *
 * Each pull already computes its own reading — `zarnoborsa-pull` carries
 * `locked`, `pointsWritten`, `handoffAgeMinutes`, `verdict` and `reason`
 * precisely so that "`pointsWritten: 0` always comes with enough beside it to
 * say WHY". This stores what the job decided; it does not decide again.
 * `card-health-record` makes the same choice for the same reason — a probe
 * that re-derives the rule is #1664's shape, two spellings whose divergence is
 * silent and where the probe is the half nobody checks.
 *
 * ## One key PER SOURCE, unlike `card-health-record`
 *
 * That file uses a single key because a single job writes it. Here three
 * independently-scheduled jobs report — `zarnoborsa-pull` (3x daily),
 * `mzh-prices-pull` (daily), `market-prices-pull` (weekly) — so one shared key
 * would mean read-modify-write from three writers and a lost update whenever
 * two overlap. Separate keys have no such race and cost the reader one `mget`.
 *
 * ## No TTL, following `mail-canary-record` rather than `worker-heartbeat`
 *
 * Those two are opposite designs on purpose. `worker-heartbeat` lets its key
 * EXPIRE because absence IS its signal. Here absence means "no run has
 * recorded anything since this shipped", a legitimate state on first deploy,
 * and it must stay distinguishable from "a run recorded something and it was a
 * long time ago" — a feed that STOPPED is a different fault from a feed that
 * never reported. A TTL collapses exactly the two states this exists to
 * separate.
 *
 * ## Nothing here is a secret, and that is load-bearing
 *
 * `/api/readyz` is the GCP uptime check's target, reachable unauthenticated
 * from six probe regions, so everything written here is effectively public.
 * The record holds a timestamp, a verdict, two small integers and two
 * booleans. **No price, ever** — which is the same line the pull's own reading
 * draws ("and never a price"). ZarnoBorsa's data is licensed; publishing a
 * quote on an unauthenticated probe would be a disclosure, not a diagnostic.
 *
 * ## Never throws
 *
 * The points are already written by the time this runs. Losing a run's outcome
 * to a monitoring write is not a trade worth making, so a failed write costs
 * one record and the reader tolerates a missed run before it says anything.
 */
import { logger } from '@/lib/observability/logger';

/** A reader narrow enough to pass a double. Mirrors `CardHealthRecordReader`. */
export interface FeedHealthRecordReader {
    get(key: string): Promise<string | null>;
}

/** A writer narrow enough to pass a double. */
export interface FeedHealthRecordWriter {
    set(key: string, value: string): Promise<unknown>;
}

/**
 * The sources this capability watches.
 *
 * Deliberately NOT every value of `MarketPriceSeries.source`: `platform` is
 * the tenant's own noticeboard and `alpha-vantage` / `world-bank` /
 * `ec-agrifood` are reference series with no pull of ours to report. A source
 * belongs here when a JOB IN THIS REPO is responsible for its freshness.
 */
export const WATCHED_FEEDS = ['zarnoborsa', 'mzh', 'market-prices'] as const;
export type WatchedFeed = (typeof WATCHED_FEEDS)[number];

/**
 * How long after its newest run a feed is STALE, per feed, in minutes.
 *
 * Per feed and not one number, because the cadences span 500x — and the
 * threshold is set from the LONGEST LEGITIMATE GAP, not the schedule interval.
 * That distinction is why this is a written table rather than derived from the
 * cron: `market-prices-barchart` runs every twenty minutes between 08:00 and
 * 17:00 on weekdays, so its longest legitimate gap is Friday 17:00 to Monday
 * 08:00 — 63 hours, not 20 minutes. A cron-derived threshold would fire every
 * weekend.
 *
 * `feed-health-is-complete` requires an entry for every watched feed, so a new
 * feed cannot be silently unwatched; the NUMBER is a judgement and stays here.
 */
export const STALE_AFTER_MINUTES: Record<WatchedFeed, number> = {
    // '20 6,11,16 * * *' — longest legitimate gap is 16:20 to 06:20, 14h. Plus
    // a 4h grace so one slow run is not an alarm, while a missed DAY is.
    zarnoborsa: 18 * 60,
    // '40 5 * * *' — daily, so 24h, plus 6h.
    mzh: 30 * 60,
    // '30 5 * * 1' — WEEKLY, so 7 days, plus 2. A threshold tuned for the
    // daily feeds would report this one stale six days out of seven.
    'market-prices': 9 * 24 * 60,
};

export function feedHealthKey(source: WatchedFeed): string {
    return `market:feed-health:${source}`;
}

/** What a pull reports about its own run. No price fields, by contract. */
export interface FeedHealthRecord {
    /** ISO instant the run finished. */
    readonly at: string;
    /** The job's own verdict string, stored rather than re-judged. */
    readonly verdict: string;
    /** Why, when the job said why — e.g. `stale`, `ok`, `unconfigured`. */
    readonly reason?: string;
    /** Rows the run actually stored. Zero is the thing worth explaining. */
    readonly pointsWritten: number;
    /**
     * The subscription is dead while the fetch still works. Only a feed with a
     * paywall can report this; `undefined` means the concept does not apply.
     */
    readonly locked?: boolean;
    /** Age of the handoff file the run consumed, where there is one. */
    readonly handoffAgeMinutes?: number;
}

/** Parse a stored record, tolerating anything that is not one. */
export function parseFeedHealthRecord(raw: string | null): FeedHealthRecord | null {
    if (raw === null || raw.trim().length === 0) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const r = parsed as Record<string, unknown>;
    // `at` and `pointsWritten` are the two the reader cannot do without: a
    // record with no instant cannot be aged, and one with no count cannot say
    // whether the run produced anything.
    if (typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return null;
    if (typeof r.pointsWritten !== 'number' || !Number.isFinite(r.pointsWritten)) return null;
    return {
        at: r.at,
        verdict: typeof r.verdict === 'string' ? r.verdict : 'unknown',
        ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
        pointsWritten: r.pointsWritten,
        ...(typeof r.locked === 'boolean' ? { locked: r.locked } : {}),
        ...(typeof r.handoffAgeMinutes === 'number' && Number.isFinite(r.handoffAgeMinutes)
            ? { handoffAgeMinutes: r.handoffAgeMinutes }
            : {}),
    };
}

/**
 * Record a run's outcome. Never throws — see the docblock.
 *
 * Takes the writer rather than importing one, so the worker's own client is
 * used and a test needs no Redis.
 */
export async function recordFeedHealth(
    redis: FeedHealthRecordWriter | null,
    source: WatchedFeed,
    record: FeedHealthRecord,
): Promise<void> {
    if (!redis) return;
    try {
        await redis.set(feedHealthKey(source), JSON.stringify(record));
    } catch (err) {
        logger.warn('market_feed.health_write_failed', {
            component: 'feed-health-record',
            source,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
