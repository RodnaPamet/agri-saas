import { NextRequest, NextResponse } from 'next/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { env } from '@/env';
import { edgeLogger } from '@/lib/observability/edge-logger';

// Define logical tiers for endpoints
type EndpointTier = 'high' | 'medium' | 'low';

export interface RateLimitResult {
    ok: boolean;
    limit: number;
    remaining: number;
    reset: number;
    retryAfter: number;
}

// Memory fallback store for local development/testing
const _memoryCache = new Map<string, { count: number; resetAt: number }>();

// Lazy initialized Upstash
let _redis: Redis | null = null;
let _limiters: { high: Ratelimit; medium: Ratelimit; low: Ratelimit } | null = null;
let _initialized = false;

function initUpstash() {
    if (_initialized) return;
    _initialized = true;

    const mode = env.RATE_LIMIT_MODE;
    if (mode !== 'upstash') return;

    try {
        _redis = Redis.fromEnv();
        _limiters = {
            high: new Ratelimit({ redis: _redis, limiter: Ratelimit.slidingWindow(10, '60 s') }),
            medium: new Ratelimit({ redis: _redis, limiter: Ratelimit.slidingWindow(30, '60 s') }),
            low: new Ratelimit({ redis: _redis, limiter: Ratelimit.slidingWindow(60, '60 s') })
        };
    } catch (error) {
        edgeLogger.error('Failed to initialize Upstash Redis', { component: 'rate-limit', err: String(error) });
    }
}

/**
 * Endpoint classification logic.
 * The strictness depends on the risk of the endpoint to abuse.
 */
/**
 * Every leg of the native sign-in handoff — #3155 for the three GETs,
 * #3259 for the four POSTs.
 *
 * Enumerated rather than matched by the `/api/auth/native/` prefix so a new
 * leg is CLASSIFIED by somebody rather than inheriting a tier.
 * `tests/guards/native-auth-legs-are-classified.test.ts` derives the
 * directory and fails until the new path is listed here.
 */
export const NATIVE_HANDOFF_LEGS = [
    '/api/auth/native/start',
    '/api/auth/native/complete',
    '/api/auth/native/adopt',
    '/api/auth/native/apple',
    '/api/auth/native/exchange',
    '/api/auth/native/mfa',
    '/api/auth/native/passkey',
    '/api/auth/native/revoke',
] as const;

