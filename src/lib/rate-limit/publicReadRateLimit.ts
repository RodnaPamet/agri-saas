/**
 * Edge rate limit for PUBLIC, unauthenticated GET API routes. P1.6.
 *
 * ## Why this tier exists
 *
 * Stage 1 of `src/middleware.ts` returns `NextResponse.next()` for a public
 * path, so neither existing read budget can reach one: the read tier requires
 * an `/api/t/` prefix, and the mutation tier lives in `withApiErrorHandling`,
 * which runs after the middleware and only claims mutation methods. That
 * leaves the public, unauthenticated, token-parameterised GET reads with no
 * budget at all — and on those an anonymous caller can probe invite tokens,
 * where every guess costs a database read.
 *
 * Same shape of hole, and the same defence, as the SCIM and API-key tiers; see
 * `scimRateLimit.ts` and `apiKeyRateLimit.ts`.
 *
 * ## Why it is not one of those tiers
 *
 * It claims by PATH prefix like SCIM, but a 60/min budget shared with
 * provisioning (300/min per bearer) would make a customer's Entra sync and an
 * anonymous invite lookup compete for one bucket. And there is no credential to
 * key on, which is what separates it from the API-key tier: an unauthenticated
 * caller has only an IP.
 *
 * ## Which requests it claims
 *
 * Five prefixes, in two groups that do not share a count: the farm pages and
 * directory (`PUBLIC_READ_PREFIXES`), and the steps on the way to a farm
 * (`JOIN_STEP_PREFIXES`). Worth stating, because "public read tier" sounds like
 * it covers every public GET and it does not; the first list says why the
 * other public prefixes are out.
 */
import { NextRequest, NextResponse } from 'next/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { env } from '@/env';
import {
    JOIN_STEP_ADDRESS_LIMIT,
    PUBLIC_READ_LIMIT,
    type RateLimitConfig,
} from '@/lib/security/rate-limit';
import { edgeLogger } from '@/lib/observability/edge-logger';
import { isThrottledReadMethod } from './read-methods';
import {
    type Bucket,
    isRateLimitBypassed,
    getClientIp,
    checkMemoryBucket,
    toBucket,
    rateLimitedResponse,
} from './edge-bucket';

/**
 * The public farm pages this tier covers: the directory (P6.8) and a farm's
 * own page. Anonymous reads that cost a database query. With
 * `JOIN_STEP_PREFIXES` below, that is everything the tier claims.
 *
 * Why every other public prefix is EXCLUDED:
 *
 *   /api/auth            NextAuth, already tiered (LOGIN_LIMIT and friends).
 *                        It also carries session polling, which a 60/min/IP
 *                        cap would break across browser tabs.
 *   /api/health
 *   /api/livez
 *   /api/readyz
 *   /api/metrics         Probes. An operator needs these to answer WHILE an
 *                        attacker hammers the API; throttling them makes the
 *                        monitoring fail together with the thing it monitors.
 *   /api/scim/           Its own, far higher tier (300/min per bearer, 600/min
 *                        per IP). A 60/min cap would break provisioning runs.
 *   /api/staging/seed    POST, and 403s in production.
 *   /api/admin/*         Platform-key gated, and rate-limited INLINE in each
 *                        handler except six operator surfaces that are
 *                        deliberately unthrottled (#3155, #3260): the KEK
 *                        rotation and repair reads, the lookup-rehash sweep,
 *                        diagnostics, and the two flag-console reads. Those
 *                        are the screens somebody reaches for BECAUSE
 *                        something is already wrong, and several are polled to
 *                        completion — so a 15-minute lockout there would be
 *                        the same mistake this list avoids for the probes
 *                        above. The set is held with a written reason each in
 *                        `tests/guards/declared-rate-limits-can-execute.ts`,
 *                        which also refuses a NEW admin GET that neither
 *                        limits itself nor joins them.
 *
 *                        This line read "LOGIN_LIMIT'd at the handler" until
 *                        2026-11-26 and was HALF FALSE: the handlers declared
 *                        their preset through `withApiErrorHandling`, which
 *                        discards it for any non-mutation method. So the
 *                        exclusion waived one layer citing another that never
 *                        ran, and those GETs were throttled nowhere. Kept as
 *                        history because the failure shape is the point — a
 *                        reason that names another control is only as true as
 *                        that control, and nothing checked it.
 *   page routes          `/login`, `/register`, `/invite/`, `/privacy`, … are
 *                        HTML. One reload fetches a page plus its assets, so a
 *                        60/min page budget would lock a real person out of
 *                        signing in.
 *
 * Trailing slashes are load-bearing, exactly as for `SCIM_PATH_PREFIX` and
 * `TENANT_API_PREFIX`: `/api/invites` without one would also claim
 * `/api/invitesomething`, and a limiter must never be wider than the hole it
 * defends — nor narrower.
 */
