/**
 * Handing a farm over before its sole owner deletes their account
 * (owner decision 2026-12-22).
 *
 * Erasure pseudonymises the person and keeps the only owner's membership row
 * (#3784 keeps a sole owner's row), so the farm is left with no owner anybody
 * can sign in as. An administrator can still invite people and change
 * roles; what is lost is an owner, and with it the ability to appoint one,
 * manage billing or close the farm. This module is what the deletion screens
 * (web and phone) offer BEFORE the request, and still during the 30-day
 * freeze:
 *
 *   * {@link listFarmsLeftWithoutOwner} — every farm where the caller is the
 *     only owner with a usable account, with the colleagues who could take
 *     over;
 *   * {@link handOverFarm} — make one of them the owner.
 *
 * A handover takes effect at once and is NOT reversed if the person later
 * cancels the deletion.
 *
 * ## Person-scoped, so ownership is checked here
 *
 * The routes live under `/api/account/` and carry no farm slug in the path,
 * so nothing upstream has resolved a tenant or a role. Every read is filtered
 * by the caller's OWN ACTIVE OWNER membership, and the handover re-reads it
 * under a row lock: a caller can hand over only a farm they own at that
 * moment. A slug the caller does not own — or that names no farm — is one
 * answer, `FARM_NOT_OWNED`, so the route cannot be used to learn which slugs
 * exist.
 *
 * Nothing upstream checked that farm's second factor either, so it is checked
 * here, from the farms `getUserCtx` says this session still owes a code
 * (`mfaPendingTenantIds`): a session that owes the farm's code is refused
 * `MFA_REQUIRED`, and the list shows that farm with no candidates.
 *
 * ## Who may become owner
 *
 * An ACTIVE member of that farm, other than the caller, whose account is not
 * suspended, not awaiting deletion and not erased, and who is not a
 * МЕХАНИЗАТОР. OWNER replaces the role outright, so a machine operator made
 * owner would leave the operator lockdown and hold billing and deletion; the
 * screen tells the person to change that member's role first.
 *
 * ## The transfer itself
 *
 * The caller's and the candidate's `User` rows are locked FOR SHARE, then both
 * membership rows FOR UPDATE in id order, and only then are the checks made —
 * so two handovers of one farm at once leave ONE new owner (the second finds
 * the caller is no longer owner), and a suspension racing the handover waits
 * for it rather than slipping between the check and the promotion. Promotion
 * first, then the caller to ADMIN, so the last-OWNER trigger holds throughout.
 *
 * `User` BEFORE memberships is the erasure's order (`@/lib/db/user-row-lock`),
 * so a handover racing the erasure of either person waits instead of
 * deadlocking with it (#3815). The caller's row is in that lock because the
 * audit entry below references it.
 *
 * The promotion CLEARS `customRoleId`: a custom role replaces the membership's
 * permissions with its base role's (`tenant-context.ts`), and no custom role
 * carries OWNER's, so an owner with one would hold none of an owner's rights —
 * the state `custom-roles.ts` refuses to create (#3201). The cleared id is in
 * the audit entry.
 *
 * Audited on the same transaction as `TENANT_OWNERSHIP_TRANSFERRED`
 * (TenantMembership is a fail-closed audit entity: no transfer without its
 * row). The new owner is then told by email, in THEIR language, best-effort
 * after the commit — a mail failure must not undo a handover that has
 * happened.
 */
