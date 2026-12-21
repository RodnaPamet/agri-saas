/**
 * «Ортофотокарта» — МЗХ imagery, flight dates and physical blocks (#2421).
 *
 * Three reads the phone makes: a tile, the flight date for an area, and the
 * ФБ outlines over it. All three come through here so the gate, the year
 * resolution and the cache policy are decided once.
 *
 * @module usecases/ortho-imagery
 */

import type { RequestContext } from '../types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { getCacheRedis } from '@/lib/redis';
import { logger } from '@/lib/observability';
import { notFound } from '@/lib/errors/types';
import { tileTo3857Bbox, tileToLonLatBbox, isTileInBulgaria } from '@/lib/geo/cadastre-tiles';
import { bboxTouchesBulgaria } from '@/lib/geo/ortho-bbox';
import { compareNumberParts, PARTIAL_SEARCH_MAX } from '@/lib/cadastre/search-prefix';
import { ORTHO_BLOCK_LAYER_PREFIX,
    ORTHO_ATTRIBUTION,
    ORTHO_YEARS,
    orthoBlockYearCandidates,
    orthoBlocksYearCacheKey,
    buildOrthoBlocksUrl,
    buildOrthoBlockSearchUrl,
    buildOrthoCoverageUrl,
    buildOrthoTileUrl,
    isBlankOrthoTile,
    isOrthoZoomAllowed,
    orthoCoverageCacheKey,
    orthoTileAbsentKey,
    orthoTileCacheKey,
    orthoFeatureFlightDate,
    resolveOrthoSource,
    type LonLatBbox,
    type OrthoSource,
} from '@/lib/geo/ortho-source';

/** The runtime flag. Dark by default; see `feature-flag-keys.ts`. */
export const ORTHO_FLAG = 'agro.orthophoto';

/** A tile lives a long time: imagery for a past year does not change. */
const TILE_TTL_SECONDS = 604_800; // 7 days

/**
 * A NEGATIVE lives a shorter life than a tile.
 *
 * "No imagery anywhere" is true until the Ministry flies the area again, and
 * a new flight year appears without telling us. A week would mean an area
 * photographed in March is still reported bare in April.
 */
const ABSENT_TTL_SECONDS = 86_400; // 1 day

/**
 * How many years back a blank tile may be chased before the absence is
 * believed (#3091).
 *
 * THREE, which is a cost bound and not a guess about МЗХ. The measured case
 * needed exactly two — coverage chose 2024, 2024 was blank, 2023 had pixels —
 * and three leaves a year of slack for a newly-published year sitting above a
 * blank one, which is what 2025 and `2025_TB` appearing suggests happens.
 *
 * Bounded at all because this runs per TILE on a cache miss: six years across
 * a screenful of tiles is a burst at a government service, and the first
 * non-blank year is cached per-year afterwards so the walk is paid once per
 * tile rather than per request.
 */
const TILE_YEAR_MAX_PROBES = 3;

/** Coverage is per area and changes on the same cadence as a new flight. */
const COVERAGE_TTL_SECONDS = 86_400;

/**
 * The tile cache's bound, and the number a person can read.
 *
 * Redis has no per-prefix size limit, so a TTL alone is not a bound: at z19 a
 * few farms panning around accumulate tiles faster than a 7-day TTL retires
 * them. A counter alongside the entries gives both halves — a ceiling that
 * actually stops, and a figure someone can look at.
 *
 * 200,000 tiles at the ~10 KB measured for a real 256² tile is roughly 2 GB,
 * which is the number to argue with rather than this one. Past the ceiling
 * tiles are still SERVED, just not stored: degrading to a slower map beats
 * evicting someone else's working set or filling the instance.
 */
const TILE_CACHE_MAX_ENTRIES = 200_000;
const TILE_COUNT_KEY = 'ortho:tilecount:v1';

