/**
 * Session revocation — #3080.
 *
 * Three routes, two reaches, and the names do not say which is which.
 *
 * **Revoking your OWN sessions is platform-wide**: it revokes all your
 * `UserSession` rows and bumps `sessionVersion` on the `User` row.
 *
 * **Revoking somebody ELSE's is farm-scoped.** It stamps the `UserSession` rows
 * signed in against this farm — and every row of a person who belongs to no
 * other live farm. A farm therefore cannot end a session a member started in a
 * farm it has nothing to do with; removing the member is what cuts their access
 * to this one.
 */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { z } from '@/lib/openapi/zod';
import { codedErrorResponses, op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

/** The shared caveat, so the descriptions cannot drift about it. */
const PLATFORM_WIDE =
    '\n\n**This is PLATFORM-WIDE.** Revocation ends every session row you have, phones '
    + 'included, and increments `User.sessionVersion`, so you are signed out of EVERY '
    + 'farm you belong to.';

const THIS_FARM_ONLY =
    '\n\n**This reaches the sessions of THIS farm.** It ends the ones signed in against '
    + 'it, on the web and on a phone, and every session of a person who belongs to no '
    + 'other farm. A session a member started in another of their farms stays: say so '
    + 'in the confirmation, and remove the member to cut their access here. '
    + '`sessionsRevoked` counts what was ended and may be 0.';

export function registerSessionRevocationPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/sessions/revoke-current',
        operationId: 'revokeCurrentUserSessions',
        summary: 'Sign yourself out of every session',
        description:
            '**The name is misleading and the behaviour is the broader one.** Despite '
            + '"current", this revokes ALL of the caller\'s sessions — the usecase is '
            + 'literally `revokeUserSessions(ctx, ctx.userId)`. The response message says so ("All your '
            + 'sessions have been revoked"); the route name does not.'
            + '\n\n**There is NO single-session revocation anywhere in this API.** If you '
            + 'are building a "sign out this device" affordance, this route is not it and '
            + 'nothing else is either — see #3080\'s notes. Label the control accordingly '
            + '("sign out everywhere") rather than implying one device.'
            + '\n\nThe only route of the three with NO permission gate — any member may end '
            + 'their own sessions, which is correct — a way out must not require a '
            + 'privilege.'
            + PLATFORM_WIDE,
        tags: ['Security'],
        params: TenantParams,
        success: {
            status: 200,
            description:
                'Revoked. `newSessionVersion` is the counter every session check now '
                + 'compares against, so any token minted before it is dead.',
            schema: z.object({
                success: z.boolean(),
                message: z.string(),
                userId: z.string(),
                newSessionVersion: z.number().int(),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/sessions/revoke-user',
        operationId: 'revokeUserSessions',
        summary: 'Sign one member out of this farm\'s sessions',
        description:
            'Requires `admin.members` — it is a member-management action, not a security '
            + 'console one.'
            + '\n\n**`targetUserId` is REQUIRED (#3419).** This description used to say '
            + 'the opposite in bold — that omitting it "revokes YOUR OWN sessions" and '
            + 'that a client failing to send it "does not get an error" — and that was '
            + 'never true: the route has always answered 400 on an absent field. The '
            + 'schema and its comment said the same false thing, so three artefacts '
            + 'described a hazard the code did not have, which is its own kind of defect: '
            + 'a client author defends against the wrong thing.'
            + '\n\nThe schema is now where the guarantee lives — required, non-empty and '
            + '`.strict()`, so an absent field, an empty string, a case typo '
            + '(`targetUserid`) and an unknown key are each a 400, and none of them can '
            + 'resolve to the CALLER.'
            + '\n\nRefuses a member who is not ACTIVE with `TARGET_USER_NOT_IN_TENANT` — '
            + 'a 404 rather than a 403, so the response does not confirm that an id names '
            + 'a real person elsewhere.'
            + '\n\nAiming it at YOURSELF is `revoke-current`: every session, everywhere, '
            + 'and the answer carries `newSessionVersion` instead of `sessionsRevoked`.'
            + THIS_FARM_ONLY,
        tags: ['Security'],
        params: TenantParams,
        body: z.object({
            targetUserId: z.string().openapi({
                description:
                    'The member to sign out. REQUIRED, non-empty, and the body is strict — '
                    + 'an absent field, an empty string or a mistyped key is a 400, never a '
                    + 'request that signs the caller out.',
                example: 'clx1234567890abcdefghijkl',
            }),
        }),
        extraResponses: codedErrorResponses({
            403: '`ADMIN_REQUIRED` — the caller lacks `admin.members`.',
            404: '`TARGET_USER_NOT_IN_TENANT` — not an ACTIVE member of this farm.',
        }),
        success: {
            status: 200,
            description: 'Revoked.',
            schema: z.object({
                success: z.boolean(),
                message: z.string(),
                sessionsRevoked: z.number().int().optional(),
            }).passthrough(),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/sessions/revoke-all',
        operationId: 'revokeAllTenantSessions',
        summary: 'Sign every member of the farm out',
        description:
            'Requires `admin.members`. The blunt instrument — for a suspected '
            + 'compromise, not for routine member management.'
            + '\n\n**`usersAffected` counts ACTIVE members, which is the population it '
            + 'acted on** (#3214). A farm with no active members returns `0` rather than '
            + 'failing, so zero means "nobody to sign out", not "nothing happened for '
            + 'some other reason".'
            + THIS_FARM_ONLY,
        tags: ['Security'],
        params: TenantParams,
        extraResponses: codedErrorResponses({
            403: '`ADMIN_REQUIRED` — the caller lacks `admin.members`.',
        }),
        success: {
            status: 200,
            description: 'Revoked for every ACTIVE member.',
            schema: z.object({
                success: z.boolean(),
                message: z.string(),
                usersAffected: z.number().int(),
                sessionsRevoked: z.number().int(),
            }),
        },
    });
}