import prisma from '@/lib/prisma';
import { refuseErasedAccount, shareLockUserRows } from '@/lib/db/user-row-lock';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { codedConflict, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { translateFor } from '@/lib/i18n/server-messages';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { sendEmail } from '@/lib/mailer';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';

import type { UserContext } from '../types';

/** A colleague who could take the farm over. */
export interface HandoverCandidate {
    readonly userId: string;
    readonly name: string | null;
    /** Owners already see it under «Членове»; here it tells two «Мария» apart. */
    readonly email: string;
    readonly role: string;
}

/** A farm the caller is the only usable owner of. */
export interface FarmLeftWithoutOwner {
    readonly tenantSlug: string;
    readonly farmName: string;
    /** ACTIVE, not-erased members other than the caller — 0 means alone. */
    readonly otherActiveMembers: number;
    /** Of those, machine operators — who cannot be chosen until their role changes. */
    readonly excludedMechanisators: number;
    /**
     * True when this session has not presented the farm's second factor: a
     * handover there answers `MFA_REQUIRED`, so a client asks for the code
     * rather than reading the empty `candidates` as "nobody can take over".
     */
    readonly needsSecondFactor: boolean;
    /** At most {@link MAX_CANDIDATES}; empty while `needsSecondFactor`. */
    readonly candidates: readonly HandoverCandidate[];
}

/** Farms a person can be the only owner of — bounded, a person has few. */
const MAX_FARMS = 50;
/** Members listed per farm as candidates. */
export const MAX_CANDIDATES = 200;

type HandoverCtx = Pick<UserContext, 'userId' | 'requestId' | 'mfaPendingTenantIds'>;

interface AccountState {
    suspendedAt: Date | null;
    deletionRequestedAt: Date | null;
    pseudonymisedAt: Date | null;
}

/** An account somebody can sign in as and act with. */
export const usable = (u: AccountState): boolean =>
    u.suspendedAt == null && u.deletionRequestedAt == null && u.pseudonymisedAt == null;

/**
 * Every live farm where the caller is the ONLY owner with a usable account,
 * with the people who could take it over. A farm with a second usable owner
 * needs nothing and is left out; a second owner who is suspended, leaving or
 * erased does not count, because nobody can act as them either.
 */
export async function listFarmsLeftWithoutOwner(
    ctx: Pick<UserContext, 'userId' | 'mfaPendingTenantIds'>,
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
    // owner check, the count and the candidates all come from it.
    const others = await prisma.tenantMembership.findMany({
        where: { tenantId: { in: tenantIds }, status: 'ACTIVE', userId: { not: ctx.userId } },
        select: {
            tenantId: true,
            userId: true,
            role: true,
            entraGateDeniedAt: true,
            user: {
                select: {
                    name: true,
                    email: true,
                    suspendedAt: true,
                    deletionRequestedAt: true,
                    pseudonymisedAt: true,
                },
            },
        },
        orderBy: { createdAt: 'asc' },
        take: MAX_FARMS * (MAX_CANDIDATES + 1),
    });

    // The gate's verdict counts only while that farm still has the gate on
    // (`farmsHeldByEntraGate`), so a stamp left behind after a farm switched
    // it off excludes nobody. Keyed per membership: farm + person.
    // One read for every stamped member: the farms whose gate is still on.
    const gatedFarms = await farmsHeldByEntraGate(others);
    const held = new Set(
        others
            .filter((m) => m.entraGateDeniedAt && gatedFarms.has(m.tenantId))
            .map((m) => `${m.tenantId}:${m.userId}`),
    );

    const out: FarmLeftWithoutOwner[] = [];
    for (const farm of owned) {
        // An erased account is nobody: not a colleague, not an owner.
        const members = others.filter((m) => m.tenantId === farm.tenantId && m.user.pseudonymisedAt == null);
        if (members.some((m) => m.role === 'OWNER' && usable(m.user))) continue;
        const owed = ctx.mfaPendingTenantIds?.includes(farm.tenantId) === true;
        out.push({
            tenantSlug: farm.tenant.slug,
            farmName: farm.tenant.name,
            otherActiveMembers: members.length,
            excludedMechanisators: members.filter((m) => m.role === 'MECHANISATOR').length,
            needsSecondFactor: owed,
            candidates: owed
                ? []
                : members
                      // A member the farm's Entra group gate refused is not
                      // offered: making them owner would lift that lock
                      // without anybody deciding to.
                      .filter((m) => m.role !== 'MECHANISATOR' && !held.has(`${m.tenantId}:${m.userId}`) && usable(m.user))
                      .slice(0, MAX_CANDIDATES)
                      .map((m) => ({
                          userId: m.userId,
                          name: m.user.name?.trim() || null,
                          email: m.user.email,
                          role: m.role,
                      })),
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
export async function handOverFarm(ctx: HandoverCtx, input: HandOverFarmInput): Promise<HandOverFarmResult> {
    if (input.newOwnerUserId === ctx.userId) candidateIneligible();

    const done = await prisma.$transaction(async (tx) => {
        // Find the two rows WITHOUT the conditions, lock them, then check:
        // under READ COMMITTED each statement sees the latest commit, so the
        // re-read after the lock sees a handover that committed while we
        // waited for it.
        const mineRow = await tx.tenantMembership.findFirst({
            where: { userId: ctx.userId, tenant: { slug: input.tenantSlug, deletedAt: null } },
            select: { id: true, tenantId: true },
        });
        if (!mineRow) farmNotOwned();
        const tenantId = mineRow!.tenantId;

        const theirRow = await tx.tenantMembership.findFirst({
            where: { tenantId, userId: input.newOwnerUserId },
            select: { id: true },
        });

        const ids = [mineRow!.id, ...(theirRow ? [theirRow.id] : [])].sort();
        // `User` rows first, then memberships — see the module docblock.
        const people = await shareLockUserRows(tx, [ctx.userId, ...(theirRow ? [input.newOwnerUserId] : [])]);
        // A sole owner's row stays ACTIVE through the erasure, so the ownership
        // check below would pass, and leave the erased account an ACTIVE ADMIN.
        refuseErasedAccount(people, ctx.userId);
        await tx.$queryRaw`SELECT 1 FROM "TenantMembership" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR UPDATE`;

        // The caller's ownership, read under the lock.
        const mine = await tx.tenantMembership.findFirst({
            where: { id: mineRow!.id, userId: ctx.userId, role: 'OWNER', status: 'ACTIVE' },
            select: { id: true, tenant: { select: { name: true } } },
        });
        if (!mine) farmNotOwned();
        const owner = mine!;

        // After ownership, so an unowned slug still answers FARM_NOT_OWNED
        // rather than revealing that the farm wants a code.
        if (ctx.mfaPendingTenantIds?.includes(tenantId) === true) {
            throw codedForbidden('MFA_REQUIRED', 'MFA verification required.');
        }

        // The candidate, under the same locks.
        const theirs = theirRow
            ? await tx.tenantMembership.findFirst({
                  where: {
                      id: theirRow.id,
                      status: 'ACTIVE',
                      role: { not: 'MECHANISATOR' },
                      user: { suspendedAt: null, deletionRequestedAt: null, pseudonymisedAt: null },
                  },
                  select: {
                      id: true,
                      role: true,
                      entraGateDeniedAt: true,
                      customRoleId: true,
                      user: { select: { email: true, uiLanguage: true } },
                  },
              })
            : null;
        if (!theirs) candidateIneligible();
        const candidate = theirs!;
        // Held out by the farm's Entra gate, read on this transaction: the
        // stamp counts only while the gate is still on.
        if (
            candidate.entraGateDeniedAt &&
            (await farmsHeldByEntraGate([{ tenantId, role: candidate.role, entraGateDeniedAt: candidate.entraGateDeniedAt }], tx)).has(tenantId)
        ) {
            candidateIneligible();
        }

        // Promote first, then demote: the last-OWNER trigger holds throughout.
        // `customRoleId: null` — an OWNER with a custom role has none of an
        // owner's rights (see the module docblock).
        await tx.tenantMembership.update({
            where: { id: candidate.id },
            data: { role: 'OWNER', customRoleId: null },
        });
        await tx.tenantMembership.update({ where: { id: owner.id }, data: { role: 'ADMIN' } });

        await appendAuditEntry(
            {
                tenantId,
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
                    newOwnerClearedCustomRoleId: candidate.customRoleId,
                    previousOwnerMembershipId: owner.id,
                    previousOwnerNewRole: 'ADMIN',
                    reason: 'account-deletion-handover',
                },
            },
            tx as never,
            { onCallerTransaction: true },
        );

        return { tenantId, farmName: owner.tenant.name, candidate };
    });

    logger.info('sole-owner-handover.transferred', {
        component: 'sole-owner-handover',
        tenantId: done.tenantId,
        fromUserId: ctx.userId,
        toUserId: input.newOwnerUserId,
    });

    await withinMailWait(
        tellNewOwner(ctx.userId, done.farmName, done.candidate.user.email, done.candidate.user.uiLanguage),
    );

    return {
        tenantSlug: input.tenantSlug,
        newOwnerUserId: input.newOwnerUserId,
        previousOwnerRole: 'ADMIN',
    };
}

/** How long a handover's answer waits for the new owner's email. */
export const NEW_OWNER_MAIL_WAIT_MS = 3_000;

/**
 * Bounded: the handover has committed, and the person waiting for this answer
 * must not wait on a slow mailer. Past the bound the mail goes on in the
 * background and its failure is still logged.
 */
export async function withinMailWait(mail: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
        mail,
        new Promise<void>((resolve) => {
            timer = setTimeout(resolve, NEW_OWNER_MAIL_WAIT_MS);
        }),
    ]).finally(() => clearTimeout(timer));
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
