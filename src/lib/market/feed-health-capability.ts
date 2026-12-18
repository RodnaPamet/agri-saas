/**
 * `/api/readyz`'s `marketFeeds` — whether each price feed is still delivering
 * (#3551).
 *
 * ## WATCHED, not gated
 *
 * #781's posture, and the reason it is the right one here: this endpoint is the
 * GCP uptime check's target, so anything inside `checks`/`failed` can page
 * somebody. A lapsed subscription is not an outage — the application is
 * perfectly healthy and one input has stopped — so it is reported beside the
 * checks and never among them. `capabilities.basemap` is the model, including
 * its rule that a state the scanner cannot classify is reported as such rather
 * than as fine.
 *
 * ## The four states, and why `locked` is not `stale`
 *
 * They look identical in the data — no new points — and mean opposite things.
 * `stale` is a source with nothing new to say; `locked` is a bill that went
 * unpaid while the fetch still works. Collapsing them is the `blind` mistake
 * from #781: a condition the probe cannot tell apart must not be reported as
 * the benign one.
 *
 *   ok             a run reported recently and had a usable input
 *   locked         the subscription is dead; the fetch still parses
 *   refused        a RECENT run rejected its own input — the handoff was
 *                  missing, unreadable or too old. The job ran; the feed did
 *                  not deliver.
 *   stale          the newest run is older than this feed's threshold
 *   never_recorded we looked and no run has ever reported
 *   unknown        we could not look
 *
 * `unknown` and `never_recorded` are separated for `card-health-capability`'s
 * reason: "`unknown` means 'could not look', and we looked". A record that
 * cannot be parsed is `never_recorded`, because what it tells us about the feed
 * is exactly what no record tells us.
 *
 * ## `idle` is a fifth state and it is NOT a fault
 *
 * A run can report recently, store zero points, and be entirely correct —
 * `market-prices-pull` is weekly, and a daily feed whose source published
 * nothing new stores nothing. So `pointsWritten: 0` alone is never a finding
 * here. Only the AGE of the newest run is, plus `locked` where the job says so.
 * Reporting zero-points as a fault was the first design and would have fired
 * on every healthy quiet day — the `kindsDormant` lesson from
 * `card-health-capability`, where "a kind that CANNOT fire is not a shortfall".
 */
import {
    STALE_AFTER_MINUTES,
    WATCHED_FEEDS,
    feedHealthKey,
    parseFeedHealthRecord,
    type FeedHealthRecordReader,
    type WatchedFeed,
} from '@/lib/market/feed-health-record';
import { logger } from '@/lib/observability/logger';

export type FeedState =
    | 'ok'
    | 'locked'
    | 'refused'
    | 'stale'
    | 'never_recorded'
    | 'unknown';

export interface FeedHealth {
    readonly state: FeedState;
    /** ISO instant of the newest run, when one was recorded. */
    readonly at?: string;
    readonly ageMinutes?: number;
    /** The run's own verdict, carried through rather than re-judged. */
    readonly verdict?: string;
    readonly reason?: string;
    readonly pointsWritten?: number;
    /**
     * Age of the input the run consumed, where there is one.
     *
     * Recorded from the start and NOT surfaced until #3551's follow-up, which
     * was the omission that made the first production reading unreadable: a
     * `refused` run says `reason: "stale"` and the only number that explains
     * it — how old the handoff actually was — was being dropped here.
     */
    readonly handoffAgeMinutes?: number;
    /** The threshold this feed was judged against, so the number is visible. */
    readonly staleAfterMinutes: number;
}

export interface MarketFeedsCapability {
    /** The worst state across the feeds — what a single-line alert would read. */
    readonly state: FeedState;
    readonly feeds: Readonly<Record<string, FeedHealth>>;
}

/**
 * Worst-first, so `state` is the one an operator should act on.
 *
 * `locked` ranks above `stale` deliberately: a locked feed is stale too, and
 * saying "stale" about a dead subscription sends somebody to look at the
 * source's publishing schedule instead of at an invoice.
 */
const SEVERITY: readonly FeedState[] = [
    'locked',
    'refused',
    'stale',
    'never_recorded',
    'unknown',
    'ok',
];

function worst(states: readonly FeedState[]): FeedState {
    for (const s of SEVERITY) if (states.includes(s)) return s;
    return 'ok';
}

function judge(
    record: ReturnType<typeof parseFeedHealthRecord>,
    staleAfterMinutes: number,
    now: Date,
): FeedHealth {
    if (record === null) return { state: 'never_recorded', staleAfterMinutes };

    const ageMinutes = Math.max(
        0,
        Math.round((now.getTime() - Date.parse(record.at)) / 60_000),
    );
    const common = {
        at: record.at,
        ageMinutes,
        verdict: record.verdict,
        ...(record.reason === undefined ? {} : { reason: record.reason }),
        pointsWritten: record.pointsWritten,
        ...(record.handoffAgeMinutes === undefined
            ? {}
            : { handoffAgeMinutes: record.handoffAgeMinutes }),
        staleAfterMinutes,
    };

    // `locked` FIRST. A locked feed is also stale once its window passes, and
    // the lock is the actionable half — see SEVERITY above.
    if (record.locked === true) return { state: 'locked', ...common };
    if (ageMinutes > staleAfterMinutes) return { state: 'stale', ...common };

    // A RUN that refused its own input is not `ok`, and reporting it as `ok`
    // was this capability's first production defect. Measured 2026-12-18: the
    // 16:20Z pull reported `reason: "stale"` with `pointsWritten: 0` because
    // the sidecar's login had started failing and the handoff was 21 hours
    // old — and because the RUN was seven minutes old, this returned `ok`.
    //
    // The whole point of storing the job's verdict rather than re-deriving it
    // was to USE it. Ignoring `reason` while carrying it in the payload was
    // the worst of both: a probe that looks informative and answers wrongly.
    //
    // `reason` is the job's own vocabulary and deliberately not enumerated
    // here — anything other than `ok` means the run rejected its input, and a
    // feed whose pull keeps rejecting is not delivering however promptly it
    // runs. A new reason is therefore covered on the day it is added.
    if (record.reason !== undefined && record.reason !== 'ok') {
        return { state: 'refused', ...common };
    }
    return { state: 'ok', ...common };
}

export async function marketFeedsCapability(
    redis: FeedHealthRecordReader | null,
    now: Date = new Date(),
): Promise<MarketFeedsCapability> {
    if (!redis) {
        return {
            state: 'unknown',
            feeds: Object.fromEntries(
                WATCHED_FEEDS.map((f) => [
                    f,
                    { state: 'unknown' as const, staleAfterMinutes: STALE_AFTER_MINUTES[f] },
                ]),
            ),
        };
    }

    const feeds: Record<string, FeedHealth> = {};
    for (const source of WATCHED_FEEDS) {
        const staleAfterMinutes = STALE_AFTER_MINUTES[source satisfies WatchedFeed];
        let raw: string | null;
        try {
            raw = await redis.get(feedHealthKey(source));
        } catch (err) {
            // Per feed, not per capability: one unreadable key must not report
            // the other two as unknown, which would hide a real `locked`.
            logger.warn('market_feed.health_read_failed', {
                component: 'feed-health',
                source,
                error: err instanceof Error ? err.message : String(err),
            });
            feeds[source] = { state: 'unknown', staleAfterMinutes };
            continue;
        }
        feeds[source] = judge(parseFeedHealthRecord(raw), staleAfterMinutes, now);
    }

    return { state: worst(Object.values(feeds).map((f) => f.state)), feeds };
}
