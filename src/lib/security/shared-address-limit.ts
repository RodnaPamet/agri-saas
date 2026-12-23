/**
 * Limiting an anonymous step whose caller presents a secret (#3869).
 *
 * There is no person to key on, and the address may be a mobile operator's
 * with thousands behind it. The secret itself separates callers, so it is
 * counted first, under a hash. Only a request that count lets through is
 * charged to the address, so one client in a retry loop cannot spend its
 * neighbours' share. The caller chooses what it presents, so the address
 * ceiling is the half that bounds a flood.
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
    if (secret) {
        // Hashed WITH the scope, so the counter's key is not the value the
        // database looks the token up by.
        const bucket = createHash('sha256').update(`${scope}:${secret}`).digest('hex').slice(0, 32);
        const own = await enforceRateLimit(req, { scope, config: perSecret, bucket });
        if (own.response) return own.response;
    }
    const shared = await enforceRateLimit(req, { scope: `${scope}-address`, config: perAddress });
    return shared.response ?? null;
}