/**
 * Bound on concurrent upstream requests, per server instance.
 *
 * MapKit asks for every visible tile at once — ~15-20 on a cold screen, over
 * one HTTP/2 connection — so misses arrive as a burst, not a trickle. Four at
 * a time clears 20 misses in about 1.5 s at the measured 0.1-0.3 s each,
 * which is inside the phone's 15 s timeout with room to spare, and it keeps a
 * single farm from opening twenty sockets to a government service.
 */
const UPSTREAM_CONCURRENCY = 4;

/**
 * How long a tile request will wait in total before giving up.
 *
 * The phone's own timeout is 15 s with no retry, and its contract is to treat
 * a timeout as retryable but a 204 as final. So holding past its deadline is
 * strictly worse than answering 503: the request dies either way, and only the
 * 503 arrives in time to be read as retryable. 10 s leaves the margin.
 */
const UPSTREAM_BUDGET_MS = 10_000;

let inFlight = 0;
const waiting: Array<() => void> = [];

/** Take an upstream slot, or null when the budget expires first. */
async function acquireSlot(budgetMs: number): Promise<(() => void) | null> {
    if (inFlight < UPSTREAM_CONCURRENCY) {
        inFlight++;
        return releaseOnce();
    }
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            // Drop our waiter so a later release does not hand a slot to a
            // request that has already been answered.
            const i = waiting.indexOf(grant);
            if (i >= 0) waiting.splice(i, 1);
            resolve(null);
        }, budgetMs);
        function grant(): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            inFlight++;
            resolve(releaseOnce());
        }
        waiting.push(grant);
    });
}

/**
 * A release that cannot double-release.
 *
 * Without the guard, a caller that released in both a `finally` and an error
 * path would decrement twice and permanently widen the bound — the failure
 * mode of every hand-rolled semaphore.
 */
function releaseOnce(): () => void {
    let released = false;
    return () => {
        if (released) return;
        released = true;
        inFlight--;
        const next = waiting.shift();
        if (next) next();
    };
}

/** Test seam: the limiter is module state, so a suite must be able to reset it. */
export function __resetOrthoLimiterForTests(): void {
    inFlight = 0;
    waiting.length = 0;
}

/**
 * The gate every ortho read shares.
 *
 * Two refusals, both 404, and both meaning "this surface does not exist here":
 *
 *   - the flag is off for this caller — `assertFeatureEnabled` already answers
 *     404 rather than 403, deliberately, so a dark surface is not
 *     discoverable;
 *   - `ORTHO_WMS_URL` is unset, which is the shipped state until МЗХ answers
 *     the licence enquiry.
 *
 * **The server enforces the flag, not just the client.** The phone hides the
 * map mode when the flag is off, and that is not where the licence position
 * can rest: a stale or modified client would otherwise still be served
 * imagery. The peer argued for this independently and is right.
 */
async function assertOrthoAvailable(ctx: RequestContext): Promise<OrthoSource> {
    await assertFeatureEnabled(ORTHO_FLAG, ctx.userId);
    const src = resolveOrthoSource();
    if (!src) throw notFound('Not found');
    return src;
}

export interface OrthoCoverage {
    /** The newest year with imagery over this area, or null when none has. */
    year: number | null;
    /** `YYYY-MM-DD` in Bulgaria, or null when the source gave no date. */
    flightDate: string | null;
    attribution: string;
}

interface Deps {
    fetchImpl?: typeof fetch;
    /** Injectable clock — the block-year candidates are derived from it. */
    now?: Date;
}

/** One upstream GET, inside the concurrency bound. Null means unavailable. */
async function upstream(
    url: string,
    deps: Deps,
    accept: string,
): Promise<globalThis.Response | null> {
    const release = await acquireSlot(UPSTREAM_BUDGET_MS);
    if (!release) return null;
    try {
        const fetchImpl = deps.fetchImpl ?? fetch;
        // Never forward the caller's cookies: the upstream is a public service
        // and has no business seeing our session.
        return await fetchImpl(url, {
            headers: { Accept: accept },
            signal: AbortSignal.timeout(UPSTREAM_BUDGET_MS),
        });
    } catch {
        return null;
    } finally {
        release();
    }
}

