/**
 * POST /api/me/farms — the signed-in person creates a farm (P3.6).
 *
 * The final step of the registration wizard (P3.8), and the "add another farm"
 * action afterwards: a person may hold several farms (owner ruling 2026-10-06).
 *
 * ## Account-level, not tenant-scoped
 *
 * A new route class. There is no `[tenantSlug]`, deliberately — the caller
 * either has no farm yet or is adding one, so there is no tenant to scope to
 * and no `requirePermission` to apply. Authorisation is "are you signed in",
 * and the farm created belongs to the session user and nobody else: the owner
 * is resolved from the session, never from the body, so one person can never
 * create a farm owned by another.
 *
 * ## Why this is not a membership-creation site
 *
 * Memberships are invite-only (same ruling). This route creates a farm and its
 * creator's OWNER membership — which is not a "join": invite-only governs
 * joining an EXISTING farm. The membership itself is written by
 * `createTenantWithOwner` in `tenant-lifecycle.ts`, already on
 * `ALLOWLISTED_MEMBERSHIP_SITES`, so neither this file nor the usecase touches
 * `tenantMembership` and `tests/guardrails/no-auto-join.test.ts` stays at eight
 * allowlisted sites.
 *
 * ## Rate limiting
 *
 * `FARM_CREATE_LIMIT` (10/hour) per person, in a scope shared with
 * `POST /api/org/{slug}/tenants`, which creates the same thing. How many farms
 * a person may own AT ONCE is a separate bound, in the usecase
 * (`FARM_LIMIT_REACHED`).
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { accountEmailOf } from '@/lib/auth/account-email';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import {codedBadRequest } from '@/lib/errors/types';
import { getRequestContext } from '@/lib/observability/context';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { createFarmForUser } from '@/app-layer/usecases/farm-creation';
import { listMyFarms } from '@/app-layer/usecases/my-farms';
import { CreateFarmSchema } from '@/lib/schemas';
import { attributeReferral } from '@/app-layer/usecases/referrals';
import { REFERRAL_COOKIE } from '@/lib/referrals/code';
import { logger } from '@/lib/observability/logger';
import { FARM_CREATE_LIMIT } from '@/lib/security/rate-limit';



/**
 * The dark-launch rail. `src/app/api/me/**` is classified SOCIAL by
 * `tests/guards/social-routes-are-flag-gated.test.ts`, and this is the first
 * route to make that set non-empty — so the gate requirement bites here for the
 * first time rather than having been quietly satisfied by there being nothing
 * to check.
 *
 * Correct rather than incidental: P3 is the [social] roadmap, and its own
 * design note says a dark-launch rail has to be flippable for the whole
 * deployment. `assertFeatureEnabled` throws **404, not 403** — a dark-launched
 * surface must not be discoverable, and 403 would confirm the feature is real.
 *
 * The flag is OFF until someone creates the row: a flag that does not exist is
 * off. P3.8's wizard and any E2E that drives it must enable
 * `social.farm-registration` first.
 */