const PUBLIC_READ_PREFIXES: readonly string[] = [
    // P6.8 (#1817) — the public farm directory. A public, unauthenticated DATA
    // read, which is exactly what this tier is for, and the 60/min it applies
    // IS P6.10's requirement that the 61st anonymous request in a minute gets
    // 429. The limit was not chosen for this route; the route joined the tier
    // that already had it.
    //
    // At the EDGE rather than in the handler, because a trigram search is a
    // database read: refusing before the handler runs means a flood costs a
    // comparison instead of a query. (`/api/public/eik-check` uses the
    // in-handler option instead only because this tier is GET-only and that
    // route is a POST.)
    //
    // No trailing slash. That is safe for THIS entry because no sibling path
    // beginning `/api/public/farms` exists — but the reasoning I first wrote
    // here was wrong and is corrected below, because the next person adding an
    // entry would have followed it.
    '/api/public/farms',
    // P6.10 (#1818) — the public profile PAGE. `force-dynamic`, so every view
    // is a database read, which is what this tier is for.
    //
    // THE TRAILING SLASH IS LOAD-BEARING, and not for the usual reason. This
    // list is matched with `startsWith`, so a bare `/f` would also match
    // `/favicon.ico`, `/fonts/*` and `/forgot-password` — measured, all three
    // are real served paths. Throttling a favicon and a font at 60/min per IP
    // breaks ordinary page loads for a real person.
    //
    // So "over-matching a rate limit fails in the safe direction" — which I
    // wrote on the entry above — is true of SAFETY and false of AVAILABILITY.
    // Over-throttling does not leak anything; it takes the product down. The
    // two failure directions are not the same axis and the slash is what keeps
    // them apart here.
    //
    // It excludes the bare `/f`, which 404s without touching the database, so
    // hammering it costs a Next 404 rather than a query. Accepted.
    //
    // Page ASSETS do not count against the budget: they are served from
    // `/_next/static/*`, which matches nothing here. That is what makes a
    // 60/min page budget workable where the exclusion note above says it is
    // not for `/login` — there the assets were the problem.
    '/f/',
];

/**
 * The same tier, for the steps on the way to a farm: opening an invitation and
 * the referral landing. Their own count and `JOIN_STEP_ADDRESS_LIMIT`, because
 * at 60 a minute the people registering behind one mobile operator's address
 * refused each other, and people reading farm pages there refused them too
 * (#3869). An invitation token is 256 bits and a referral code 49, so what
 * this bounds is the database read, not a guess.
 *
 * `/r/{code}` is anonymous and `force-dynamic` like `/f/` (P11.9). Its trailing
 * slash is load-bearing for the `/f/` reason: a bare `/r` would claim
 * `/robots.txt`, `/register` and `/reset-password`.
 */
const JOIN_STEP_PREFIXES: readonly string[] = ['/api/invites/', '/api/org/invite/', '/r/'];

const isJoinStep = (pathname: string): boolean =>
    JOIN_STEP_PREFIXES.some((p) => pathname.startsWith(p));

