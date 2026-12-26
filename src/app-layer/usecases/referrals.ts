/**
 * Referrals — P10.5 (#1201), owner ruling OD28 (2026-12-20): a farmer invites
 * another farmer to register a farm of their OWN, mainly through Viber.
 *
 * ## What a referral is NOT
 *
 * It is not a membership grant, an access key or a seat. Nothing here writes a
 * `TenantMembership`, spends or mints an `AccessKey`, or touches `User`. The
 * invitee walks the ordinary `/start` wizard and is held at `/access-key`
 * exactly like anybody else; the referral only RECORDS, afterwards, that they
 * came by this code. `tests/guardrails/no-auto-join.test.ts` keeps this file
 * off its membership allowlist, and `referrals-grant-nothing` pins the rest.
 *
 * ## Three funnel numbers, three different sources
 *
 *   · **shared** — usage events (`referral_share_*`), sent by the inviter's
 *     client from inside a farm, like the share kit's. Not here.
 *   · **opened** — `ReferralCode.openCount`, bumped by the landing page's
 *     script. The page is anonymous, so a usage event (tenant + user) has
 *     nothing to attach to; a counter on the code row has.
 *   · **registered** — `ReferralAttribution` rows, written at the invitee's
 *     FIRST farm.
 *
 * The inviter sees opens as a COUNT, and registrations as the FARMS that
 * registered (owner ruling 2026-12-20) — by the farm's PUBLISHED brand name
 * only, else a neutral placeholder. A farm's registered name can be a sole
 * trader's own name (OD2), so the unpublished one is never shown; publishing a
 * brand is the farm's own decision to be named. Never the person.
 *
 * ## Privileged path, so the `where` clause IS the control
 *
 * Both tables deny `app_user` outright, so every read here runs on the global
 * client and is keyed on the caller's own id — the P5.6a posture. A dropped
 * `userId` clause would hand one inviter another's counts.
 */
import { Prisma } from '@prisma/client';

import type { UserContext } from '@/app-layer/types';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { isAccountSuspended } from '@/lib/auth/suspension';
import { logger } from '@/lib/observability/logger';
import { isFeatureEnabled } from '@/lib/feature-flags';
import prisma from '@/lib/prisma';
import { generateReferralCode, normaliseReferralCode, referralUrl } from '@/lib/referrals/code';

import { resolvePublishedNames } from './person-attribution';

export interface ReferredFarmView {
    /** The farm's PUBLISHED brand name, or null — never the registered name. */
    readonly name: string | null;
    readonly registeredAt: string;
}

export interface OwnReferralView {
    /** Null until the caller asks for one with `ensureOwnReferral`. */
    readonly code: string | null;
    readonly url: string | null;
    /** Landing-page opens. A funnel number, not a count of people. */
    readonly opened: number;
    /** People who went on to register a farm of their own. */
    readonly registered: number;
    /** The most recent of those farms, newest first (bounded). */
    readonly farms: readonly ReferredFarmView[];
}

/** How many referred farms the inviter's list shows; `registered` counts all. */
export const REFERRED_FARMS_SHOWN = 50;

const VIEW_SELECT = {
    id: true,
    code: true,
    openCount: true,
    _count: { select: { attributions: true } },
} as const;

/**
 * The farms behind a code's attributions, named only where the farm itself
 * published a brand. One `in:` read for the names — never a read per farm.
 */
async function referredFarms(referralCodeId: string): Promise<ReferredFarmView[]> {
    const rows = await prisma.referralAttribution.findMany({
        where: { referralCodeId },
        orderBy: { createdAt: 'desc' },
        take: REFERRED_FARMS_SHOWN,
        select: { farmTenantId: true, createdAt: true },
    });
    const tenantIds = rows.map((r) => r.farmTenantId).filter((id): id is string => id != null);
    const brands = tenantIds.length
        ? await prisma.farmBrand.findMany({
              // `published: true` IS the disclosure rule: an unpublished
              // brand's name is the farm's private draft.
              where: { tenantId: { in: tenantIds }, published: true, removedByModerationAt: null },
              select: { tenantId: true, displayName: true },
              take: REFERRED_FARMS_SHOWN,
          })
        : [];
    const names = new Map(brands.map((b) => [b.tenantId, b.displayName?.trim() || null]));
    return rows.map((r) => ({
        name: (r.farmTenantId && names.get(r.farmTenantId)) || null,
        registeredAt: r.createdAt.toISOString(),
    }));
}

async function view(
    row: { id: string; code: string; openCount: number; _count: { attributions: number } } | null,
): Promise<OwnReferralView> {
    if (!row) return { code: null, url: null, opened: 0, registered: 0, farms: [] };
    return {
        code: row.code,
        url: referralUrl(row.code, getAppBaseUrl()),
        opened: row.openCount,
        registered: row._count.attributions,
        farms: row._count.attributions > 0 ? await referredFarms(row.id) : [],
    };
}

/** The caller's own code and its counts. Writes nothing. */
export async function readOwnReferral(ctx: Pick<UserContext, 'userId'>): Promise<OwnReferralView> {
    const row = await prisma.referralCode.findUnique({
        where: { userId: ctx.userId },
        select: VIEW_SELECT,
    });
    return await view(row);
}