/**
 * The newest year with imagery over `bbox`, from the flight-date polygons.
 *
 * Searched newest-first and STOPS at the first year with a feature, which is
 * the whole point of resolving per area rather than probing per tile: without
 * it, a cold pan of twenty tiles asks six years each.
 *
 * Measured at the probe point (~43.08N 24.40E): `Dates_2023` and `Dates_2020`
 * have coverage, 2025/2024/2022/2021 have none, and the imagery agrees —
 * `Orthoimagery_2023` returns a real tile there while 2025 and 2024 return the
 * blank. So "newest" must mean "newest that COVERS this area": taking the
 * highest year number would have served the blank and, under the 204 rule
 * below, told the phone there is no photograph of land that is photographed.
 */
export async function resolveOrthoCoverage(
    ctx: RequestContext,
    bbox: LonLatBbox,
    deps: Deps = {},
): Promise<OrthoCoverage> {
    const src = await assertOrthoAvailable(ctx);
    const redis = getCacheRedis();
    const key = orthoCoverageCacheKey(bbox);

    if (redis) {
        try {
            const hit = await redis.get(key);
            if (hit) return JSON.parse(hit) as OrthoCoverage;
        } catch {
            /* a Redis hiccup must not cost the answer */
        }
    }

    let found: OrthoCoverage = { year: null, flightDate: null, attribution: ORTHO_ATTRIBUTION };

    // An area outside Bulgaria has no Ministry imagery by definition, so this
    // is a real answer rather than a shortcut — and it keeps us from asking a
    // government service about Greece six times for a farmer who panned too
    // far. Cached like any other negative.
    if (!bboxTouchesBulgaria(bbox)) {
        await cacheCoverage(key, found);
        return found;
    }

    for (const year of ORTHO_YEARS) {
        const res = await upstream(buildOrthoCoverageUrl(src.url, year, bbox), deps, 'application/json');
        // Unavailable is NOT "no coverage": returning null year here would be
        // cached as a fact. Give up and report what we know, uncached.
        if (!res) return found;
        if (!res.ok) continue;
        const json = (await res.json().catch(() => null)) as
            | { features?: Array<{ properties?: Record<string, unknown> }> }
            | null;
        const first = json?.features?.[0];
        if (!first) continue;
        // The key is read OFF THE FEATURE, because the six layers ship four
        // schemas: `Date` on 2022/2023, `FlightDate` on 2025, `DATE` on 2020
        // (#3097). This line said "`Date`, not `FlightDate` — measured", which
        // was true at the one probe point where 2023 happened to cover and
        // false as a general claim — so the newest layer, i.e. the most
        // recently flown land, showed no date at all while the service was
        // holding one under another name.
        found = {
            year,
            flightDate: orthoFeatureFlightDate(first.properties),
            attribution: ORTHO_ATTRIBUTION,
        };
        break;
    }

    await cacheCoverage(key, found);
    return found;
}

async function cacheCoverage(key: string, value: OrthoCoverage): Promise<void> {
    const redis = getCacheRedis();
    if (!redis) return;
    try {
        await redis.set(key, JSON.stringify(value), 'EX', COVERAGE_TTL_SECONDS);
    } catch {
        /* still answered, just uncached */
    }
}

export type OrthoTile =
    /** Imagery. */
    | { kind: 'image'; bytes: Buffer; contentType: string; year: number }
    /**
     * No imagery here, and that is FINAL — answer 204.
     *
     * The phone caches a 204 for the session and draws plain ground, so this
     * must only ever mean "the Ministry has not photographed this", never "we
     * could not find out".
     */
    | { kind: 'absent' }
    /**
     * We could not find out — answer 503.
     *
     * Distinguishing this from `absent` is the single most important decision
     * in this module. The existing cadastre proxy answers 204 for upstream
     * errors too, which is right for MapLibre and wrong here: the phone would
     * cache a transient failure as a permanent absence and show bare ground
     * for the rest of the session. A 503 is retried on the next redraw.
     */
    | { kind: 'unavailable' };

