/**
 * Handing a farm over before its sole owner deletes their account
 * (owner decision 2026-12-22).
 *
 * Erasure never touches `TenantMembership` — the personal-data registry covers
 * TENANTLESS tables only — so a farm whose only ACTIVE OWNER deletes their
 * account keeps an "owner" that is an anonymised `User` nobody can sign in as:
 * from then on nobody can invite, change a role or close the farm. This module
 * is what the deletion screens (web and phone) offer BEFORE the request, and
 * still during the 30-day freeze:
 *
 *   * {@link listFarmsLeftWithoutOwner} — every farm where the caller is the
 *     ONLY active owner, with the colleagues who could take over;
 *   * {@link handOverFarm} — make one of them the owner.
 *
 * ## Person-scoped, so ownership is checked here
 *
 * The routes live under `/api/account/` and carry no farm slug in the path,
 * so nothing upstream has resolved a tenant or a role. Every read is filtered
 * by the caller's OWN ACTIVE OWNER membership, and the handover re-reads it
 * inside the transaction: a caller can hand over only a farm they own at that
 * moment. A slug the caller does not own — or that names no farm — is one
 * answer, `FARM_NOT_OWNED`, so the route cannot be used to learn which slugs
 * exist.
 *
 * ## Who may become owner
 *
 * An ACTIVE member of that farm, other than the caller, whose account is not
 * suspended, not awaiting deletion and not erased, and who is not a
 * МЕХАНИЗАТОР. OWNER replaces the role outright, so a machine operator made
 * owner would leave the operator lockdown and hold billing and deletion; the
 * screen tells the person to change that member's role first. The check and
 * the promotion run in ONE transaction, so a member suspended in between
 * cannot become owner.
 *
 * ## The transfer itself
 *
 * The existing shape (`transferTenantOwnership`): promote the new owner
 * first, then demote the caller to ADMIN, so the last-OWNER trigger is
 * satisfied throughout. Audited on the same transaction as
 * `TENANT_OWNERSHIP_TRANSFERRED` (TenantMembership is a fail-closed audit
 * entity: no transfer without its row). The new owner is then told by email,
 * in THEIR language, best-effort after the commit — a mail failure must not
 * undo a handover that has happened.
 */
