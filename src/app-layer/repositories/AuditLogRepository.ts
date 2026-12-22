import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';

export class AuditLogRepository {
    /**
     * The newest entries for the audit screen — what it shows and nothing else.
     *
     * An explicit list, because the JSON columns are the part nobody rendered
     * and everybody received: rows written before 2026-12-22 can hold the value
     * of an encrypted column in `diffJson` / `detailsJson`, the chain does not
     * allow correcting them, and a read-only AUDITOR reads this endpoint.
     */
    static async list(db: PrismaTx, ctx: RequestContext) {
        return db.auditLog.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: {
                id: true,
                createdAt: true,
                userId: true,
                actorType: true,
                entity: true,
                entityId: true,
                action: true,
                details: true,
                requestId: true,
                user: { select: { name: true, email: true } },
            },
        });
    }

    /**
     * Audit rows for a single action, newest first. Backed by the
     * `[tenantId, action]` index. Bounded by `take`. Selects only the
     * fields a feature timeline needs (structured `detailsJson` + actor)
     * rather than the full row.
     */
    static async listByAction(db: PrismaTx, ctx: RequestContext, action: string, limit = 50) {
        return db.auditLog.findMany({
            where: { tenantId: ctx.tenantId, action },
            orderBy: { createdAt: 'desc' },
            take: limit,
            select: {
                id: true,
                createdAt: true,
                detailsJson: true,
                user: { select: { name: true, email: true } },
            },
        });
    }
}