/** Serve one tile, deciding between imagery, a final absence, and a failure. */
export async function fetchOrthoTile(
    ctx: RequestContext,
    z: number,
    x: number,
    y: number,
    deps: Deps = {},
): Promise<OrthoTile> {
    const src = await assertOrthoAvailable(ctx);

    // Structural and geographic bounds first — never a fetch for a tile that
    // cannot hold Bulgarian imagery. Both are final absences: no amount of
    // retrying makes z23 or a tile over Portugal exist here.
    if (!isOrthoZoomAllowed(z)) return { kind: 'absent' };
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
        return { kind: 'absent' };
    }
    if (!isTileInBulgaria(z, x, y)) return { kind: 'absent' };

    const redis = getCacheRedis();
    const absentKey = orthoTileAbsentKey(z, x, y);

    if (redis) {
        try {
            // The negative first: it is the cheaper question and the common
            // answer over two thirds of the country for any given year.
            if (await redis.get(absentKey)) return { kind: 'absent' };
        } catch {
            /* fall through */
        }
    }

    const coverage = await resolveOrthoCoverage(ctx, tileToLonLatBbox(z, x, y), deps);
    if (coverage.year === null) {
        // Nothing covers this area in any year we serve. Cache the negative,
        // or every uncovered tile re-asks six years of WFS forever.
        await rememberAbsent(absentKey);
        return { kind: 'absent' };
    }

    /*
     * THE COVERAGE YEAR IS A HINT, NOT AN ANSWER — #3091.
     *
     * `resolveOrthoCoverage` breaks on the newest year whose
     * `VectorData:Dates_<year>` returns a feature, and that vector answer does
     * NOT predict whether the raster has pixels. Measured against the live
     * service 2026-11-16 over farmland near Plovdiv:
     *
     *     Dates_2024        1 feature   -> coverage chose 2024
     *     Orthoimagery_2024   909 bytes -> the source's BLANK tile
     *     Orthoimagery_2023  7563 bytes -> real pixels, never requested
     *
     * The previous code took the blank as final and cached it, so the map went
     * blank over areas that have imagery one year back, and STAYED blank for
     * the absent key's day-long TTL. That is the owner's "it does not work
     * again": МЗХ publishing a new year — 2025 and 2025_TB are both advertised
     * now — flips a working area to blank with no change on our side.
     *
     * So the fetch walks the coverage year and then OLDER years, and only an
     * absence established across all of them is an absence. The old comment
     * was right about its own case — an edge of a flight block, where no year
     * has pixels — and that case still ends in `rememberAbsent`.
     */
    /*
     * `findIndex` and not `indexOf`, because `ORTHO_YEARS` is `as const` — a
     * readonly tuple of literal types, so `indexOf` demands one of those
     * literals and `coverage.year` is a plain `number` (it can come from a
     * cached value). A cast would have silenced that; comparing with `===`
     * asks the same question honestly and keeps the literal types on the
     * slice below.
     */
    const startAt = ORTHO_YEARS.findIndex((y) => y === coverage.year);
    const candidates = startAt === -1
        // A cached coverage year no longer in ORTHO_YEARS: try the list from
        // the top rather than nothing, so a retired year degrades to a probe
        // instead of a blank map.
        ? [...ORTHO_YEARS].slice(0, TILE_YEAR_MAX_PROBES)
        : ORTHO_YEARS.slice(startAt, startAt + TILE_YEAR_MAX_PROBES);

    let lastContentType: string | null = null;
    for (const year of candidates) {
        const tileKey = orthoTileCacheKey(year, z, x, y);
        if (redis) {
            try {
                const hit = await redis.get(tileKey);
                if (hit) {
                    return {
                        kind: 'image',
                        // Base64 because a Redis string round-trip can corrupt
                        // raw binary under the default encoding — the same
                        // reason the cadastre proxy stores tiles this way.
                        bytes: Buffer.from(hit, 'base64'),
                        contentType: 'image/jpeg',
                        year,
                    };
                }
            } catch {
                /* fall through and fetch */
            }
        }

        const res = await upstream(
            buildOrthoTileUrl(src.url, year, tileTo3857Bbox(z, x, y)),
            deps,
            'image/jpeg,*/*',
        );
        /*
         * UNAVAILABLE STOPS THE WALK rather than moving to the next year.
         *
         * An upstream that is down says nothing about which year has pixels,
         * and continuing would turn one outage into six requests and then
         * report `absent` — caching a fact about the place from a fact about
         * the service. The existing code's comment on the coverage path makes
         * the same distinction.
         */
        if (!res) return { kind: 'unavailable' };
        if (!res.ok) return { kind: 'unavailable' };

        const bytes = Buffer.from(await res.arrayBuffer());
        lastContentType = res.headers.get('content-type');

        if (isBlankOrthoTile(bytes.byteLength)) {
            // This year has no pixels here. Try an older one before concluding
            // anything about the place.
            continue;
        }

        if (redis) {
            try {
                const count = await redis.incr(TILE_COUNT_KEY);
                if (count <= TILE_CACHE_MAX_ENTRIES) {
                    await redis.set(tileKey, bytes.toString('base64'), 'EX', TILE_TTL_SECONDS);
                } else {
                    // Past the ceiling: serve, do not store, and give the
                    // counter back so it reports the cache's size rather than
                    // the number of attempts.
                    await redis.decr(TILE_COUNT_KEY);
                }
            } catch {
                /* served uncached */
            }
        }

        if (year !== coverage.year) {
            /*
             * THE FALLBACK EARNED ITS KEEP HERE, and this is the only line
             * this module logs.
             *
             * It fires exactly when the coverage year was blank and an older
             * year had pixels — the case that used to serve a cached absence
             * and leave the map blank for a day. Rare by construction, so it
             * does not drown; and the flag is cohort-gated to the owner and
             * the testers, so without it nobody learns the fallback ran.
             */
            logger.info('ortho.tile_served_from_older_year', {
                component: 'ortho',
                z,
                x,
                y,
                coverageYear: coverage.year,
                servedYear: year,
            });
        }

        return {
            kind: 'image',
            bytes,
            contentType: lastContentType ?? 'image/jpeg',
            year,
        };
    }

    /*
     * EVERY candidate year was blank. NOW it is a fact about the place — an
     * edge of every flight block we serve — and is cached as such.
     *
     * NOT logged, deliberately. This module's own comment says no coverage is
     * "the common answer over two thirds of the country for any given year",
     * so a line here would fire for most tiles of most pans and bury the one
     * signal worth reading. That signal is the OPPOSITE case and is logged
     * where it happens: the fallback finding pixels in an older year, which
     * is precisely where the old code went blank.
     */
    await rememberAbsent(absentKey);
    return { kind: 'absent' };
}