import prisma from '@/lib/prisma';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { codedConflict, codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { translateFor } from '@/lib/i18n/server-messages';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { sendEmail } from '@/lib/mailer';

import type { UserContext } from '../types';

/** A colleague who could take the farm over. */
export interface HandoverCandidate {
    readonly userId: string;
    readonly name: string | null;
    readonly role: string;
}

/** A farm the caller is the only active owner of. */
export interface FarmLeftWithoutOwner {
    readonly tenantSlug: string;
    readonly farmName: string;
    /** ACTIVE members other than the caller — 0 means the caller is alone. */
    readonly otherActiveMembers: number;
    readonly candidates: readonly HandoverCandidate[];
}

/** Farms a person can be the only owner of — bounded, a person has few. */
const MAX_FARMS = 50;
/** Members listed per farm as candidates. */
const MAX_CANDIDATES = 200;

/** Whether a member's ACCOUNT may become owner. */
const ELIGIBLE_USER = {
    suspendedAt: null,
    deletionRequestedAt: null,
    pseudonymisedAt: null,
} as const;

/**
 * Every live farm where the caller is the ONLY active owner, with the people
 * who could take it over. A farm with a second active owner needs nothing and
 * is left out.
 */
export async function listFarmsLeftWithoutOwner(
    ctx: Pick<UserContext, 'userId'>,
): Promise<FarmLeftWithoutOwner[]> {
    const owned = await prisma.tenantMembership.findMany({
        where: {
            userId: ctx.userId,
            role: 'OWNER',
            status: 'ACTIVE',
            tenant: { deletedAt: null },
        },
        select: { tenantId: true, tenant: { select: { slug: true, name: true } } },
        orderBy: { createdAt: 'asc' },
        take: MAX_FARMS,
    });
    if (owned.length === 0) return [];
    const tenantIds = owned.map((o) => o.tenantId);

    // Everybody ACTIVE in those farms other than the caller, in one read. The
    // owner count and the candidates both come from it.
    const others = await prisma.tenantMembership.findMany({
        where: { tenantId: { in: tenantIds }, status: 'ACTIVE', userId: { not: ctx.userId } },
        select: {
            tenantId: true,
            userId: true,
            role: true,
            user: {
                select: {
                    name: true,
                    suspendedAt: true,
                    deletionRequestedAt: true,
                    pseudonymisedAt: true,
                },
            },
        },
        orderBy: { createdAt: 'asc' },
        take: MAX_FARMS * MAX_CANDIDATES,
    });

    const out: FarmLeftWithoutOwner[] = [];
    for (const farm of owned) {
        const members = others.filter((m) => m.tenantId === farm.tenantId);
        // Another active owner: the farm is not left without one.
        if (members.some((m) => m.role === 'OWNER')) continue;
        out.push({
            tenantSlug: farm.tenant.slug,
            farmName: farm.tenant.name,
            otherActiveMembers: members.length,
            candidates: members
                .filter(
                    (m) =>
                        m.role !== 'MECHANISATOR' &&
                        m.user.suspendedAt == null &&
                        m.user.deletionRequestedAt == null &&
                        m.user.pseudonymisedAt == null,
                )
                .slice(0, MAX_CANDIDATES)
                .map((m) => ({ userId: m.userId, name: m.user.name?.trim() || null, role: m.role })),
        });
    }
    return out;
}

export interface HandOverFarmInput {
    readonly tenantSlug: string;
    readonly newOwnerUserId: string;
}

export interface HandOverFarmResult {
    readonly tenantSlug: string;
    readonly newOwnerUserId: string;
    readonly previousOwnerRole: 'ADMIN';
}

const farmNotOwned = (): never => {
    throw codedNotFound(
        'FARM_NOT_OWNED',
        'You are not an active owner of that farm.',
    );
};

const candidateIneligible = (): never => {
    throw codedConflict(
        'HANDOVER_CANDIDATE_INELIGIBLE',
        'That person cannot become the owner of this farm.',
    );
};

/**
 * Make `newOwnerUserId` the owner of the caller's farm, and the caller ADMIN.
 */
export async function handOverFarm(
    ctx: Pick<UserContext, 'userId' | 'requestId'>,
    input: HandOverFarmInput,
): Promise<HandOverFarmResult> {
    if (input.newOwnerUserId === ctx.userId) candidateIneligible();

    const done = await prisma.$transaction(async (tx) => {
        // The caller's ownership, read NOW and inside the transaction.
        const mine = await tx.tenantMembership.findFirst({
            where: {
                userId: ctx.userId,
                role: 'OWNER',
                status: 'ACTIVE',
                tenant: { slug: input.tenantSlug, deletedAt: null },
            },
            select: { id: true, tenantId: true, tenant: { select: { name: true } } },
        });
        if (!mine) farmNotOwned();
        const owner = mine!;

        // The candidate, checked in the SAME transaction as the promotion.
        const theirs = await tx.tenantMembership.findFirst({
            where: {
                tenantId: owner.tenantId,
                userId: input.newOwnerUserId,
                status: 'ACTIVE',
                role: { not: 'MECHANISATOR' },
                user: ELIGIBLE_USER,
            },
            select: { id: true, role: true, user: { select: { email: true, uiLanguage: true } } },
        });
        if (!theirs) candidateIneligible();
        const candidate = theirs!;

        // Promote first, then demote: the last-OWNER trigger holds throughout.
        await tx.tenantMembership.update({ where: { id: candidate.id }, data: { role: 'OWNER' } });
        await tx.tenantMembership.update({ where: { id: owner.id }, data: { role: 'ADMIN' } });

        await appendAuditEntry(
            {
                tenantId: owner.tenantId,
                userId: ctx.userId,
                actorType: 'USER',
                entity: 'TenantMembership',
                entityId: candidate.id,
                action: 'TENANT_OWNERSHIP_TRANSFERRED',
                requestId: ctx.requestId,
                detailsJson: {
                    category: 'membership',
                    fromUserId: ctx.userId,
                    toUserId: input.newOwnerUserId,
                    newOwnerMembershipId: candidate.id,
                    newOwnerPreviousRole: candidate.role,
                    previousOwnerMembershipId: owner.id,
                    previousOwnerNewRole: 'ADMIN',
                    reason: 'account-deletion-handover',
                },
            },
            tx as never,
            { onCallerTransaction: true },
        );

        return { tenantId: owner.tenantId, farmName: owner.tenant.name, candidate };
    });

    logger.info('sole-owner-handover.transferred', {
        component: 'sole-owner-handover',
        tenantId: done.tenantId,
        fromUserId: ctx.userId,
        toUserId: input.newOwnerUserId,
    });

    await tellNewOwner(ctx.userId, done.farmName, done.candidate.user.email, done.candidate.user.uiLanguage);

    return {
        tenantSlug: input.tenantSlug,
        newOwnerUserId: input.newOwnerUserId,
        previousOwnerRole: 'ADMIN',
    };
}

/**
 * The new owner's email, in their own language. Best-effort: the handover has
 * committed, and a mailer failure is logged rather than undoing it.
 */
async function tellNewOwner(
    previousOwnerUserId: string,
    farmName: string,
    toEmail: string,
    uiLanguage: string | null,
): Promise<void> {
    try {
        const previous = await prisma.user.findUnique({
            where: { id: previousOwnerUserId },
            select: { name: true },
        });
        const locale = resolveRecipientLocale(uiLanguage);
        const subject = await translateFor(locale, 'accountDeletion.handover.emailSubject', { farm: farmName });
        const previousOwner =
            previous?.name?.trim() ||
            (await translateFor(locale, 'accountDeletion.handover.emailPreviousOwnerFallback'));
        const body = await translateFor(locale, 'accountDeletion.handover.emailBody', {
            previousOwner,
            farm: farmName,
        });
        await sendEmail({ purpose: 'ownership-handover', to: toEmail, subject, text: body });
    } catch (err) {
        logger.warn('sole-owner-handover.email_failed', {
            component: 'sole-owner-handover',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
