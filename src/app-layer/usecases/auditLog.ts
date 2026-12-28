import { RequestContext } from '../types';
import { AuditLogRepository } from '../repositories/AuditLogRepository';
import { assertCanAudit } from '../policies/common';
import { nameSubjects, subjectsIn, type AuditSubject } from '@/lib/audit/subject-refs';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { withDeleted } from '@/lib/soft-delete';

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
 * Put the names back into entries that refer to a record by id, when the log
 * is READ.
 *
 * Audit rows are hash-chained and cannot be rewritten, so a writer does not
 * store a name that would outlive an erasure. It stores an id, and this turns
 * the id back into what the screen shows, from a row that can change:
 *
 * - `user <id>` on a `TenantMembership` entry: the member's address, or
 *   `ERASED_ACCOUNT_LABEL` once the account is erased;
 * - `contract <id>`, `file <id>`, `evidence <id>` on any entry (#3812): the
 *   counterparty, the file's name, the evidence's title. A deleted record is
 *   still named until it is purged.
 *
 * Only THIS farm's rows are read, so the screen never names anybody from
 * another one. At most one read per kind for the whole page. An id nothing
 * resolves is left as it is, and so is the text of an older entry, which holds
 * the name itself.
 */
export async function resolveAuditSubjects<T extends ResolvableRow>(
    db: PrismaTx,
    tenantId: string,
    rows: T[],
): Promise<T[]> {
    return resolveRecords(db, tenantId, await resolveMembers(db, tenantId, rows));
}

async function resolveMembers<T extends ResolvableRow>(db: PrismaTx, tenantId: string, rows: T[]): Promise<T[]> {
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

async function resolveRecords<T extends ResolvableRow>(db: PrismaTx, tenantId: string, rows: T[]): Promise<T[]> {
    const ids: Record<AuditSubject, Set<string>> = { contract: new Set(), file: new Set(), evidence: new Set() };
    for (const r of rows) {
        for (const s of subjectsIn(r.details ?? '')) ids[s.subject].add(s.id);
    }

    const names = new Map<string, string>();
    const learn = (subject: AuditSubject, found: Array<{ id: string; name: string }>) => {
        for (const f of found) names.set(`${subject} ${f.id}`, f.name);
    };
    const wanted = (subject: AuditSubject) => ({
        where: { tenantId, id: { in: [...ids[subject]] } },
        take: ids[subject].size,
    });
    if (ids.contract.size > 0) {
        const found = await db.contract.findMany(
            withDeleted({ ...wanted('contract'), select: { id: true, counterparty: true } }),
        );
        learn('contract', found.map((c) => ({ id: c.id, name: c.counterparty })));
    }
    if (ids.file.size > 0) {
        const found = await db.fileRecord.findMany(
            withDeleted({ ...wanted('file'), select: { id: true, originalName: true } }),
        );
        learn('file', found.map((f) => ({ id: f.id, name: f.originalName })));
    }
    if (ids.evidence.size > 0) {
        const found = await db.evidence.findMany(
            withDeleted({ ...wanted('evidence'), select: { id: true, title: true } }),
        );
        learn('evidence', found.map((e) => ({ id: e.id, name: e.title })));
    }
    if (names.size === 0) return rows;

    return rows.map((r) => {
        if (!r.details) return r;
        const details = nameSubjects(r.details, (subject, id) => names.get(`${subject} ${id}`));
        return details === r.details ? r : { ...r, details };
    });
}

export async function listAuditLogs(ctx: RequestContext) {
    assertCanAudit(ctx); // AUDITOR or ADMIN
    return runInTenantContext(ctx, async (db) =>
        resolveAuditSubjects(db, ctx.tenantId, await AuditLogRepository.list(db, ctx)),
    );
}
