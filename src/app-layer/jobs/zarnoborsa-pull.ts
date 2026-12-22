/**
 * Read the ZarnoBorsa handoff file and ingest it (#3081).
 *
 * ## The half of the pair that has Prisma
 *
 * The fetch runs in a Playwright container and writes one JSON document,
 * because Playwright may not be in this product's image. This job runs in the
 * worker, where Prisma is, and does the database work. That split is the whole
 * reason there is a file between them.
 *
 * ## It reports `unaudited` for a MISSING file, which is the point
 *
 * A missing file and a file saying "I saw nothing" are different findings, and
 * both are `unaudited` rather than `clean` — the fetch container may not be
 * running, the login may be unset, or the schedule may have drifted. A run
 * that found no file and reported success is how a dead feed reads as a quiet
 * market, and with the owner's full-precedence ruling these figures drive the
 * grain calculator.
 *
 * ## And it refuses a STALE file
 *
 * The handoff is a file, so yesterday's document is still there when today's
 * fetch fails. Re-ingesting it would be harmless to the DATA — points are
 * keyed on their own row dates and upserted — but it would report `clean`
 * about a fetch that never happened, which is the one thing the verdict exists
 * to prevent. So a document older than the window is `unaudited`.
 */
import { readFileSync, openSync, fstatSync, closeSync } from 'fs';
import { dirname, join } from 'path';

import { logger } from '@/lib/observability/logger';
import { recordFeedHealth } from '@/lib/market/feed-health-record';
import { getRedis } from '@/lib/redis';
import { ZarnoBorsaRow } from '@/lib/market/zarnoborsa-parse';
import {
    ZARNOBORSA_FETCH_STATUS_FILE,
    parseFetchStatus,
    type ZarnoBorsaFetchStatus,
} from '@/lib/market/zarnoborsa-fetch-status';

import { ingestZarnoBorsaRows, ZarnoBorsaIngestResult } from './zarnoborsa-ingest';

/** Where the fetch container writes, matching the compose mount. */
export const ZARNOBORSA_HANDOFF = '/var/lib/agrent/zarnoborsa/latest.json';

/**
 * How old a handoff may be and still count as this run's.
 *
 * Nine hours, against reads at 08:00 / 13:00 / 18:00: the widest gap between
 * consecutive reads is five hours (18:00 → 08:00 is fourteen, but that gap
 * spans a night during which no read is expected to be fresh anyway), so nine
 * accepts the most recent read and refuses one that is a whole cycle old.
 * Tighten it when the update pattern is known and the schedule narrows.
 */
export const ZARNOBORSA_MAX_AGE_HOURS = 9;

export interface ZarnoBorsaPullResult extends ZarnoBorsaIngestResult {
    /** Why a run wrote nothing, when it wrote nothing. */
    /**
     * `login_refused` (#3081) replaces `stale` or `no-file` when the fetch's
     * own outcome file says the newest run was refused at the login AFTER the
     * handoff was written — the account, not the site's schedule.
     */
    reason: 'ok' | 'no-file' | 'stale' | 'unreadable' | 'login_refused';
    handoffAgeMinutes: number | null;
    /**
     * Whether the fetched pages were behind the paywall — #3551.
     *
     * `undefined` when no document was read at all (`no-file`, `unreadable`,
     * or a handoff too `stale` to open), and that is NOT the same as `false`.
     * A locked page parses perfectly, so `false` is a positive claim that the
     * prices were visible; asserting it when we never looked is how a dead
     * subscription would read as a healthy one.
     *
     * It was absent from this reading entirely until #3551, which is why a
     * month of locked fetches left no trace here — the sidecar logged `locked`
     * and the ingest acted on it, but the job that reports on both did not
     * carry it.
     */
    locked?: boolean;
}

interface HandoffDoc {
    fetchedAt?: string;
    locked?: boolean;
    rows?: ZarnoBorsaRow[];
    skipped?: number;
}

