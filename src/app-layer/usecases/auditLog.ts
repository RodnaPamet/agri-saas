import { RequestContext } from '../types';
import { AuditLogRepository } from '../repositories/AuditLogRepository';
import { assertCanAudit } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';

/**
 * What the audit screen shows for an account erased at its owner's request.
 * The row still says what happened; it no longer says to whom.
 */
export const ERASED_ACCOUNT_LABEL = '(erased account)';

interface ResolvableRow {
    entity: string;
    entityId: string;
    details: string | null;
}

/**
 * Name the people and invitations in a page of audit rows, at READ time
 * (2026-12-22).
 *
 * Audit rows are hash-chained and cannot be rewritten, so an address written
 * into one would outlive its owner's erasure for ever. The writers therefore
 * name a member by their user id and an invitation by its id, and this puts a
 * name back for the reader, from rows that can change:
 *
 *   - `TenantMembership` rows: the member's name and address, or
 *     `ERASED_ACCOUNT_LABEL` once the account is erased. The writers put the
 *     USER id in the text; SCIM rows carry it as `entityId` too.
 *   - `TenantInvite` rows: the invited address while the invitation exists
 *     (erasure deletes it).
 *
 * Two reads for the whole page, never one per row. An id nothing resolves is
 * left as it is: an honest id beats a guessed name.
 */
export async function resolveAuditSubjects<T extends ResolvableRow>(
    db: PrismaTx,
    tenantId: string,
    rows: T[],
): Promise<T[]> {
    const memberIds = [...new Set(rows.filter((r) => r.entity === 'TenantMembership').map((r) => r.entityId))];
    const inviteIds = [...new Set(rows.filter((r) => r.entity === 'TenantInvite').map((r) => r.entityId))];
    if (memberIds.length === 0 && inviteIds.length === 0) return rows;

    const [members, invites] = await Promise.all([
        memberIds.length
            ? db.tenantMembership.findMany({
                  where: { tenantId, OR: [{ id: { in: memberIds } }, { userId: { in: memberIds } }] },
                  select: {
                      id: true,
                      userId: true,
                      user: { select: { name: true, email: true, pseudonymisedAt: true } },
                  },
                  take: memberIds.length * 2,
              })
            : [],
        inviteIds.length
            ? db.tenantInvite.findMany({
                  where: { tenantId, id: { in: inviteIds } },
                  select: { id: true, email: true },
                  take: inviteIds.length,
              })
            : [],
    ]);

    const label = (u: { name: string | null; email: string; pseudonymisedAt: Date | null }) =>
        u.pseudonymisedAt ? ERASED_ACCOUNT_LABEL : u.name ? `${u.name} (${u.email})` : u.email;
    // entityId (a membership id, or a user id for SCIM) → [user id, label].
    const memberBy = new Map<string, [string, string]>();
    for (const m of members) {
        const entry: [string, string] = [m.userId, label(m.user)];
        memberBy.set(m.id, entry);
        memberBy.set(m.userId, entry);
    }
    const inviteBy = new Map(invites.map((i) => [i.id, i.email] as const));

    return rows.map((r) => {
        if (!r.details) return r;
        let swap: [string, string] | undefined;
        if (r.entity === 'TenantMembership') swap = memberBy.get(r.entityId);
        else if (r.entity === 'TenantInvite') {
            const email = inviteBy.get(r.entityId);
            if (email) swap = [r.entityId, email];
        }
        if (!swap || !r.details.includes(swap[0])) return r;
        return { ...r, details: r.details.split(swap[0]).join(swap[1]) };
    });
}

export async function listAuditLogs(ctx: RequestContext) {
    assertCanAudit(ctx); // AUDITOR or ADMIN
    return runInTenantContext(ctx, async (db) =>
        resolveAuditSubjects(db, ctx.tenantId, await AuditLogRepository.list(db, ctx)),
    );
}
