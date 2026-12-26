import { NextRequest, NextResponse } from 'next/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { env } from '@/env';
import { edgeLogger } from '@/lib/observability/edge-logger';
import {
    AUTH_OTHER_ADDRESS_LIMIT,
    SESSION_ADDRESS_LIMIT,
    SIGN_IN_ADDRESS_LIMIT,
    TOKEN_REFRESH_ADDRESS_LIMIT,
} from '@/lib/security/rate-limit';
import { putCounter } from './bounded-store';
import { isPasswordAttempt } from './password-attempt';

/**
 * What a request is counted under.
 *
 * `password` is the one tier that defends a guessable secret and the one that
 * keeps a tight per-address number. The others are ceilings an operator's
 * shared address cannot reach honestly — the sums are in
 * `SIGN_IN_ADDRESS_LIMIT` (`security/rate-limit.ts`).
 */
type EndpointTier = 'password' | 'signin' | 'renewal' | 'session' | 'other';

export interface RateLimitResult {
    ok: boolean;
    limit: number;
    remaining: number;
    reset: number;
    retryAfter: number;
}

/**
 * Requests per minute: for one client, and for one address.
 *
 * `client` is spent by whoever `getClientKeys` could tell apart from the
 * neighbours. Outside `password` that is a request carrying a credential; one
 * carrying none has no client number at all, only the address's. It used to be
 * told apart by User-Agent, which separates nobody: every iPhone on one app
 * version sends the same string, and so does every Chrome on Android, so a
 * whole operator's subscribers shared 10 sign-in calls a minute (#3869).
 */
const TIER_LIMITS: Record<EndpointTier, { client: number; address: number }> = {
    // Ten browsers' worth for one address, as before #3869. The number that
    // binds is `LOGIN_LIMIT` in the NextAuth route: 10 in 15 minutes for the
    // whole address, then a lockout.
    password: { client: 10, address: 100 },
    signin: { client: 10, address: SIGN_IN_ADDRESS_LIMIT.maxAttempts },
    // A flood shield only, five times the route's own ceiling. The token is in
    // the body, so nothing here can tell a phone stuck in a retry loop from its
    // neighbours; the route can, and counts it alone before the address.
    renewal: { client: 10, address: TOKEN_REFRESH_ADDRESS_LIMIT.maxAttempts * 5 },
    session: { client: 30, address: SESSION_ADDRESS_LIMIT.maxAttempts },
    other: { client: 60, address: AUTH_OTHER_ADDRESS_LIMIT.maxAttempts },
};

const WINDOW_MS = 60_000;

// In-memory counters, used when Upstash is not configured. That is production
// too: the Edge has no other store there.
const _memoryCache = new Map<string, { count: number; resetAt: number }>();
/** Separate, so churning client keys can never push a ceiling out. */
const _ipCeilings = new Map<string, { count: number; resetAt: number }>();

// Lazy initialized Upstash
let _limiters: Record<EndpointTier, Ratelimit> | null = null;
let _ceilingLimiters: Record<EndpointTier, Ratelimit> | null = null;
let _initialized = false;

function initUpstash() {
    if (_initialized) return;
    _initialized = true;

    const mode = env.RATE_LIMIT_MODE;
    if (mode !== 'upstash') return;

    try {
        const redis = Redis.fromEnv();
        const tiers = (which: 'client' | 'address') =>
            Object.fromEntries(
                Object.entries(TIER_LIMITS).map(([tier, limits]) => [
                    tier,
                    new Ratelimit({
                        redis,
                        limiter: Ratelimit.slidingWindow(limits[which], '60 s'),
                    }),
                ]),
            ) as Record<EndpointTier, Ratelimit>;
        _limiters = tiers('client');
        _ceilingLimiters = tiers('address');
    } catch (error) {
        edgeLogger.error('Failed to initialize Upstash Redis', { component: 'rate-limit', err: String(error) });
    }
}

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

/**
 * Endpoint classification.
 *
 * Every native handoff leg and token exchange is unauthenticated by
 * definition, so a handler-level `LOGIN_LIMIT` on one keys on the address
 * alone and its lockout is the whole address's (#3155, #3259, #3869). What
 * bounds guessing there is the secret itself: `complete`, `adopt`, `exchange`
 * and `mfa` consume single-use server-held tickets, `apple` and `passkey`
 * verify a signature, `revoke` and the refresh consume a 256-bit token. `mfa`
 * also has a per-ticket attempt budget, which is what bounds its six digits.
 */
function classifyEndpoint(method: string, pathname: string): EndpointTier {
    if (isPasswordAttempt(method, pathname.split('/').slice(3))) return 'password';

    if (pathname === '/api/auth/token/refresh') return 'renewal';

    if (
        pathname.startsWith('/api/auth/token') ||
        pathname.startsWith('/api/auth/signin') ||
        pathname.startsWith('/api/auth/callback') ||
        pathname.startsWith('/api/auth/signout') ||
        pathname.startsWith('/api/auth/passkey/') ||
        // Takes the phone's browser to Google to connect it (#3741).
        pathname.startsWith('/api/auth/connect/') ||
        NATIVE_HANDOFF_LEGS.some((p) => pathname === p || pathname.startsWith(`${p}/`))
    ) {
        return 'signin';
    }

    if (pathname.startsWith('/api/auth/session')) return 'session';

    // `/csrf`, `/providers`, `/me`, and the routes with a limit of their own.
    return 'other';
}