async function pull(
    now: Date = new Date(),
    path: string = ZARNOBORSA_HANDOFF,
): Promise<ZarnoBorsaPullResult> {
    const blank = (reason: ZarnoBorsaPullResult['reason'], age: number | null): ZarnoBorsaPullResult => ({
        verdict: 'unaudited',
        received: 0, kept: 0, mapped: 0,
        seriesTouched: 0, pointsWritten: 0, unmappedProducts: [],
        // #3126. A run that wrote nothing dropped nothing, and did not fail to
        // drop anything either — so zero and false, not a sentinel.
        cacheKeysInvalidated: 0, cacheInvalidationFailed: false,
        reason, handoffAgeMinutes: age,
    });

    /*
     * NO `existsSync` BEFORE THE READ, and CodeQL was right to call the first
     * version a high-severity TOCTOU: it checked existence, then separately
     * stat'ed and read, so the file could change in between.
     *
     * The window is not theoretical here — the fetch container writes into
     * this volume on its own schedule, so "the file appeared, vanished or was
     * being rewritten between the check and the read" is exactly the race a
     * second process creates.
     *
     * So the existence question is answered by ATTEMPTING the read and
     * reading the error CODE: `ENOENT` is no-file, anything else is
     * unreadable. One decision from one set of syscalls, and strictly more
     * informative than the check it replaces — a permissions failure now
     * reports `unreadable` instead of being mistaken for a present file that
     * failed to parse.
     */
    let doc: HandoffDoc;
    let ageMinutes: number;
    try {
        /*
         * ONE DESCRIPTOR for both the age and the contents.
         *
         * Dropping `existsSync` was not enough, and CodeQL said so again:
         * `statSync(path)` followed by `readFileSync(path)` is still two
         * operations resolving the same name, so the file can change between
         * them — and then the age belongs to one document and the bytes to
         * another. For a reader whose entire job is deciding whether a
         * document is too old to trust, that is the wrong pair to get wrong.
         *
         * `openSync` once, `fstatSync` and `readFileSync` on the DESCRIPTOR:
         * both answers come from the same file, whatever happens to the path
         * afterwards. `openSync` is also what raises `ENOENT`, so the
         * no-file verdict still comes from the attempt rather than a check.
         */
        const fd = openSync(path, 'r');
        try {
            ageMinutes = Math.round((now.getTime() - fstatSync(fd).mtimeMs) / 60_000);
            doc = JSON.parse(readFileSync(fd, 'utf8')) as HandoffDoc;
        } finally {
            closeSync(fd);
        }
    } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'ENOENT') {
            const refusal = refusalNewerThan(path, null, now.getTime());
            const out = blank(refusal ? 'login_refused' : 'no-file', null);
            logger.warn('zarnoborsa_pull.reading', {
                component: 'zarnoborsa-pull', ...out, ...refusalFields(refusal),
            });
            return out;
        }
        // A truncated write, a permissions failure, or malformed JSON is
        // UNREADABLE — not empty. Reporting it as zero rows would be a claim
        // about the market rather than about the file.
        const out = blank('unreadable', null);
        logger.error('zarnoborsa_pull.reading', {
            component: 'zarnoborsa-pull', code: code ?? 'parse', ...out,
        });
        return out;
    }

    if (ageMinutes > ZARNOBORSA_MAX_AGE_HOURS * 60) {
        const handoffWrittenAt = now.getTime() - ageMinutes * 60_000;
        const refusal = refusalNewerThan(path, handoffWrittenAt, now.getTime());
        const out = blank(refusal ? 'login_refused' : 'stale', ageMinutes);
        logger.warn('zarnoborsa_pull.reading', {
            component: 'zarnoborsa-pull', ...out, ...refusalFields(refusal),
        });
        return out;
    }

    /*
     * `Boolean(...)` and NOT `=== true`, which a mutation corrected.
     *
     * The two agree on an ABSENT flag — both read it as not locked, which is
     * what an older fetch bundle predating the field means by saying nothing,
     * and discarding its rows would be wrong.
     *
     * They differ on a TRUTHY NON-TRUE value, and there `=== true` fails in
     * the UNSAFE direction: a paywalled read whose flag serialised as
     * `"false"` or `1` would be treated as unlocked and its August prices
     * ingested. With `Boolean`, anything truthy locks the read — so a
     * malformed flag costs one missed cycle instead of corrupting the figures
     * the grain calculator uses.
     *
     * The mutation that found this swapped the two and left every test green,
     * because the suite only exercised absence. Failing toward "refuse" is the
     * cheap direction, and it is now the one taken.
     */
    const locked = Boolean(doc.locked);
    const result = await ingestZarnoBorsaRows(doc.rows ?? [], { locked });
    const out: ZarnoBorsaPullResult = {
        ...result,
        reason: 'ok',
        handoffAgeMinutes: ageMinutes,
        locked,
    };

    // The READING. Every denominator the ingest produced, plus the file's age
    // and the fetch's own skip count — so `pointsWritten: 0` always comes with
    // enough beside it to say WHY, and never a price.
    const line = {
        component: 'zarnoborsa-pull',
        fetchedAt: doc.fetchedAt ?? null,
        fetchSkipped: doc.skipped ?? null,
        ...out,
    };
    if (out.verdict === 'clean') logger.info('zarnoborsa_pull.reading', line);
    else logger.warn('zarnoborsa_pull.reading', line);

    return out;
}

