import type { NextRequest } from 'next/server';
import NextAuth from 'next-auth';
import { authOptions } from '@/auth';
import { handleConnectCallback } from '@/lib/auth/connect/browser';
import { isConnectState } from '@/lib/auth/connect/provider-answer';
import {
    enforceRateLimit,
    isRateLimitBypassed,
    LOGIN_LIMIT,
} from '@/lib/security/rate-limit-middleware';
import { SIGN_IN_ADDRESS_LIMIT } from '@/lib/security/rate-limit';
import { isPasswordAttempt } from '@/lib/rate-limit/password-attempt';

/** NextAuth handlers are request-dependent — never statically generate. */
export const dynamic = 'force-dynamic';

// GAP-04 + GAP-05 — v4 returns a single handler function that expects
// `(req, { params: { nextauth: string[] } })` for App Router catch-all
// routes. Under Next 15 the framework now passes `params` as a Promise
// (`Promise<{ nextauth: string[] }>`); NextAuth v4's internals
// destructure `params.nextauth` synchronously and crash with
// `Cannot destructure property 'nextauth' of 'a.query' as it is
// undefined` when handed the Promise.
//
// We pre-resolve the Promise here and pass the sync object to the v4
// handler. This is the canonical Next 15 + v4 compat pattern and
// preserves the rate-limit check on POST.
const handler = NextAuth(authOptions);

type RouteContext = { params: Promise<{ nextauth: string[] }> };

// GET is for CSRF tokens, provider list, and session reads — not a
// brute-forceable surface, so no rate limit.
export async function GET(req: NextRequest, ctx: RouteContext) {
    const params = await ctx.params;
    // Adding Google or Apple to an account that is already signed in (#3741)
    // comes back to this same address, the only one registered with them. Our
    // state is prefixed, NextAuth's is an encrypted JWT, so neither reads the
    // other's answer, and ours never signs anybody in.
    const [action, provider] = params.nextauth;
    const state = req.nextUrl?.searchParams.get('state') ?? null;
    if (action === 'callback' && provider && isConnectState(state)) {
        return handleConnectCallback(req, provider, state);
    }
    return handler(req, { params });
}

/**
 * POST carries every sign-in / sign-out / callback flow, and the session
 * re-mint after a farm is created.
 *
 * Only one of those is a guess at a password, and only that one takes
 * LOGIN_LIMIT (10 attempts / 15 min, 15 min lockout), keyed on the address:
 *   - NextAuth reads the username from the body, and consuming the body here
 *     would break its own parser;
 *   - one address spraying many usernames is then still stopped, which is the
 *     primary threat. The per-account lockout is in `authenticateWithPassword`.
 *
 * The rest used to share that budget, so the eleventh person behind a mobile
 * operator's address could not start a Google sign-in, or sign out, for a
 * quarter of an hour (#3869). They have a ceiling with no lockout, which
 * backs up the Edge's own (`authRateLimit.ts`) when that one fails open.
 */
export async function POST(req: NextRequest, ctx: RouteContext) {
    const params = await ctx.params;
    if (!isRateLimitBypassed()) {
        const { response } = await enforceRateLimit(
            req,
            isPasswordAttempt('POST', params.nextauth)
                ? { scope: 'login', config: LOGIN_LIMIT }
                : { scope: 'login-passwordless', config: SIGN_IN_ADDRESS_LIMIT },
        );
        if (response) return response;
    }

    return handler(req, { params });
}