/** 16 hex characters of SHA-256: enough to tell clients apart, useless to replay. */
async function shortHash(value: string): Promise<string> {
    const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(buffer).slice(0, 8))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

/** What NextAuth names its session cookie, chunked (`.0`, `.1`) or not. */
const SESSION_COOKIE = /^(?:__Secure-)?next-auth\.session-token(?:\.\d+)?$/;

/**
 * The keys a request is counted under: its address, and itself when something
 * tells it apart. `clientKey` is null when nothing does.
 *
 * The credential is NOT verified here, so a caller can invent a new one per
 * request. That buys nothing: the address ceiling is charged either way.
 */
async function getClientKeys(
    req: NextRequest,
    tier: EndpointTier,
): Promise<{ ipKey: string; clientKey: string | null }> {
    // GAP-05 — Next 15 removed `req.ip`. Read x-forwarded-for as the
    // canonical edge-runtime client-IP source. Local-dev fallback is
    // 127.0.0.1 — the request comes through the dev server which
    // doesn't set the header.
    let ip = req.headers.get('x-forwarded-for') || '127.0.0.1';

    if (ip.includes(',')) {
        ip = ip.split(',')[0].trim();
    }

    const ipKey = `rl:auth-ip:${ip}:${tier}`;
    const identity =
        tier === 'password'
            ? req.headers.get('user-agent') || 'unknown'
            : req.headers.get('authorization') ||
              req.cookies
                  .getAll()
                  .filter((c) => SESSION_COOKIE.test(c.name))
                  .map((c) => c.value)
                  .join('');

    return {
        ipKey,
        clientKey: identity ? `rl:auth:${ip}:${await shortHash(identity)}:${tier}` : null,
    };
}

type Counter = { count: number; resetAt: number };

function liveCounter(store: Map<string, Counter>, key: string, now: number): Counter {
    const record = store.get(key);
    return record && now <= record.resetAt ? record : { count: 0, resetAt: now + WINDOW_MS };
}

function verdict(record: Counter, limit: number, ok: boolean, now: number): RateLimitResult {
    return {
        ok,
        limit,
        remaining: Math.max(0, limit - record.count),
        reset: record.resetAt,
        // `Math.max(1, …)` — #1398. Without it a refusal can answer
        // `Retry-After: 0`, and a client that honours the header retries
        // immediately and burns its next window the moment it opens. Here it
        // is 0 only when the window ends in this very millisecond; every other
        // limiter in this directory clamps the same way.
        retryAfter: ok ? 0 : Math.max(1, Math.ceil((record.resetAt - now) / 1000)),
    };
}

/** Count one request in memory: the address ceiling, then the client's own budget. */
function checkMemoryLimit(ipKey: string, clientKey: string | null, tier: EndpointTier): RateLimitResult {
    const now = Date.now();
    const { client: limit, address: ceiling } = TIER_LIMITS[tier];

    // Read before the client counter is written, so a request over the ceiling
    // stores nothing.
    const address = liveCounter(_ipCeilings, ipKey, now);
    if (address.count >= ceiling) return verdict(address, ceiling, false, now);

    let own: RateLimitResult | null = null;
    if (clientKey) {
        const client = liveCounter(_memoryCache, clientKey, now);
        client.count++;
        putCounter(_memoryCache, clientKey, client, (r) => r.resetAt);
        own = verdict(client, limit, client.count <= limit, now);
        // Only a request that went through is charged to the address: one
        // client stuck in a retry loop must not spend its neighbours' share.
        if (!own.ok) return own;
    }
    address.count++;
    putCounter(_ipCeilings, ipKey, address, (r) => r.resetAt);
    return own ?? verdict(address, ceiling, true, now);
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
        const tier = classifyEndpoint(req.method, pathname);
        const { ipKey, clientKey } = await getClientKeys(req, tier);

        let rlResult: RateLimitResult;

        const mode = env.RATE_LIMIT_MODE;

        if (mode === 'memory' || !_limiters || !_ceilingLimiters) {
            // Memory fallback mode
            rlResult = checkMemoryLimit(ipKey, clientKey, tier);
        } else {
            // Upstash Mode
            // Same order as in memory: refused requests are not charged to the
            // address.
            const own = clientKey ? await _limiters[tier].limit(clientKey) : null;
            let result = own;
            if (!own || own.success) {
                const address = await _ceilingLimiters[tier].limit(ipKey);
                if (!own || !address.success) result = address;
            }
            if (!result) return { ok: true };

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
                // sets `redis`, which the Edge cannot reach, so production is
                // on the narrow path and other deployments are on this one.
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