/**
 * The caller's code, minted on first ask. Idempotent: asking again returns the
 * same code, because a link already forwarded to a Viber group must keep
 * working — there is no "regenerate".
 */
export async function ensureOwnReferral(ctx: Pick<UserContext, 'userId'>): Promise<OwnReferralView> {
    const existing = await readOwnReferral(ctx);
    if (existing.code) return existing;

    // A collision on `code` (≈2^-49 a pair) or a concurrent first ask (unique
    // on `userId`) both surface as P2002. Three tries covers the first; the
    // re-read after the loop covers the second.
    for (let attempt = 0; attempt < 3; attempt += 1) { // guardrail-allow: n+1
        try {
            await prisma.referralCode.create({
                data: { userId: ctx.userId, code: generateReferralCode() },
                select: { id: true },
            });
            logger.info('referral.code_created', { component: 'referrals' });
            break;
        } catch (err) {
            if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
        }
    }
    return readOwnReferral(ctx);
}

/**
 * The code's row, if it exists AND the flag is on for the person who owns it.
 *
 * Resolved for the OWNER, not for the anonymous visitor: a cohort-gated
 * `social.referrals` row answers off for a null user, so asking on the
 * visitor's behalf would 404 every link a cohort member shared. The person
 * whose invitation it is decides whether it is live — which also means turning
 * the flag off kills every outstanding link within the flag cache's 30s.
 */
export async function resolveLiveReferral(
    rawCode: unknown,
): Promise<{ id: string; userId: string; code: string } | null> {
    const code = normaliseReferralCode(rawCode);
    if (!code) return null;
    const row = await prisma.referralCode.findUnique({
        where: { code },
        select: { id: true, userId: true, code: true },
    });
    if (!row) return null;
    return (await isFeatureEnabled('social.referrals', row.userId)) ? row : null;
}

/**
 * The name the landing page shows for whoever sent the invitation (owner
 * ruling 2026-12-20): their PUBLISHED `PersonProfile.displayName`, else none.
 *
 * Never `User.name`. That column is encrypted because it is personal data and
 * is published nowhere; a person becomes nameable on a public page only by
 * choosing a public name.
 *
 * The shared attribution rule decides (`resolvePublishedNames`): published
 * only, and never while the person has asked to be deleted, or after. This page
 * is anonymous and its link is forwarded in groups, so a SUSPENDED person is
 * not named here either. The invitation itself keeps working, with no name.
 */
export async function readInviterPublicName(inviterUserId: string): Promise<string | null> {
    if (await isAccountSuspended(inviterUserId)) return null;
    return (await resolvePublishedNames(prisma, [inviterUserId])).get(inviterUserId) ?? null;
}

/**
 * The landing page was opened by a browser that ran its script.
 *
 * Answers nothing: an unknown code and a known one are indistinguishable to
 * the anonymous caller, so the endpoint is not a validity oracle for codes.
 */
export async function recordReferralOpen(rawCode: unknown): Promise<void> {
    const referral = await resolveLiveReferral(rawCode);
    if (!referral) return;
    await prisma.referralCode.update({
        where: { id: referral.id },
        data: { openCount: { increment: 1 } },
        select: { id: true },
    });
    logger.info('referral.opened', { component: 'referrals' });
}

export type AttributionOutcome =
    | 'attributed'
    | 'no_code'
    | 'unknown_code'
    | 'own_code'
    | 'had_farm'
    | 'already_attributed';

/**
 * Record that `inviteeUserId` registered their first farm after following
 * `rawCode`. Called by `POST /api/me/farms` AFTER the farm exists.
 *
 * `hadFarmBefore` is measured by the caller BEFORE creating the farm: a person
 * who already ran a farm and adds a second one was not brought here by this
 * invitation, and counting them would turn the counter into a count of farms
 * created by anybody who once clicked a link.
 *
 * Grants nothing. Returns the outcome for the log line and the test; the route
 * never shows it to anybody.
 */
export async function attributeReferral(input: {
    inviteeUserId: string;
    rawCode: unknown;
    hadFarmBefore: boolean;
    /** The farm just created — shown to the inviter by its published name only. */
    farmTenantId: string | null;
}): Promise<AttributionOutcome> {
    if (!normaliseReferralCode(input.rawCode)) return 'no_code';
    if (input.hadFarmBefore) return 'had_farm';

    // A code whose owner's flag is off is treated as unknown: a dead link
    // records nothing, in the same way it renders nothing.
    const referral = await resolveLiveReferral(input.rawCode);
    if (!referral) return 'unknown_code';
    // Following your own link proves nothing about whether it works.
    if (referral.userId === input.inviteeUserId) return 'own_code';

    try {
        await prisma.referralAttribution.create({
            data: {
                referralCodeId: referral.id,
                inviteeUserId: input.inviteeUserId,
                farmTenantId: input.farmTenantId,
            },
            select: { id: true },
        });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            return 'already_attributed';
        }
        throw err;
    }
    logger.info('referral.attributed', { component: 'referrals' });
    return 'attributed';
}
