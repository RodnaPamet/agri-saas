/**
 * P10.5 (#1201) — referrals through Viber (OD28).
 *
 * Three operations: the inviter's own code (read, mint) and the landing page's
 * anonymous beacon. A referral grants NOTHING — no membership, no access key —
 * so nothing here is an entry point; the invitee walks the ordinary `/start`
 * wizard and the referral is recorded afterwards, by `POST /api/me/farms`.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { ReferralOpenSchema } from '@/lib/schemas';
import { NO_AUTH, op } from './helpers';

const TAGS = ['Referrals'];

const OwnReferralSchema = z
    .object({
        code: z.string().nullable().openapi({
            description:
                'Ten opaque characters, or null until minted. Carries no name, id, email or farm, so a link built from it is safe to post in a public Viber group.',
            example: 'k7q2m9xdh4',
        }),
        url: z.string().nullable().openapi({
            description:
                'The link to share, `{origin}/r/{code}`. Null with `code`. Clients share THIS rather than composing one, so web and phone cannot disagree on the address.',
        }),
        opened: z.number().int().openapi({
            description:
                'Times the landing page was opened by a browser that ran its script. A funnel number, not a count of people. Link-preview crawlers (Viber draws one for every group member) run no script and are not counted.',
        }),
        registered: z.number().int().openapi({
            description:
                'People who went on to register their FIRST farm from this link. Never who: the inviter is told how many, not which neighbour.',
        }),
    })
    .openapi('OwnReferral');

export function registerReferralPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/social/referrals',
        operationId: 'readOwnReferral',
        summary: 'The caller\'s own referral code and its counts',
        description:
            'Person-scoped: the same code under every farm the caller belongs to. Writes nothing — `code` is null until `POST` mints it. Gated on `social.referrals` (404 while off).',
        tags: TAGS,
        success: { status: 200, description: 'The code and its counts.', schema: OwnReferralSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/referrals',
        operationId: 'ensureOwnReferral',
        summary: 'Mint the caller\'s referral code (idempotent)',
        description:
            'Returns the existing code when there is one: a link already forwarded must keep working, so there is no regenerate. No body. Limited to 10 per hour per caller.',
        tags: TAGS,
        success: { status: 200, description: 'The code and its counts.', schema: OwnReferralSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/public/referrals/open',
        operationId: 'recordReferralOpen',
        security: NO_AUTH,
        summary: 'The referral landing page was opened',
        description:
            'Anonymous: the person following an invitation has no account yet. Counts the open on a live code and sets `agrent_referral` (HttpOnly, SameSite=Lax, 30 days), which `POST /api/me/farms` reads when this browser creates its first farm. '
            + '\n\nThe answer is `204` for a live, unknown, malformed or dead code alike, and the cookie is set for any well-formed code, so neither status nor headers say which codes are real. 20 per minute per IP.',
        tags: TAGS,
        body: ReferralOpenSchema,
        success: { status: 204, description: 'Recorded, or not — the answer is the same.' },
    });
}
