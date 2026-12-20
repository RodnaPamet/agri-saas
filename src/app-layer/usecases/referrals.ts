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
 * The inviter sees the last two as COUNTS. Never who opened, never who
 * registered: a count is what a person needs to know their invitation worked,
 * and a name would tell them which neighbour signed up without that
 * neighbour's say.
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
import { logger } from '@/lib/observability/logger';
import { isFeatureEnabled } from '@/lib/feature-flags';
import prisma from '@/lib/prisma';
import { generateReferralCode, normaliseReferralCode, referralUrl } from '@/lib/referrals/code';

export interface OwnReferralView {
    /** Null until the caller asks for one with `ensureOwnReferral`. */
    readonly code: string | null;
    readonly url: string | null;
    /** Landing-page opens. A funnel number, not a count of people. */
    readonly opened: number;
    /** People who went on to register a farm of their own. */
    readonly registered: number;
}

function view(row: { code: string; openCount: number; _count: { attributions: number } } | null): OwnReferralView {
    if (!row) return { code: null, url: null, opened: 0, registered: 0 };
    return {
        code: row.code,
        url: referralUrl(row.code, getAppBaseUrl()),
        opened: row.openCount,
        registered: row._count.attributions,
    };
}

const VIEW_SELECT = {
    code: true,
    openCount: true,
    _count: { select: { attributions: true } },
} as const;

/** The caller's own code and its counts. Writes nothing. */
export async function readOwnReferral(ctx: Pick<UserContext, 'userId'>): Promise<OwnReferralView> {
    const row = await prisma.referralCode.findUnique({
        where: { userId: ctx.userId },
        select: VIEW_SELECT,
    });
    return view(row);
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
            data: { referralCodeId: referral.id, inviteeUserId: input.inviteeUserId },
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
