/**
 * Session Security Usecases
 *
 * - revokeUserSessions: self → every session, everywhere;
 *   somebody else (ADMIN) → their `UserSession` rows in THIS farm
 * - revokeCurrentSession: the self case
 * - revokeAllTenantSessions: every member's rows in this farm (ADMIN-only)
 * - getUserSessionVersion: read current sessionVersion (for JWT callback)
 *
 * DESIGN: `UserSession.revokedAt` is what reaches a phone: a bearer request and
 * a token refresh check the row and nothing else. It is also immediate on the
 * web. `User.sessionVersion` is the web backstop, compared by the `jwt`
 * callback, for a cookie whose row was never recorded. Signing yourself out
 * everywhere writes both, in one transaction, as password change does.
 *
 * That counter is PLATFORM-WIDE, so only the person themselves may move it from
 * here. A farm acts on the sessions that are its own to end — see
 * `revokeSessionsOfThisFarm`.
 */
import { prisma } from '@/lib/prisma';
import type { RequestContext } from '../types';
import { codedNotFound, forbidden } from '@/lib/errors/types';
import { logEventStandalone } from '../events/audit';

// ─── Types ──────────────────────────────────────────────────────────

export interface SessionRevocationResult {
    userId: string;
    /** Set when the person revoked their own; a farm does not move the counter. */
    newSessionVersion?: number;
    /** Set when a farm revoked a member's: how many live sessions it ended. */
    sessionsRevoked?: number;
}

export interface BulkRevocationResult {
    usersAffected: number;
    sessionsRevoked: number;
}

/**
 * End these members' sessions as far as THIS farm may.
 *
 * A session row carries the farm it was signed in against. Rows of this farm
 * are ended; so is every row of a person who belongs to no other live farm,
 * since there is nobody else's access to protect (and theirs may carry no farm
 * at all, having been minted before they joined one). Somebody who is also in
 * another farm keeps the sessions they started there: anyone can create a farm
 * and invite a person into it, so a farm that could end them would decide who
 * stays signed in to a farm it has nothing to do with.
 *
 * The row is what both clients are checked against — the web on every JWT pass,
 * the native bearer on every request and at refresh — so nothing else is needed.
 */
async function revokeSessionsOfThisFarm(ctx: RequestContext, userIds: string[]): Promise<number> {
    const elsewhere = await prisma.tenantMembership.findMany({
        where: {
            userId: { in: userIds },
            tenantId: { not: ctx.tenantId },
            status: 'ACTIVE',
            tenant: { deletedAt: null },
        },
        select: { userId: true },
        distinct: ['userId'],
    });
    const alsoElsewhere = new Set(elsewhere.map((m) => m.userId));

    const { count } = await prisma.userSession.updateMany({
        where: {
            revokedAt: null,
            OR: [
                { tenantId: ctx.tenantId, userId: { in: userIds } },
                { userId: { in: userIds.filter((id) => !alsoElsewhere.has(id)) } },
            ],
        },
        data: { revokedAt: new Date(), revokedReason: `admin:${ctx.userId}` },
    });
    return count;
}

// ─── Revoke User Sessions ───────────────────────────────────────────

/**
 * Revokes a person's sessions.
 * - Self: always allowed, and ends every session in every farm
 * - Other user: ADMIN-only, target must be an ACTIVE member of this farm, and
 *   only this farm's sessions end
 */
