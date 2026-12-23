/**
 * Limiting an anonymous step whose caller presents a secret (#3869).
 *
 * There is no person to key on, and the address may be a mobile operator's
 * with thousands behind it. The secret itself separates callers, so it is
 * counted under a hash, and only a request that count lets through is charged
 * to the address: one client in a retry loop cannot spend its neighbours'
 * share.
 *
 * The caller chooses what it presents, so the address ceiling is what bounds a
 * flood, and it is LOOKED AT before anything is written. Otherwise every
 * refused request with an invented secret would still leave a counter behind,
 * in a Redis that evicts nothing and is shared with the job queue.
 */
import { createHash } from 'node:crypto';
import type { NextRequest, NextResponse } from 'next/server';
import { enforceRateLimit, isRateLimitBypassed } from './rate-limit-middleware';
import type { RateLimitConfig } from './rate-limit';

export interface PresentedSecretLimit {
    scope: string;
    /** What was presented. Never stored: only its hash reaches the counter. */
    secret: string | null;
    perSecret: RateLimitConfig;
    perAddress: RateLimitConfig;
}

/** The 429 to return, or null when the request may go on. */
export async function limitPresentedSecret(
    req: NextRequest | Request,
    { scope, secret, perSecret, perAddress }: PresentedSecretLimit,
): Promise<NextResponse | null> {
    if (isRateLimitBypassed()) return null;
    const address = { scope: `${scope}-address`, config: perAddress };
    if (secret) {
        const full = await enforceRateLimit(req, { ...address, record: false });
        if (full.response) return full.response;
        // Hashed WITH the scope, so the counter's key is not the value the
        // database looks the token up by.
        const bucket = createHash('sha256').update(`${scope}:${secret}`).digest('hex').slice(0, 32);
        const own = await enforceRateLimit(req, { scope, config: perSecret, bucket });
        if (own.response) return own.response;
    }
    const shared = await enforceRateLimit(req, address);
    return shared.response ?? null;
}
