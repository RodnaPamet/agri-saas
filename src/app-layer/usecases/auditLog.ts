import { RequestContext } from '../types';
import { AuditLogRepository } from '../repositories/AuditLogRepository';
import { assertCanAudit } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';

/**
 * What the audit screen shows for an account erased at its owner's request.
 * The entry still says what happened; it no longer says to whom.
 */
export const ERASED_ACCOUNT_LABEL = '(erased account)';

/** `user <id>`, as the member events write it (`tenant-admin`, `custom-roles`). */
const USER_REF = /\buser ([A-Za-z0-9_-]{8,})\b/g;

interface ResolvableRow {
    entity: string;
    details: string | null;
}

/**
 * Put the member's address back into member entries, when the log is READ.
 *
 * Audit rows are hash-chained and cannot be rewritten, so the member events
 * write `user <id>` rather than an address that would outlive an erasure. This
 * turns that id back into what the screen showed before, the member's address,
 * from a row that can change, or `ERASED_ACCOUNT_LABEL` once the account is
 * erased.
 *
 * Only `TenantMembership` entries are read, and only against THIS farm's
 * memberships, so the screen never names somebody who was not a member here.
 * One read for the whole page. An id nothing resolves is left as it is.
 */
export async function resolveAuditSubjects<T extends ResolvableRow>(
    db: PrismaTx,
    tenantId: string,
    rows: T[],
): Promise<T[]> {
    const ids = new Set<string>();
    for (const r of rows) {
        if (r.entity !== 'TenantMembership' || !r.details) continue;
        for (const m of r.details.matchAll(USER_REF)) ids.add(m[1]);
    }
    if (ids.size === 0) return rows;

    const members = await db.tenantMembership.findMany({
        where: { tenantId, userId: { in: [...ids] } },
        select: { userId: true, user: { select: { email: true, pseudonymisedAt: true } } },
        take: ids.size,
    });
    const label = new Map(
        members.map((m) => [m.userId, m.user.pseudonymisedAt ? ERASED_ACCOUNT_LABEL : m.user.email] as const),
    );

    return rows.map((r) => {
        if (r.entity !== 'TenantMembership' || !r.details) return r;
        const details = r.details.replace(USER_REF, (whole, id: string) => label.get(id) ?? whole);
        return details === r.details ? r : { ...r, details };
    });
}

export async function listAuditLogs(ctx: RequestContext) {
    assertCanAudit(ctx); // AUDITOR or ADMIN
    return runInTenantContext(ctx, async (db) =>
        resolveAuditSubjects(db, ctx.tenantId, await AuditLogRepository.list(db, ctx)),
    );
}