/**
 * The fetch's own outcome, when it says the login was REFUSED after the
 * handoff was last written (#3081) — otherwise null.
 *
 * Only ever an UPGRADE of a verdict already reached (`stale` / `no-file`),
 * never a reason to refuse a fresh handoff: a fresh document is this run's
 * whatever the status file says. "After the handoff" is what keeps a refusal
 * that was followed by a successful run from being reported: that run wrote
 * both files, and its `ok` replaced the refusal anyway.
 *
 * A refusal must also be RECENT — no older than `ZARNOBORSA_MAX_AGE_HOURS`,
 * the same window that makes a handoff stale. An old refusal is not the
 * current reason: a sidecar that has stopped running altogether writes no
 * status at all, and reporting its last refusal for ever would send an
 * operator to the account when the problem is the container. And a later run
 * that failed for another reason writes `failed` over it (the fetch's generic
 * catch), so it is only ever the NEWEST outcome that can say `login_refused`.
 *
 * Unreadable or malformed means null, so the verdict stays what it was before
 * this file existed rather than a guess about why the fetch failed.
 *
 * No words from the site exist to report: the fetch records the HTTP status
 * and a category from a closed set, and only those reach the log.
 */
function refusalNewerThan(
    handoffPath: string,
    handoffWrittenAtMs: number | null,
    nowMs: number,
): ZarnoBorsaFetchStatus | null {
    let status: ZarnoBorsaFetchStatus | null;
    try {
        status = parseFetchStatus(
            readFileSync(join(dirname(handoffPath), ZARNOBORSA_FETCH_STATUS_FILE), 'utf8'),
        );
    } catch {
        return null;
    }
    if (!status || status.outcome !== 'login_refused') return null;
    const refusedAtMs = Date.parse(status.at);
    if (handoffWrittenAtMs !== null && refusedAtMs <= handoffWrittenAtMs) return null;
    if (nowMs - refusedAtMs > ZARNOBORSA_MAX_AGE_HOURS * 3_600_000) return null;
    return status;
}

function refusalFields(refusal: ZarnoBorsaFetchStatus | null): Record<string, unknown> {
    if (!refusal) return {};
    return {
        refusedAt: refusal.at,
        loginStatus: refusal.loginStatus ?? null,
        refusalCategory: refusal.refusalCategory ?? 'unknown',
    };
}

/**
 * The exported entry point: run the pull, then record its outcome for
 * `/api/readyz`'s `marketFeeds` (#3551).
 *
 * A WRAPPER rather than a write at each `return`, because `pull` has four
 * exits and three of them are the ones that matter — `no-file`, `unreadable`
 * and `stale` are exactly the states a dead feed sits in, so a record written
 * only on the happy path would leave a stopped feed reporting
 * `never_recorded` for ever, which reads as "this was only just deployed".
 * One place where every verdict is decided.
 *
 * `recordFeedHealth` never throws, and the points are already committed by the
 * time it runs, so a monitoring write cannot cost the run its work.
 */
export async function runZarnoBorsaPull(
    now: Date = new Date(),
    path: string = ZARNOBORSA_HANDOFF,
): Promise<ZarnoBorsaPullResult> {
    const out = await pull(now, path);
    await recordFeedHealth(getRedis(), 'zarnoborsa', {
        at: now.toISOString(),
        verdict: out.verdict,
        reason: out.reason,
        pointsWritten: out.pointsWritten,
        ...(out.locked === undefined ? {} : { locked: out.locked }),
        ...(out.handoffAgeMinutes === null
            ? {}
            : { handoffAgeMinutes: out.handoffAgeMinutes }),
    });
    return out;
}