const FARM_REGISTRATION_FLAG = 'social.farm-registration';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    // `getUserCtx`, not `auth()` (#1579). It refuses three callers this route
    // used to answer: an `iflk_` API key presented as a person credential
    // (which must not be served as the cookie's user), an MFA-pending session,
    // and — on a social surface — the operator-only persona. This is an
    // `account` surface, so a MECHANISATOR is correctly NOT refused.
    const ctx = await getUserCtx(req);
    await assertFeatureEnabled(FARM_REGISTRATION_FLAG, ctx.userId);
    // `createTenantWithOwner` resolves the OWNER by email. A bearer session
    // carries none, so the phone's is read from the caller's own row; the
    // refusal is left for an account that really has no address. Refused rather
    // than defaulted: a placeholder would mint a User row nobody can ever sign
    // in as, and make it the owner.
    const userEmail = await accountEmailOf({ id: ctx.userId, email: ctx.email });
    if (!userEmail) throw codedBadRequest('ACCOUNT_HAS_NO_EMAIL', 'Your account has no email address.');

    const parsed = CreateFarmSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw codedBadRequest('INVALID_FARM_PAYLOAD', 'Invalid farm payload.');

    // P10.5 — a referral cookie from `/r/{code}`. Whether this is the
    // person's FIRST farm is measured BEFORE the farm exists; afterwards every
    // caller "has a farm". Read only when a cookie is present, so an ordinary
    // farm creation pays nothing.
    const referralCode = req.cookies.get(REFERRAL_COOKIE)?.value ?? null;
    const hadFarmBefore = referralCode ? (await listMyFarms(ctx.userId)).length > 0 : false;

    const result = await createFarmForUser(
        {
            requestId: getRequestContext()?.requestId ?? crypto.randomUUID(),
            userId: ctx.userId,
            userEmail,
        },
        {
            name: parsed.data.name,
            eik: parsed.data.eik ?? null,
            urn: parsed.data.urn ?? null,
            idempotencyKey: req.headers.get('Idempotency-Key'),
        },
    );

    const response = jsonResponse(result, { status: 201 });
    if (referralCode) {
        // BEST-EFFORT, and after the farm exists. A referral is a count shown
        // to the inviter; it grants nothing, so a failure to record one must
        // never cost the invitee the farm they just created.
        try {
            const outcome = await attributeReferral({
                inviteeUserId: ctx.userId,
                rawCode: referralCode,
                hadFarmBefore,
                farmTenantId: result.farm.id,
            });
            logger.info('referral.attribution_outcome', { component: 'referrals', outcome });
        } catch (err) {
            logger.warn('referral.attribution_failed', {
                component: 'referrals',
                error: err instanceof Error ? err.message : String(err),
            });
        }
        // Spent either way: a cookie that outlived its first farm would
        // attribute nothing (`had_farm`) and only cost a query next time.
        response.cookies.delete(REFERRAL_COOKIE);
    }
    return response;
}, { rateLimit: { config: FARM_CREATE_LIMIT, scope: 'farm-create' } });

/**
 * GET /api/me/farms — the farms the caller belongs to, for a farm switcher.
 *
 * ## UNGATED, unlike the POST above, and that asymmetry is deliberate
 *
 * Requested by agrent-ios and agreed: if `social.farm-registration` is ever
 * switched off, a person must still be able to move between farms they already
 * belong to. Only *adding* a farm follows the flag. Being unable to reach a
 * farm you are a member of is a worse failure than being unable to create one,
 * and a dark-launch rail is meant to gate new surface rather than strand
 * existing access.
 *
 * **A weakness in the gate check this exposes**, worth knowing before someone
 * adds a third handler here: `tests/guards/social-routes-are-flag-gated.test.ts`
 * reads the FILE and asserts it contains a gate call. It is satisfied by the
 * POST, so an ungated GET in the same file passes silently. That is correct
 * here and would be wrong for a handler that should be gated, so the guard
 * cannot be relied on per-handler. Raised separately.
 *
 * ## Ordering is a contract, not a convenience
 *
 * `farms[0]` is the oldest active membership, which is the same farm
 * `/api/auth/me` names — so a client can reconcile this list against the farm
 * it opens on a fresh install. That only holds because #1389 gave `/me` the
 * same `deletedAt` predicate.
 */
export const GET = withApiErrorHandling(async (req: NextRequest) => {
    // `getUserCtx`, not `auth()` (#1579). It refuses three callers this route
    // used to answer: an `iflk_` API key presented as a person credential
    // (which must not be served as the cookie's user), an MFA-pending session,
    // and — on a social surface — the operator-only persona. This is an
    // `account` surface, so a MECHANISATOR is correctly NOT refused.
    const ctx = await getUserCtx(req);

    const farms = await listMyFarms(ctx.userId);
    return jsonResponse({ farms }, { status: 200 });
});