async function rememberAbsent(key: string): Promise<void> {
    const redis = getCacheRedis();
    if (!redis) return;
    try {
        await redis.set(key, '1', 'EX', ABSENT_TTL_SECONDS);
    } catch {
        /* the answer stands; it is just re-derived next time */
    }
}

export interface OrthoBlock {
    id: string;
    usage: string | null;
    usageCode: string | null;
    geometry: unknown;
}

export interface OrthoBlocks {
    year: number | null;
    features: OrthoBlock[];
    /** True when the cap cut the list — the client must not read it as "all". */
    truncated: boolean;
}

/** The server's own cap, independent of whatever the client asks for. */
const BLOCKS_MAX_FEATURES = 600;

/**
 * The physical blocks over an area.
 *
 * Capped here rather than trusting the client's bbox discipline. The phone
 * asks for blocks only below 0.12° (or 0.3° for the farm's own bounds), which
 * keeps a request bounded — but a cap that lives only in the client is not a
 * cap, and `truncated` is what stops a cut list reading as a complete one.
 */
/** At most this many upstream probes while searching for the ФБ year. */
const BLOCKS_YEAR_MAX_PROBES = 8;

/** What one candidate year's layer said about this bbox. */
type YearProbe =
    /** The layer answered with labelled blocks. */
    | { kind: 'blocks'; year: number; raw: RawFeature[] }
    /** The layer exists and there is genuinely nothing here. */
    | { kind: 'empty'; year: number }
    /**
     * Try an older year: no layer, a failure, or the wrong numbering.
     * `refused` when МЗХ answered non-OK — no such layer for that year.
     */
    | { kind: 'next'; refused?: true };