function classifyEndpoint(pathname: string): EndpointTier {
    // Native token issue + refresh. Classified explicitly because the DEFAULT
    // below is 'low' (60/min) — the tier meant for /csrf and /providers, i.e.
    // for getters that leak nothing. A refresh endpoint is neither: it is an
    // unauthenticated credential exchange, which is the same abuse position as
    // /signin and belongs in the same tier.
    //
    // 'high' = 10/min per (IP, ua-hash). A native client refreshes roughly four
    // times an hour (ACCESS_TOKEN_TTL_SECONDS = 15 min), so this leaves well
    // over an order of magnitude of headroom for legitimate traffic while
    // capping guessing at 10 attempts a minute against a 256-bit token.
    if (pathname.startsWith('/api/auth/token')) {
        return 'high';
    }

    // Every leg of the native sign-in handoff — #3155 (the three GETs) and
    // #3259 (the four POSTs).
    //
    // Same argument as `/api/auth/token` directly above. The GETs used to make
    // it in a place that could not act on it: each declared
    // `rateLimit: { config: LOGIN_LIMIT }` in `withApiErrorHandling`, which
    // `resolveRateLimitScope` discards for any non-mutation method. So the
    // intent was recorded, the control never ran, and the effective limit was
    // the DEFAULT 'low' tier below — 60/min, the tier meant for `/csrf` and
    // `/providers`, i.e. for getters that leak nothing. `complete` and `adopt`
    // consume single-use server-held tokens, so they are not that.
    //
    // Enforced HERE rather than inline in the handlers, which is where the
    // five platform-key admin GETs in the same issue got theirs. The split is
    // the keying: these legs are UNAUTHENTICATED, so a handler-level
    // `LOGIN_LIMIT` keys on IP alone and locks a whole CGNAT egress out of
    // signing in for 15 minutes after 10 attempts. The Edge tier keys on
    // (IP, ua-hash) at 10/min with no lockout, so a shared egress recovers in
    // a minute and distinct devices mostly get distinct keys. Owner ruling
    // 2026-11-26.
    //
    // **The four POSTs are here too, and #3259's premise was the other way
    // round.** That issue reports them as sitting in this module's 'low' tier
    // "the one meant for getters that leak nothing", and asks for a
    // tightening. Measured 2026-12-07: all four declared
    // `rateLimit: { config: LOGIN_LIMIT, scope: … }`, which for a POST DOES
    // execute — so they were never on 60/min. They were on 10 attempts per
    // 15 minutes WITH A 15-MINUTE LOCKOUT, and `buildRateLimitKey` resolves
    // an unauthenticated caller to `${scope}:ip:${ip}:anon`, so the lockout
    // was IP-wide: ten attempts from one carrier NAT egress locked everyone
    // behind it out of signing in for a quarter of an hour. Precisely the harm
    // the ruling above cites for NOT putting a handler `LOGIN_LIMIT` on the
    // three GETs, on four routes where the remedy is also sign-in itself.
    //
    // So the fix inverts the issue: the POSTs move to this tier and drop that
    // preset, which LOOSENS the nominal count (10/15min → 10/min) and removes
    // the lockout. `LOGIN_LIMIT`'s own docblock reads the IP-only fallback as
    // a feature — "degraded throughput per IP even when they rotate
    // usernames" — and that argument holds for `/api/auth/signin`, where a
    // request names an account and the limiter is defending a password. None
    // of these four is that: `apple` verifies an Apple-signed identity token,
    // `exchange` and `mfa` consume single-use server-held tickets, `revoke`
    // consumes a refresh token. A guessing attempt against a 256-bit secret
    // does not get cheaper for being spread across accounts, so there is no
    // spray to back-pressure — only a shared egress to lock out. `mfa` keeps
    // its per-ticket `attemptsRemaining` budget, which burns the TICKET at
    // zero and is the control that actually bounds code guessing; it is
    // per-ticket, so it cannot be consumed by somebody else's phone.
    // Owner ruling 2026-12-07.
    if (NATIVE_HANDOFF_LEGS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
        return 'high';
    }

    if (
        pathname.startsWith('/api/auth/signin') ||
        pathname.startsWith('/api/auth/callback') ||
        pathname.startsWith('/api/auth/signout')
    ) {
        return 'high';
    }

    if (pathname.startsWith('/api/auth/session')) {
        return 'medium';
    }

    // Default to low for getters like /csrf, /providers, etc.
    return 'low';
}

/**
 * Extracts the stable client identifier from the request using IP.
 * Also appends a hash of the User-Agent to mitigate NAT/shared-IP blocking (if Web Crypto is enabled).
 */
async function getClientKey(req: NextRequest): Promise<string> {
    // GAP-05 — Next 15 removed `req.ip`. Read x-forwarded-for as the
    // canonical edge-runtime client-IP source. Local-dev fallback is
    // 127.0.0.1 — the request comes through the dev server which
    // doesn't set the header.
    let ip = req.headers.get('x-forwarded-for') || '127.0.0.1';

    if (ip.includes(',')) {
        ip = ip.split(',')[0].trim();
    }

    const ua = req.headers.get('user-agent') || 'unknown';

    let uaHash = 'unknown';
    try {
        const encoder = new TextEncoder();
        const data = encoder.encode(ua);
        const hashBuffer = await crypto.subtle.digest('SHA-256', data);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        uaHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('').substring(0, 8);
    } catch {
        // Fallback if crypto.subtle is unsupported
    }

    return `rl:auth:${ip}:${uaHash}`;
}

/**
 * Processes rate limits against an in-memory Map. 
 * ONLY FOR LOCAL DEV / DETERMINISTIC TESTING.
 */