/**
 * Which requests this tier claims. The ONE definition — the middleware calls
 * it rather than re-testing the prefix, so the two cannot drift.
 *
 * GET only: a POST to an invite route is an acceptance — a mutation, already
 * budgeted by `withApiErrorHandling`. Double-charging it here would make
 * accepting an invite fail for a reason nobody could find.
 */
export function isPublicReadRateLimited(method: string, pathname: string): boolean {
    // GET and HEAD (#3315) — see `isThrottledReadMethod`. This tier is
    // UNAUTHENTICATED, so the gap needed no credential to use.
    if (!isThrottledReadMethod(method)) return false;
    return isJoinStep(pathname) || PUBLIC_READ_PREFIXES.some((p) => pathname.startsWith(p));
}

const _memoryCache = new Map<string, { count: number; resetAt: number }>();
let _limiters: { read: Ratelimit; join: Ratelimit } | null = null;
let _initialized = false;

function init(): void {
    if (_initialized) return;
    _initialized = true;
    if (env.RATE_LIMIT_MODE !== 'upstash') return;
    try {
        const redis = Redis.fromEnv();
        const limiter = (config: RateLimitConfig, prefix: string) =>
            new Ratelimit({
                redis,
                limiter: Ratelimit.slidingWindow(config.maxAttempts, `${config.windowMs} ms`),
                prefix,
            });
        _limiters = {
            read: limiter(PUBLIC_READ_LIMIT, 'rl:public-read'),
            join: limiter(JOIN_STEP_ADDRESS_LIMIT, 'rl:join-step'),
        };
    } catch (err) {
        edgeLogger.error('Failed to initialize Upstash for the public read tier', {
            component: 'rate-limit',
            err: String(err),
        });
    }
}

/** Test-only — clears the memory store. */
export function _clearPublicReadRateLimitMemory(): void {
    _memoryCache.clear();
    _initialized = false;
    _limiters = null;
}

export interface PublicReadRateLimitResult {
    ok: boolean;
    /** Pre-built 429 when blocked; absent when allowed. */
    response?: NextResponse;
}

/**
 * Enforce the public read tier.
 *
 * Keyed by IP ALONE — there is no authenticated user on these paths, which is
 * the whole reason they need a tier of their own. That makes the budget coarser
 * than it looks: carrier-grade NAT puts many subscribers behind one public
 * IPv4, so 60/min is shared by everyone behind a village's cell tower. For the
 * farm pages that is a deliberate compromise; for the way in it was refusing
 * people their registration, so those paths have their own 300 (#3869).
 *
 * Fail OPEN on a backend outage, like every other tier here: a Redis outage
 * must not stop someone accepting an invite.
 */
export async function checkPublicReadRateLimit(
    req: NextRequest,
): Promise<PublicReadRateLimitResult> {
    if (isRateLimitBypassed()) return { ok: true };
    init();

    const join = isJoinStep(req.nextUrl.pathname);
    const key = `rl:${join ? 'join-step' : 'public-read'}:ip:${getClientIp(req)}`;

    let bucket: Bucket;
    try {
        bucket = _limiters
            ? toBucket(await (join ? _limiters.join : _limiters.read).limit(key))
            : checkMemoryBucket(
                  _memoryCache,
                  key,
                  join ? JOIN_STEP_ADDRESS_LIMIT : PUBLIC_READ_LIMIT,
              );
    } catch (err) {
        edgeLogger.error('Public read rate limit check failed; allowing request', {
            component: 'rate-limit',
            err: String(err),
        });
        return { ok: true };
    }

    if (bucket.ok) return { ok: true };

    // No IP in the log at warn level — it is PII, and here it is the entire
    // key. The request-id on the response ties this back in the logs.
    edgeLogger.warn('Public read rate limit exceeded', {
        component: 'rate-limit',
        scope: 'public-read',
    });
    return { ok: false, response: rateLimitedResponse(bucket) };
}