interface RawFeature {
    properties?: Record<string, unknown>;
    geometry?: unknown;
}

const hasBlockId = (f: RawFeature): boolean =>
    typeof f.properties?.PHBIDENT === 'string' && (f.properties.PHBIDENT as string).length > 0;

/**
 * Ask ONE year's physical-block layer (`ORTHO_BLOCK_LAYER_PREFIX`) about this bbox.
 *
 * The three outcomes are the whole design, and the middle one is why this is
 * not a simple "first year that returns features" loop:
 *
 * - **blocks** — at least one feature carries `PHBIDENT`. Answer with this
 *   year.
 * - **empty** — the layer answered with NO features. The layer covers the
 *   area and there is nothing there, so STOP: falling through to an older
 *   year would draw last year's outlines over ground that has none, which is
 *   worse than drawing nothing.
 * - **next** — no layer (ExceptionReport), a failed request, or features that
 *   all carry `ELGIDENT` instead. `agrent-ios` measured the last case on 2021
 *   and 2022, where every feature is an eligible-area element in a different
 *   numbering: the old code asked for the photo's year, got those, dropped
 *   every one on the `PHBIDENT` check, and showed the farmer NO blocks.
 */
async function probeBlockYear(
    baseUrl: string,
    year: number,
    bbox: LonLatBbox,
    deps: Deps,
): Promise<YearProbe> {
    // One over the cap, so a full page is distinguishable from an exact fit.
    const res = await upstream(
        buildOrthoBlocksUrl(baseUrl, year, bbox, BLOCKS_MAX_FEATURES + 1),
        deps,
        'application/json',
    );
    if (!res) return { kind: 'next' };
    // A 400 is how МЗХ's GeoServer says "no such layer" (InvalidParameterValue,
    // «Feature type … unknown») — a year not yet published, or a layer it
    // renamed. Marked, so the walk can tell "every year was refused" (a renamed
    // layer) from an outage (5xx) or "no year had blocks here".
    if (!res.ok) return res.status === 400 ? { kind: 'next', refused: true } : { kind: 'next' };
    const json = (await res.json().catch(() => null)) as { features?: RawFeature[] } | null;
    const raw = json?.features;
    // A missing `features` key is a malformed or Exception body, NOT an empty
    // area — only an explicit empty array means "nothing here".
    if (!Array.isArray(raw)) return { kind: 'next' };
    if (raw.length === 0) return { kind: 'empty', year };
    if (!raw.some(hasBlockId)) return { kind: 'next' };
    return { kind: 'blocks', year, raw };
}