function checkMemoryLimit(key: string, tier: EndpointTier): RateLimitResult {
    let limitObject = { limit: 60, windowMs: 60000 };
    switch (tier) {
        case 'high': limitObject = { limit: 10, windowMs: 60000 }; break;
        case 'medium': limitObject = { limit: 30, windowMs: 60000 }; break;
        case 'low': limitObject = { limit: 60, windowMs: 60000 }; break;
    }

    const now = Date.now();
    let record = _memoryCache.get(key);

    if (!record || now > record.resetAt) {
        // Initialize or reset standard window
        record = { count: 0, resetAt: now + limitObject.windowMs };
    }

    record.count++;
    _memoryCache.set(key, record);

    const remaining = Math.max(0, limitObject.limit - record.count);
    const ok = record.count <= limitObject.limit;

    return {
        ok,
        limit: limitObject.limit,
        remaining,
        reset: record.resetAt,
        // `Math.max(1, …)` — #1398. Without it a refusal can answer
        // `Retry-After: 0`, and a client that honours the header retries
        // immediately and burns its next window the moment it opens, which is
        // the spec's own stated reason for the clamp.
        //
        // On THIS path the window is one millisecond wide: the reset check is
        // a strict `now > record.resetAt`, so a refusal always has
        // `resetAt >= now` and the value is 0 only when they are equal to the
        // millisecond while the count is already over. Narrow, and the five
        // other limiters in this directory all clamp anyway — `edge-bucket.ts`
        // carries the byte-identical expression WITH the clamp.
        retryAfter: ok ? 0 : Math.max(1, Math.ceil((record.resetAt - now) / 1000)),
    };
}

/**
 * Main module function.
 * Evaluates rate limit against Upstash Redis (or memory).
 * Can fail-open if Redis throws an exception.
 */
export async function checkAuthRateLimit(req: NextRequest): Promise<{
    ok: boolean;
    response?: NextResponse; // Pre-built 429 response 
    headers?: Headers;       // Headers to append if authorized
}> {
    const enabled = env.RATE_LIMIT_ENABLED !== '0';
    const testMode = env.AUTH_TEST_MODE === '1';
    if (!enabled || testMode) {
        return { ok: true };
    }

    initUpstash();

    try {
        const { pathname } = req.nextUrl;
        const tier = classifyEndpoint(pathname);
        const key = await getClientKey(req);

        // Append tier to key to isolate limits
        const fullKey = `${key}:${tier}`;

        let rlResult: RateLimitResult;

        const mode = env.RATE_LIMIT_MODE;

        if (mode === 'memory' || !_limiters) {
            // Memory fallback mode
            rlResult = checkMemoryLimit(fullKey, tier);
        } else {
            // Upstash Mode
            const limiter = _limiters[tier];
            const result = await limiter.limit(fullKey);

            rlResult = {
                ok: result.success,
                limit: result.limit,
                remaining: result.remaining,
                reset: result.reset, // Unix timestamp in ms
                // #1398, and this is the WIDER of the two paths. There is no
                // reset logic here and `Date.now()` is sampled AFTER the Redis
                // round-trip, so any window ending during the call yields 0 or
                // a NEGATIVE — bounded by network latency rather than by clock
                // granularity. `Retry-After` is defined as non-negative
                // delta-seconds, so a client is entitled to treat `-3` as
                // malformed and fall back to its own default, which is worse
                // than useless on a pre-authentication limiter.
                //
                // `upstash` is the DEFAULT in `src/env.ts`; the live stack
                // pins `memory`, so production is on the narrow path and every
                // other deployment is on this one.
                retryAfter: result.success
                    ? 0
                    : Math.max(1, Math.ceil((result.reset - Date.now()) / 1000))
            };
        }

        const rlHeaders = new Headers({
            'X-RateLimit-Limit': rlResult.limit.toString(),
            'X-RateLimit-Remaining': rlResult.remaining.toString(),
            'X-RateLimit-Reset': rlResult.reset.toString(),
        });

        if (!rlResult.ok) {
            edgeLogger.warn('Rate limit exceeded', { component: 'rate-limit', tier, pathname });
            rlHeaders.set('Retry-After', rlResult.retryAfter.toString());

            // Return appropriate 429 response structure
            return {
                ok: false,
                response: NextResponse.json(
                    { error: 'RATE_LIMITED', retryAfterSeconds: rlResult.retryAfter },
                    { status: 429, headers: rlHeaders }
                )
            };
        }

        return { ok: true, headers: rlHeaders };

    } catch (error) {
        // GLOBAL CIRCUIT BREAKER
        // If everything crashes (e.g. Upstash offline), we fail-open so people can still login to the SaaS.
        edgeLogger.error('Rate limit exception, failing open', { component: 'rate-limit', err: String(error) });
        return { ok: true };
    }
}
