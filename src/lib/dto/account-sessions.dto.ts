/**
 * «Моите устройства» — `GET`/`DELETE /api/account/sessions` (#3271).
 *
 * The self-service half of session management. Three routes already revoke
 * sessions and all three work by incrementing `User.sessionVersion`, a single
 * counter per person — so the smallest thing any of them can revoke is "all of
 * this person's sessions, in every farm", and `revoke-current` does exactly
 * that despite its name. The remedy for a lost phone also signed the person
 * out of the phone in their hand.
 *
 * ## Person-scoped, deliberately — every farm, not the current one
 *
 * Owner ruling 2026-12-07. `UserSession` carries a `tenantId` and its admin
 * sibling (`/api/t/{slug}/admin/sessions`, gated on `admin.members`) filters
 * by it, which is right for an admin looking at colleagues IN a farm. It is
 * wrong here: a lost phone is a lost phone whichever farm it signed into, and
 * hiding a session because it was minted under another membership would leave
 * the one device somebody needs to kill invisible to them.
 *
 * So this lives under `/api/account/**` — the family that already holds
 * `profile`, `language`, `avatar`, `export` and `deletion`, authenticates with
 * `getUserCtx` rather than a tenant context, and which the phone reads over a
 * bearer.
 */
import { z } from '@/lib/openapi/zod';

export const AccountSessionSchema = z
    .object({
        sessionId: z.string().openapi({
            description:
                'Opaque id of this session — what `DELETE` takes to sign out this one device. Not a ' +
                'credential: possessing it authorises nothing, and the route only ever accepts one ' +
                'belonging to the caller.',
            example: 'ckv8q2x1z0000qzrmn831i7rn',
        }),
        current: z.boolean().openapi({
            description:
                'True for the session making THIS request. Exactly one row is true in the normal ' +
                'case; NO row is true when the session predates per-session tracking (Epic C.3) or ' +
                'arrived on the legacy cookie — marking none is deliberate, because marking the ' +
                'wrong device on a security screen is worse than marking none. Revoking the current ' +
                'session is allowed and signs the caller out here.',
        }),
        tenantId: z.string().nullable().openapi({
            description:
                'The farm this session was minted under, or null for the brief window before one is ' +
                'bound. Shown so a person in several farms can tell two sessions on one device apart.',
        }),
        ipAddress: z.string().nullable().openapi({
            description:
                'The address the session was last seen from, when it was recorded. The caller’s own ' +
                'data — it is what makes a device recognisable — and null when it was never captured.',
            example: '81.161.0.0',
        }),
        userAgent: z.string().nullable().openapi({
            description:
                'The client string the session was recorded with, verbatim and untrimmed. Render it ' +
                'as a hint, not a device name: it is self-reported by whatever signed in.',
            example: 'Agrent/1.4 (iPhone; iOS 18.2)',
        }),
        createdAt: z.string().datetime().openapi({ description: 'When the session was minted (ISO 8601).' }),
        lastActiveAt: z.string().datetime().openapi({
            description:
                'When a request last carried it (ISO 8601). `verifyAndTouchSession` moves this on ' +
                'every authenticated request, so it is the field that says which device is in use.',
        }),
        expiresAt: z.string().datetime().openapi({
            description: 'When it stops being accepted even if nobody revokes it (ISO 8601).',
        }),
    })
    .openapi('AccountSession', {
        description:
            'One live session of the caller’s own — a device they are signed in on. Revoked and ' +
            'expired sessions are never listed.',
    });

export const AccountSessionsResponseSchema = z
    .object({
        sessions: z.array(AccountSessionSchema).openapi({
            description: 'Live sessions, most recently active first. Never empty in practice — the ' +
                'request itself is made on one of them.',
        }),
    })
    .openapi('AccountSessions', {
        description:
            'The caller’s own live sessions across every farm they belong to. This is the list a ' +
            '«sign out this device» picker is populated from.',
    });

export const RevokeOwnSessionResponseSchema = z
    .object({
        revoked: z.boolean().openapi({
            description:
                'True when this call is what revoked it. **False is not an error, and does not mean ' +
                'the session is still live** — it is also the answer for a session that was already ' +
                'revoked (so a retry is safe) and for one that is not the caller’s or does not ' +
                'exist. Those last two are deliberately indistinguishable: `sessionId` is an id the ' +
                'caller did not choose, so telling «exists but not yours» from «no such session» ' +
                'would be an enumeration oracle over every session on the deployment.',
        }),
        sessionId: z.string().nullable().openapi({
            description:
                'Echoed when the session is the caller’s own — whether or not this call revoked it. ' +
                'Null when it is not theirs or does not exist, which is the same answer for both.',
        }),
    })
    .openapi('RevokeOwnSession', {
        description:
            'Result of signing out one device. Stamps `revokedAt` on that row alone and does NOT ' +
            'touch `sessionVersion`, which is what makes it «this device» rather than «everywhere».',
    });

export type AccountSession = z.infer<typeof AccountSessionSchema>;
export type AccountSessionsResponse = z.infer<typeof AccountSessionsResponseSchema>;
export type RevokeOwnSessionResponse = z.infer<typeof RevokeOwnSessionResponseSchema>;