/**
 * The physical blocks over an area — #569.
 *
 * ## The block year is NOT the photo year
 *
 * It used to be: `fetchOrthoBlocks` passed `coverage.year` to
 * `buildOrthoBlocksUrl`. The Ministry renumbers ФБ between years, so a farmer
 * comparing their own parcels against a neighbour's saw two numbering schemes
 * on one screen — measured by `agrent-ios` on the public WFS, where the same
 * bbox returns `56722-1921/1922` in 2023 and `56722-499/500/503` in 2025.
 *
 * Worse, two photo years return no usable blocks at all: 2021 and 2022 carry
 * `ELGIDENT` eligible-area elements with no `PHBIDENT`, so every feature was
 * dropped and an area whose newest photo is 2021 showed NOTHING.
 *
 * So blocks now come from the newest layer that actually answers with
 * labelled blocks, searched newest first and decoupled from
 * `resolveOrthoCoverage`. The owner accepted the trade-off (2026-11-08,
 * relayed): a 2025 outline may not match an older photo where a block was
 * redrawn. A consistent, current numbering beats an outline that matches the
 * pixels and no document.
 *
 * ## One upstream request in the steady state
 *
 * The resolved year is cached per area, so a warm lookup probes exactly the
 * year it already knows — the same single request the old code made. A cold
 * lookup costs one probe per candidate until a layer answers, which is two
 * today (2026 has no layer, 2025 does), bounded by
 * `BLOCKS_YEAR_MAX_PROBES` rather than by the length of a list.
 *
 * ## Capped, and `truncated` is load-bearing
 *
 * Capped here rather than trusting the client's bbox discipline. The phone
 * asks for blocks only below 0.12° (or 0.3° for the farm's own bounds), which
 * keeps a request bounded — but a cap that lives only in the client is not a
 * cap, and `truncated` is what stops a cut list reading as a complete one.
 */
export async function fetchOrthoBlocks(
    ctx: RequestContext,
    bbox: LonLatBbox,
    deps: Deps = {},
): Promise<OrthoBlocks> {
    const src = await assertOrthoAvailable(ctx);

    const redis = getCacheRedis();
    const yearKey = orthoBlocksYearCacheKey(bbox);
    let cachedYear: number | null = null;
    if (redis) {
        try {
            const hit = await redis.get(yearKey);
            if (hit) {
                const n = Number(hit);
                if (Number.isInteger(n)) cachedYear = n;
            }
        } catch {
            /* a Redis hiccup must not cost the answer */
        }
    }

    const candidates = cachedYear !== null
        ? [cachedYear]
        : orthoBlockYearCandidates(deps.now ?? new Date()).slice(0, BLOCKS_YEAR_MAX_PROBES);

    let resolved: YearProbe = { kind: 'next' };
    let refused = 0;
    for (const year of candidates) {
        resolved = await probeBlockYear(src.url, year, bbox, deps);
        if (resolved.kind === 'next' && resolved.refused) refused += 1;
        if (resolved.kind !== 'next') break;
    }

    // EVERY probed year refused: the layer itself is gone, which is how the
    // `Agricultural_Land` → `Physical_Blocks` rename hid for a day behind a
    // 200 with no blocks. Logged, never thrown — the photo still serves.
    if (resolved.kind === 'next' && candidates.length > 0 && refused === candidates.length) {
        logger.warn('ortho.block_layer_refused', {
            component: 'ortho',
            years: candidates.join(','),
            layer: ORTHO_BLOCK_LAYER_PREFIX,
        });
    }

    // Nothing answered. `year: null` says "we could not establish a block
    // year", which is the same shape the old code returned for no coverage —
    // and is NOT cached, because an upstream outage must not be remembered as
    // a fact about the area.
    if (resolved.kind === 'next') return { year: null, features: [], truncated: false };

    if (redis && cachedYear === null) {
        try {
            await redis.set(yearKey, String(resolved.year), 'EX', COVERAGE_TTL_SECONDS);
        } catch {
            /* still answered, just uncached */
        }
    }

    if (resolved.kind === 'empty') {
        return { year: resolved.year, features: [], truncated: false };
    }

    const truncated = resolved.raw.length > BLOCKS_MAX_FEATURES;
    const features: OrthoBlock[] = [];
    for (const f of resolved.raw.slice(0, BLOCKS_MAX_FEATURES)) {
        const id = f.properties?.PHBIDENT;
        // Read leniently: a feature without the Ministry's own identifier is
        // not something we can label, and dropping it beats drawing an
        // unnamed outline the farmer cannot match to a document.
        if (typeof id !== 'string' || !id || !f.geometry) continue;
        features.push({
            id,
            usage: typeof f.properties?.USAGEBUL === 'string' ? f.properties.USAGEBUL : null,
            usageCode: typeof f.properties?.USAGECODE === 'string' ? f.properties.USAGECODE : null,
            geometry: f.geometry,
        });
    }

    return { year: resolved.year, features, truncated };
}

