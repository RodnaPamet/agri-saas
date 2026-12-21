/**
 * Session Security Usecases
 *
 * - revokeUserSessions: every session of a target user (ADMIN or self)
 * - revokeCurrentSession: every session of the caller
 * - revokeAllTenantSessions: every session of every tenant member (ADMIN-only)
 * - getUserSessionVersion: read current sessionVersion (for JWT callback)
 *
 * DESIGN: a revocation writes BOTH halves, in one transaction.
 *   - `UserSession.revokedAt` on every live row is the one that reaches a
 *     phone: a bearer request and a token refresh check the row and nothing
 *     else, so a bumped counter alone left the app signed in for as long as it
 *     kept refreshing. It is also immediate on the web.
 *   - `User.sessionVersion` is the web backstop, compared by the `jwt`
 *     callback every five minutes, for a cookie whose row was never recorded.
 * Password change and reset write the same pair.
 */
import { prisma } from '@/lib/prisma';
import type { RequestContext } from '../types';
import { codedNotFound, forbidden } from '@/lib/errors/types';
import { logEvent } from '../events/audit';

// ─── Types ──────────────────────────────────────────────────────────

export interface SessionRevocationResult {
    userId: string;
    newSessionVersion: number;
}

export interface BulkRevocationResult {
    usersAffected: number;
}

// ─── Revoke User Sessions ───────────────────────────────────────────

/**
 * Revokes all sessions for a target user by incrementing their sessionVersion.
 * - Self: always allowed
 * - Other user: ADMIN-only, and target must be in the same tenant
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

        // ACTIVE only (#3214). `sessionVersion` is platform-wide, so this signs
        // the person out of EVERY farm they belong to. A REMOVED or deactivated
        // row is somebody this farm let go, and repeating the revoke against
        // them signed an ex-member out of their own farms over and over.
        if (!membership || membership.status !== 'ACTIVE') {
            throw codedNotFound('TARGET_USER_NOT_IN_TENANT', 'That person is not a member of this farm.');
        }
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
                revokedReason: effectiveUserId === ctx.userId ? 'user:self' : `admin:${ctx.userId}`,
            },
        }),
    ]);

    // Audit
    const action = effectiveUserId === ctx.userId ? 'CURRENT_SESSION_REVOKED' : 'SESSIONS_REVOKED_FOR_USER';
    try {
        await logEvent(prisma, ctx, {
            action,
            entityType: 'User',
            entityId: effectiveUserId,
            details: `Sessions revoked. New sessionVersion: ${updated.sessionVersion}`,
            detailsJson: { category: 'custom', event: 'unknown' },
        });
    } catch { /* audit is best-effort */ }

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
    // ACTIVE members only (#3214): the version bump is platform-wide, so a
    // former member's other farms must not be signed out by this one.
    const memberships = await prisma.tenantMembership.findMany({
        where: { tenantId: ctx.tenantId, status: 'ACTIVE' },
        select: { userId: true },
    });

    const userIds = memberships.map((m) => m.userId);

    if (userIds.length === 0) {
        return { usersAffected: 0 };
    }

    // Both halves for every member — see the file docblock
    const [result] = await prisma.$transaction([
        prisma.user.updateMany({
            where: { id: { in: userIds } },
            data: { sessionVersion: { increment: 1 } },
        }),
        prisma.userSession.updateMany({
            where: { userId: { in: userIds }, revokedAt: null },
            data: { revokedAt: new Date(), revokedReason: `admin:${ctx.userId}` },
        }),
    ]);

    // Audit
    try {
        await logEvent(prisma, ctx, {
            action: 'ALL_TENANT_SESSIONS_REVOKED',
            entityType: 'Tenant',
            entityId: ctx.tenantId,
            details: `Revoked sessions for ${result.count} users.`,
            detailsJson: { category: 'access', operation: 'all_tenant_sessions_revoked', detail: 'ALL_TENANT_SESSIONS_REVOKED' },
        });
    } catch { /* audit is best-effort */ }

    return { usersAffected: result.count };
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
