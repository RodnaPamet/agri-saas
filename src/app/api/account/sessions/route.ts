/**
 * GET    /api/account/sessions   — the caller's own live sessions («моите устройства»)
 * DELETE /api/account/sessions   — sign out ONE of them, by id
 *
 * The self-service half of session management (#3271). Three revocation routes
 * already existed and all three work by incrementing `User.sessionVersion`, a
 * single counter per person — so the smallest thing any of them could revoke
 * was "all of this person's sessions, in every farm". `revoke-current` is the
 * route a client developer would reach for to build "sign out this device",
 * and it is the broadest available for one person: the remedy for a lost phone
 * also signed somebody out of the phone in their hand.
 *
 * This pair is row-level: `revokeOwnSession` stamps `revokedAt` and does NOT
 * touch `sessionVersion`. Nothing new enforces it — `verifyAndTouchSession`
 * runs on every JWT pass and already refuses a revoked row — so what landed
 * here is the ability to ASK.
 *
 * ## Person-scoped, across every farm
 *
 * Owner ruling 2026-12-07. The admin sibling
 * (`/api/t/{slug}/admin/sessions`, gated on `admin.members`) filters by
 * `tenantId`, which is right for an admin looking at colleagues in one farm
 * and wrong here: a lost phone is a lost phone whichever farm it signed into.
 * Hence `/api/account/**` and `getUserCtx`, not a tenant context — the family
 * that already holds `profile`, `language`, `avatar`, `export` and `deletion`.
 *
 * ## Bounds
 *
 *   · `getUserCtx` first — it refuses an `iflk_` API key presented as a person
 *     credential, an MFA-pending session, and (through `getSessionOrThrow`) a
 *     suspended account. A MECHANISATOR is correctly NOT refused: signing a
 *     device out is account hygiene, not a farm surface.
 *   · The list is the caller's own rows ONLY, by `userId`, never a parameter.
 *     There is no way to ask about anybody else: the admin route is where a
 *     colleague's sessions live, behind a permission.
 *   · DELETE takes a BODY rather than a path or query parameter — the P5.2b
 *     precedent, because iOS logs the full URL unsuppressably and a session id
 *     in a device log is the one identifier this route exists to retire.
 *   · A session that is not the caller's answers exactly as one that does not
 *     exist. `sessionId` is an id they did not choose, so separating the two
 *     would be an enumeration oracle over every session on the deployment.
 *   · No rate-limit override: `withApiErrorHandling` already applies
 *     `API_MUTATION_LIMIT` to the DELETE, keyed on (IP, userId). The GET is a
 *     person-scoped read outside the Edge read tier (which covers
 *     `/api/t/**`), and it reads one indexed set of the caller's own rows.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { listActiveSessionsForUser, revokeOwnSession } from '@/lib/security/session-tracker';
// Declared ONCE in `@/lib/schemas` so this parse and the OpenAPI entry cannot
// drift — `request-body-declared-once` (#1555), cap zero.
import { RevokeOwnSessionSchema } from '@/lib/schemas';
import type { AccountSessionsResponse, RevokeOwnSessionResponse } from '@/lib/dto/account-sessions.dto';

/** Why the row says it was revoked — read by nothing, written for an operator. */
const SELF_REVOKE_REASON = 'self-service: signed out one device';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    const rows = await listActiveSessionsForUser(ctx.userId);

    const body: AccountSessionsResponse = {
        sessions: rows.map((row) => ({
            sessionId: row.sessionId,
            // `undefined === row.sessionId` is false, so an unknown current
            // session marks NO row rather than the first one. Marking the
            // wrong device on a security screen is worse than marking none.
            current: ctx.userSessionId === row.sessionId,
            tenantId: row.tenantId,
            ipAddress: row.ipAddress,
            userAgent: row.userAgent,
            createdAt: row.createdAt,
            lastActiveAt: row.lastActiveAt,
            expiresAt: row.expiresAt,
        })),
    };
    // A device list is a security surface read fresh or not at all: a cached
    // copy would show a session the person has just signed out.
    return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
});

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);

    const parsed = RevokeOwnSessionSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        // Coded, not prose: the spec declares this operation's 400 as
        // `ErrorResponse`, and a message thrown from here reaches the client
        // verbatim — the iOS app renders the raw envelope (#1447, #1645).
        throw codedBadRequest('SESSION_ID_REQUIRED', 'Choose which device to sign out.');
    }

    const result = await revokeOwnSession({
        userId: ctx.userId,
        sessionId: parsed.data.sessionId,
        reason: SELF_REVOKE_REASON,
    });

    // 200 whatever the outcome. A 404 for "not yours" would be the oracle this
    // route is shaped to avoid, and a 404 for "already revoked" would tell a
    // retrying client it failed when the device is in the state it asked for.
    const body: RevokeOwnSessionResponse = { revoked: result.revoked, sessionId: result.sessionId };
    return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
});