export interface OrthoBlockSearch {
    /** The layer's year the blocks come from; null when no layer answered. */
    year: number | null;
    /** In the numbers' numeric order. */
    features: OrthoBlock[];
    /** More matched than were sent — the list is the first `PARTIAL_SEARCH_MAX`. */
    truncated: boolean;
    /** No layer could be asked or none answered: NOT "no such block". */
    unavailable: boolean;
}

/** An hour: ФБ change once a year, and an answer costs the Ministry 6–12 s (measured). */
const BLOCK_SEARCH_TTL_SECONDS = 3_600;

function blockSearchCacheKey(prefix: string): string {
    return `ortho:block-search:v1:${prefix}`;
}

/**
 * ФБ whose number STARTS WITH `prefix` — #3424, the search by number (owner,
 * 2026-12-07). `prefix` is the route's parsed one (`parseBlockPrefix`).
 *
 * The year is found as `fetchOrthoBlocks` finds it, and for the same reason:
 * the Ministry renumbers ФБ between years, so the search answers from the
 * NEWEST layer that answers at all, and stops there. An empty answer from
 * that layer is "no such block" — falling through to an older year would
 * offer a number from another numbering. A layer that refuses (no such year)
 * or fails is skipped; if none answers, `unavailable`, never an empty list.
 *
 * Cached by prefix for an hour, as an answer, never as a failure: a search is
 * typed and re-typed, and each upstream answer is seconds long.
 */
export async function searchOrthoBlocks(
    ctx: RequestContext,
    prefix: string,
    deps: Deps = {},
): Promise<OrthoBlockSearch> {
    const src = await assertOrthoAvailable(ctx);
    const redis = getCacheRedis();
    const key = blockSearchCacheKey(prefix);
    if (redis) {
        try {
            const hit = await redis.get(key);
            if (hit) return JSON.parse(hit) as OrthoBlockSearch;
        } catch {
            /* a Redis hiccup must not cost the answer */
        }
    }

    const candidates = orthoBlockYearCandidates(deps.now ?? new Date()).slice(0, BLOCKS_YEAR_MAX_PROBES);
    for (const year of candidates) {
        const res = await upstream(
            buildOrthoBlockSearchUrl(src.url, year, prefix, PARTIAL_SEARCH_MAX + 1),
            deps,
            'application/json',
        );
        if (!res || !res.ok) continue;
        const json = (await res.json().catch(() => null)) as { features?: RawFeature[] } | null;
        const raw = json?.features;
        if (!Array.isArray(raw)) continue;
        // Features in another numbering (2021-22's ELGIDENT) are not this
        // year's blocks: try the next, as the bbox read does.
        if (raw.length > 0 && !raw.some(hasBlockId)) continue;

        const features: OrthoBlock[] = [];
        for (const f of raw) {
            const id = f.properties?.PHBIDENT;
            if (typeof id !== 'string' || !id.startsWith(prefix) || !f.geometry) continue;
            features.push({
                id,
                usage: typeof f.properties?.USAGEBUL === 'string' ? f.properties.USAGEBUL : null,
                usageCode: typeof f.properties?.USAGECODE === 'string' ? f.properties.USAGECODE : null,
                geometry: f.geometry,
            });
        }
        features.sort((a, b) => compareNumberParts(a.id, b.id));
        const answer: OrthoBlockSearch = {
            year,
            features: features.slice(0, PARTIAL_SEARCH_MAX),
            truncated: raw.length > PARTIAL_SEARCH_MAX,
            unavailable: false,
        };
        if (redis) {
            try {
                await redis.set(key, JSON.stringify(answer), 'EX', BLOCK_SEARCH_TTL_SECONDS);
            } catch {
                /* still answered, just uncached */
            }
        }
        return answer;
    }
    logger.warn('ortho.block_search_unanswered', { component: 'ortho', years: candidates.join(',') });
    return { year: null, features: [], truncated: false, unavailable: true };
}
