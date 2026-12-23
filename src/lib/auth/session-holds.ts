/**
 * The person-level gates and the operator lockdown, as the HANDLER enforces
 * them.
 *
 * ## Why a second enforcement point
 *
 * `src/middleware.ts` applies these four at the Edge, from claims, because the
 * Edge has no database. Two things follow. A claim can be OLDER than the row
 * it describes — a role changed after sign-in is unchanged in the token until
 * it re-mints, and a membership list over the cap is truncated — so the Edge's
 * answer about a role is a snapshot. And the Edge has a branch that steps
 * aside for an API-key request, whose handler must then be the one that says
 * no if the credential turns out to be something else.
 *
 * `getTenantCtx` already asks for the second factor for that reason; this is
 * the same argument for the rest. It decides with the SAME allowlist
 * predicates the Edge uses (`lib/auth/guard`), so the two halves cannot
 * disagree about which screens stay open — in particular the ways OUT of each
 * gate, and the operator's own screens.
 *
 * Costs no query: the role comes from the membership row the resolver already
 * read, and the pending flags are on the session, which re-reads its own row
 * while one of them is set (the `jwt` callback).
 */
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import type { Role } from '@prisma/client';

import type { JwtPayload } from '@/lib/auth';
import { codedForbidden } from '@/lib/errors/types';
import {
    isAccessKeyAllowedPath,
    isAgeConfirmationAllowedPath,
    isApiRoute,
    isOperatorAllowedPath,
    isOperatorSecondFactorPath,
    isTermsAllowedPath,
    REQUEST_PATHNAME_HEADER,
} from './guard';

/**
 * The path being served, or null when it cannot be known.
 *
 * A route handler has its request. A server component does not, so the
 * middleware states the path on a request header it always overwrites — the
 * bridge the CSP nonce already uses. `null` is treated as "not on any
 * allowlist" by every caller below: a held session on an unidentifiable path
 * is refused, never waved through.
 */
export async function servedPathname(req?: NextRequest): Promise<string | null> {
    if (req) return new URL(req.url).pathname;
    try {
        return (await headers()).get(REQUEST_PATHNAME_HEADER);
    } catch {
        // Outside a request scope (a script, a unit test).
        return null;
    }
}

/**
 * Refuse a session that still owes an access key, the terms or the age
 * declaration. Same order and same codes as the Edge, so a client keeps one
 * set of branches.
 */
export async function assertNoSessionHold(session: JwtPayload, req?: NextRequest): Promise<void> {
    if (!session.accessPending && !session.termsPending && !session.agePending) return;

    const path = await servedPathname(req);
    const held = (allowed: (p: string) => boolean) => path === null || !allowed(path);

    if (session.accessPending && held(isAccessKeyAllowedPath)) {
        throw codedForbidden('ACCESS_KEY_REQUIRED', 'An access key is required.');
    }
    if (session.termsPending && held(isTermsAllowedPath)) {
        throw codedForbidden('TERMS_ACCEPTANCE_REQUIRED', 'Terms acceptance required.');
    }
    if (session.agePending && held(isAgeConfirmationAllowedPath)) {
        throw codedForbidden('AGE_CONFIRMATION_REQUIRED', 'Age confirmation required.');
    }
}

/**
 * Is this membership the confined machine-operator persona?
 *
 * Either the row's own role or the role a custom role resolves to. The Edge
 * keys on the first (it is what the claim carries); the second is what every
 * permission check reads. A person who is an operator by either is one.
 */
export function isOperatorMembership(ctx: {
    role: Role;
    membership?: { role: Role } | null;
}): boolean {
    return ctx.role === 'MECHANISATOR' || ctx.membership?.role === 'MECHANISATOR';
}

/** Keep a machine operator on the screens `isOperatorAllowedPath` names. */
export async function assertOperatorMayReach(
    ctx: { role: Role; membership?: { role: Role } | null; tenant: { slug: string } },
    req?: NextRequest,
): Promise<void> {
    if (!isOperatorMembership(ctx)) return;

    const path = await servedPathname(req);
    if (path !== null && isOperatorAllowedPath(path, ctx.tenant.slug)) return;
    // The farm's code steps (#3798), by method. A server component has no
    // request; it renders a page, which is a GET.
    if (path !== null && isOperatorSecondFactorPath(path, ctx.tenant.slug, req?.method ?? 'GET')) return;

    // A page goes where the Edge sends it. An unknown path does not redirect:
    // the destination would be equally unknown, and that is a loop.
    if (path !== null && !isApiRoute(path)) redirect(`/t/${ctx.tenant.slug}/my-work`);
    throw codedForbidden('OPERATOR_SCOPE', 'This screen is not available to a machine operator.');
}
