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

import { ReferralLeadSchema, ReferralOpenSchema } from '@/lib/schemas';
import { codedErrorResponses, NO_AUTH, op } from './helpers';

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
                'People who went on to register their FIRST farm from this link. Counts every one; `farms` lists the most recent.',
        }),
        farms: z
            .array(
                z.object({
                    name: z.string().nullable().openapi({
                        description:
                            'The farm\'s PUBLISHED brand name, or null when it has published none — render a neutral placeholder («Стопанство (непубликувано)»). Never the registered name, which can be a sole trader\'s own name, and never the person.',
                    }),
                    registeredAt: z.string().datetime().openapi({ description: 'When the farm was registered (ISO 8601).' }),
                }),
            )
            .openapi({ description: 'The farms registered through this link, newest first, at most 50.' }),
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

    op(registry, {
        method: 'post',
        path: '/api/public/referrals/lead',
        operationId: 'submitReferralLead',
        security: NO_AUTH,
        summary: 'Ask to be called',
        description:
            'Anonymous: the referral welcome page\'s form. A farm-owner invitation lets nobody in, so a would-be farm owner leaves a name and phone number for platform staff to call — about an access key while registration is closed, or simply to help once it is open. `consent` must be the literal `true`. A stale or unknown `code` is dropped silently rather than refused, so the answer never says which codes are live. 5 per hour per IP.',
        tags: TAGS,
        body: ReferralLeadSchema,
        extraResponses: codedErrorResponses({ 400: 'REFERRAL_LEAD_INVALID.' }),
        success: { status: 201, description: 'Recorded.', schema: z.object({ ok: z.literal(true) }) },
    });

    const LeadSchema = z
        .object({
            id: z.string(),
            contactName: z.string(),
            contactPhone: z.string(),
            contactEmail: z.string().nullable(),
            referred: z.boolean().openapi({ description: 'Came through a live invitation. The inviter is not named.' }),
            createdAt: z.string().datetime(),
            contactedAt: z.string().datetime().nullable(),
        })
        .openapi('ReferralLead');
    const TenantParams = z.object({
        tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' } }),
    });
    const LeadParams = TenantParams.extend({
        leadId: z.string().openapi({ param: { name: 'leadId', in: 'path' } }),
    });
    const CONSOLE =
        '\n\nPlatform tenant only: `admin.manage` plus `assertPlatformSupport`, 404 everywhere else.';

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/referral-leads',
        operationId: 'listReferralLeads',
        summary: 'Call-back requests awaiting a call',
        description: 'Newest first, at most 200.' + CONSOLE,
        tags: ['Admin'],
        params: TenantParams,
        success: { status: 200, description: 'The leads.', schema: z.array(LeadSchema) },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/admin/referral-leads/{leadId}',
        operationId: 'markReferralLeadContacted',
        summary: 'Mark a referral lead as contacted',
        description: 'Idempotent: a second mark keeps the first date. No body.' + CONSOLE,
        tags: ['Admin'],
        params: LeadParams,
        extraResponses: codedErrorResponses({ 404: '`REFERRAL_LEAD_NOT_FOUND`, or not the platform-support tenant.' }),
        success: { status: 200, description: 'Marked.', schema: z.object({ id: z.string() }) },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/referral-leads/{leadId}',
        operationId: 'deleteReferralLead',
        summary: 'Delete a referral lead',
        description: 'Removes the contact details for good once the person has been dealt with.' + CONSOLE,
        tags: ['Admin'],
        params: LeadParams,
        extraResponses: codedErrorResponses({ 404: '`REFERRAL_LEAD_NOT_FOUND`, or not the platform-support tenant.' }),
        success: { status: 200, description: 'Deleted.', schema: z.object({ id: z.string() }) },
    });
}
