import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { revokeUserSessions } from '@/app-layer/usecases/session-security';
import { withApiErrorHandling } from '@/lib/errors/api';
import { RevokeSessionsInput } from '@/app-layer/schemas/mfa.schemas';
import { badRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

/**
 * POST /api/t/[tenantSlug]/security/sessions/revoke-user
 *
 * End one member's sessions in this farm (the caller's own id ends all of
 * theirs, everywhere). Gated by
 * `admin.members` (Epic D.3) — managing colleagues' active sessions
 * is a member-management action.
 * Audit logging is handled by the session-security usecase.
 * Body: { targetUserId: "..." } — REQUIRED since #3419; the schema is
 * `.strict()`, so a mistyped key is a 400 rather than a stripped one.
 *
 * Body parsing is inline rather than via `withValidatedBody` because
 * `requirePermission` already resolves the ctx and threads it as the
 * third argument; the two wrappers would otherwise have to share a
 * 4-tuple signature. The inline parse keeps the contract narrow.
 */
export const POST = withApiErrorHandling(
    requirePermission('admin.members', async (req: NextRequest, _routeArgs, ctx) => {
        const raw = await req.json().catch(() => ({}));
        const parsed = RevokeSessionsInput.safeParse(raw);
        if (!parsed.success) {
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid body');
        }
        // No hand-written presence check: the SCHEMA requires the field
        // (#3419), so an absent, empty or mistyped one never reaches here.
        // The old `if (!body.targetUserId) throw` was the only thing standing
        // between an absent field and `revokeUserSessions(ctx, undefined)`,
        // and nothing executed it — while the schema's own comment and the
        // published spec both claimed the fallback it prevented was real.
        const result = await revokeUserSessions(ctx, parsed.data.targetUserId);

        return jsonResponse({
            success: true,
            message: 'User sessions revoked.',
            userId: result.userId,
            newSessionVersion: result.newSessionVersion,
            sessionsRevoked: result.sessionsRevoked,
        });
    }),
);