export async function revokeUserSessions(
    ctx: RequestContext,
    targetUserId?: string,
): Promise<SessionRevocationResult> {
    const effectiveUserId = targetUserId || ctx.userId;

    // Non-admins can only revoke their own sessions
    if (effectiveUserId !== ctx.userId) {
        if (!ctx.permissions.canAdmin) {
            throw forbidden('Only admins can revoke other users\' sessions');
        }

        // Verify target user is in the same tenant
        const membership = await prisma.tenantMembership.findUnique({
            where: {
                tenantId_userId: {
                    tenantId: ctx.tenantId,
                    userId: effectiveUserId,
                },
            },
        });

        // ACTIVE only (#3214): a REMOVED or deactivated row is somebody this
        // farm let go, and their sessions are no longer its to end.
        if (!membership || membership.status !== 'ACTIVE') {
            throw codedNotFound('TARGET_USER_NOT_IN_TENANT', 'That person is not a member of this farm.');
        }

        const sessionsRevoked = await revokeSessionsOfThisFarm(ctx, [effectiveUserId]);
        try {
            await logEventStandalone(ctx, {
                action: 'SESSIONS_REVOKED_FOR_USER',
                entityType: 'User',
                entityId: effectiveUserId,
                details: `Revoked ${sessionsRevoked} session(s) in this farm.`,
                detailsJson: { category: 'access', operation: 'sessions_revoked_for_user', detail: 'SESSIONS_REVOKED_FOR_USER' },
            });
        } catch { /* reported by logEventStandalone; the act itself stands */ }
        return { userId: effectiveUserId, sessionsRevoked };
    }

    const [updated] = await prisma.$transaction([
        prisma.user.update({
            where: { id: effectiveUserId },
            data: { sessionVersion: { increment: 1 } },
            select: { id: true, sessionVersion: true },
        }),
        prisma.userSession.updateMany({
            where: { userId: effectiveUserId, revokedAt: null },
            data: {
                revokedAt: new Date(),
                revokedReason: 'user:self',
            },
        }),
    ]);

    // Audit
    try {
        await logEventStandalone(ctx, {
            action: 'CURRENT_SESSION_REVOKED',
            entityType: 'User',
            entityId: effectiveUserId,
            details: `Sessions revoked. New sessionVersion: ${updated.sessionVersion}`,
            detailsJson: { category: 'custom', event: 'unknown' },
        });
    } catch { /* reported by logEventStandalone; the act itself stands */ }

    return {
        userId: updated.id,
        newSessionVersion: updated.sessionVersion,
    };
}

// ─── Revoke Current Session ─────────────────────────────────────────

/**
 * Convenience: revokes the current user's own sessions.
 */
export async function revokeCurrentSession(
    ctx: RequestContext,
): Promise<SessionRevocationResult> {
    return revokeUserSessions(ctx, ctx.userId);
}

// ─── Revoke All Tenant Sessions ─────────────────────────────────────

/**
 * Revokes sessions for ALL members of the current tenant.
 * ADMIN-only. Useful after a security incident.
 */
export async function revokeAllTenantSessions(
    ctx: RequestContext,
): Promise<BulkRevocationResult> {
    if (!ctx.permissions.canAdmin) {
        throw forbidden('Only admins can revoke all tenant sessions');
    }

    // Get all user IDs in this tenant
    // ACTIVE members only (#3214): a former member is no longer this farm's.
    const memberships = await prisma.tenantMembership.findMany({
        where: { tenantId: ctx.tenantId, status: 'ACTIVE' },
        select: { userId: true },
    });

    const userIds = memberships.map((m) => m.userId);

    if (userIds.length === 0) {
        return { usersAffected: 0, sessionsRevoked: 0 };
    }

    const sessionsRevoked = await revokeSessionsOfThisFarm(ctx, userIds);

    // Audit
    try {
        await logEventStandalone(ctx, {
            action: 'ALL_TENANT_SESSIONS_REVOKED',
            entityType: 'Tenant',
            entityId: ctx.tenantId,
            details: `Revoked ${sessionsRevoked} session(s) of ${userIds.length} member(s) in this farm.`,
            detailsJson: { category: 'access', operation: 'all_tenant_sessions_revoked', detail: 'ALL_TENANT_SESSIONS_REVOKED' },
        });
    } catch { /* reported by logEventStandalone; the act itself stands */ }

    return { usersAffected: userIds.length, sessionsRevoked };
}

// ─── Get Session Version ────────────────────────────────────────────

/**
 * Returns the current sessionVersion for a user.
 * Used by the auth.ts JWT callback to check for forced reauth.
 */
export async function getUserSessionVersion(
    userId: string,
): Promise<number> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { sessionVersion: true },
    });

    return user?.sessionVersion ?? 0;
}
