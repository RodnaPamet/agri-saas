/**
 * Giving an organisation a second administrator before its only ORG_ADMIN
 * deletes their account (#3797): the farm handover's sibling
 * (`sole-owner-handover.ts`, owner decision 2026-12-22), offered on the same
 * screen, before the request and during the 30-day freeze.
 *
 * Erasure deletes the person's `OrgMembership`, and nothing refuses it when
 * they were the last ORG_ADMIN — the farm's answer too: warn, offer, go ahead.
 * The farms under the organisation and their owners are untouched; what is
 * lost is anybody who can add farms or people to it.
 *
 * One difference: the caller is not demoted. An organisation may have several
 * ORG_ADMINs, so making a colleague one is all it takes, and a person who then
 * cancels the deletion has lost nothing.
 *
 * Person-scoped like its sibling, so the same rules apply: the caller's own
 * ORG_ADMIN membership is checked here, again under the lock; an organisation
 * they do not administer and one that does not exist are one answer; and the
 * second factor is owed for ANY of the caller's farms, which is how
 * `getOrgCtx` reads it, because an organisation spans several.
 */
import type { Prisma } from '@prisma/client';

import prisma from '@/lib/prisma';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { codedConflict, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { getOrgPermissions } from '@/lib/permissions';

import type { UserContext } from '../types';
import { changeOrgMemberRole } from './org-members';
import { MAX_CANDIDATES, usable, withinMailWait } from './sole-owner-handover';

type HandoverCtx = Pick<UserContext, 'userId' | 'requestId' | 'mfaPendingTenantIds'>;

/** An organisation the caller is the only usable ORG_ADMIN of. */
export interface OrgLeftWithoutAdmin {
    readonly orgSlug: string;
    readonly orgName: string;
    /** Not-erased members other than the caller — 0 means alone. */
    readonly otherMembers: number;
    /** This session owes one of the caller's farms its code; `candidates` is then empty. */
    readonly needsSecondFactor: boolean;
    /** At most {@link MAX_CANDIDATES}. */
    readonly candidates: ReadonlyArray<{ userId: string; name: string | null; email: string }>;
}

/** Organisations a person can administer alone — bounded, a person has few. */
const MAX_ORGS = 50;

const owesSecondFactor = (ctx: Pick<UserContext, 'mfaPendingTenantIds'>): boolean =>
    (ctx.mfaPendingTenantIds?.length ?? 0) > 0;

/** Every organisation where the caller is the ONLY ORG_ADMIN with a usable account. */
export async function listOrgsLeftWithoutAdmin(
    ctx: Pick<UserContext, 'userId' | 'mfaPendingTenantIds'>,
): Promise<OrgLeftWithoutAdmin[]> {
    const mine = await prisma.orgMembership.findMany({
        where: { userId: ctx.userId, role: 'ORG_ADMIN' },
        select: { organizationId: true, organization: { select: { slug: true, name: true } } },
        orderBy: { createdAt: 'asc' },
        take: MAX_ORGS,
    });
    if (mine.length === 0) return [];

    const others = await prisma.orgMembership.findMany({
        where: { organizationId: { in: mine.map((m) => m.organizationId) }, userId: { not: ctx.userId } },
        select: {
            organizationId: true,
            userId: true,
            role: true,
            user: {
                select: { name: true, email: true, suspendedAt: true, deletionRequestedAt: true, pseudonymisedAt: true },
            },
        },
        orderBy: { createdAt: 'asc' },
        take: MAX_ORGS * (MAX_CANDIDATES + 1),
    });

    const owed = owesSecondFactor(ctx);
    return mine.flatMap(({ organizationId, organization }) => {
        const members = others.filter((m) => m.organizationId === organizationId && m.user.pseudonymisedAt == null);
        const canAct = members.filter((m) => usable(m.user));
        if (canAct.some((m) => m.role === 'ORG_ADMIN')) return [];
        return [{
            orgSlug: organization.slug,
            orgName: organization.name,
            otherMembers: members.length,
            needsSecondFactor: owed,
            candidates: owed
                ? []
                : canAct.slice(0, MAX_CANDIDATES).map((m) => ({
                      userId: m.userId,
                      name: m.user.name?.trim() || null,
                      email: m.user.email,
                  })),
        }];
    });
}

export interface HandOverOrgInput {
    readonly orgSlug: string;
    readonly newAdminUserId: string;
}

/** Make `newAdminUserId` an ORG_ADMIN of the caller's organisation. */
export async function handOverOrg(ctx: HandoverCtx, input: HandOverOrgInput): Promise<HandOverOrgResult> {
    // Read once before any lock for the ordinary refusal, and once more under
    // the locks, where it decides.
    const check = async (db: Prisma.TransactionClient | typeof prisma) => {
        const mine = await db.orgMembership.findFirst({
            where: { userId: ctx.userId, role: 'ORG_ADMIN', organization: { slug: input.orgSlug } },
            select: { organization: { select: { id: true, slug: true, name: true } } },
        });
        if (!mine) {
            throw codedNotFound('ORG_NOT_ADMINISTERED', 'You are not an administrator of that organisation.');
        }
        if (owesSecondFactor(ctx)) throw codedForbidden('MFA_REQUIRED', 'MFA verification required.');
        const theirs = await db.orgMembership.findFirst({
            where: {
                organizationId: mine.organization.id,
                userId: { equals: input.newAdminUserId, not: ctx.userId },
                user: { suspendedAt: null, deletionRequestedAt: null, pseudonymisedAt: null },
            },
            select: { user: { select: { email: true, uiLanguage: true } } },
        });
        if (!theirs) {
            throw codedConflict(
                'ORG_HANDOVER_CANDIDATE_INELIGIBLE',
                'That person cannot become an administrator of this organisation.',
            );
        }
        return { org: mine.organization, to: theirs.user };
    };

    const { org, to } = await check(prisma);
    const change = await changeOrgMemberRole(
        {
            requestId: ctx.requestId,
            userId: ctx.userId,
            organizationId: org.id,
            orgSlug: org.slug,
            orgRole: 'ORG_ADMIN',
            permissions: getOrgPermissions('ORG_ADMIN'),
        },
        { userId: input.newAdminUserId, role: 'ORG_ADMIN' },
        { alsoLock: [ctx.userId], check: async (tx) => { await check(tx); } },
    );

    logger.info('sole-admin-handover.promoted', {
        component: 'sole-admin-handover',
        organizationId: org.id,
        fromUserId: ctx.userId,
        toUserId: input.newAdminUserId,
        transition: change.transition,
    });

    // Already an administrator (a repeated request): nothing to tell them.
    if (change.transition !== 'noop') {
        await withinMailWait(tellNewAdmin(ctx.userId, org.name, to.email, to.uiLanguage));
    }
    return { orgSlug: org.slug, newAdminUserId: input.newAdminUserId };
}

export type HandOverOrgResult = HandOverOrgInput;

/** The new administrator's email, in their own language. Best-effort, like the farm's. */
async function tellNewAdmin(
    previousAdminUserId: string,
    orgName: string,
    toEmail: string,
    uiLanguage: string | null,
): Promise<void> {
    try {
        const previous = await prisma.user.findUnique({ where: { id: previousAdminUserId }, select: { name: true } });
        const locale = resolveRecipientLocale(uiLanguage);
        const subject = await translateFor(locale, 'accountDeletion.orgHandover.emailSubject', { org: orgName });
        const previousAdmin =
            previous?.name?.trim() ||
            (await translateFor(locale, 'accountDeletion.orgHandover.emailPreviousAdminFallback'));
        const body = await translateFor(locale, 'accountDeletion.orgHandover.emailBody', { previousAdmin, org: orgName });
        await sendEmail({ purpose: 'org-admin-handover', to: toEmail, subject, text: body });
    } catch (err) {
        logger.warn('sole-admin-handover.email_failed', {
            component: 'sole-admin-handover',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
