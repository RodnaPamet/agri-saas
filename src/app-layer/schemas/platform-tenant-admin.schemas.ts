/**
 * Request bodies for the platform-key tenant surfaces — #3359.
 *
 * Moved here from the two routes that declared them inline while
 * `platform-ops.paths.ts` declared a second hand-written copy, which
 * `request-body-declared-once` caps at ZERO: a body cannot live in a route and
 * be re-typed in the spec.
 *
 * ## The drift the dual declaration had already produced
 *
 * `POST /api/admin/tenants` validated `slug` with
 * `z.string().regex(/^[a-z0-9-]+$/).min(2).max(80)` and the published contract
 * said `z.string().min(2).max(80)` — **the pattern was missing from the spec**.
 * A client reading the document would have taken any 2-to-80-character string
 * for a valid slug and met a 400 it could not have predicted. That is the
 * concrete cost of two declarations, and it was invisible because the guard
 * that exists to prevent it could only see locals whose NAME contained
 * `Schema`; these two are called `Body`.
 *
 * The EXTENDED zod, per `schema-openapi-zod-import`, because the descriptions
 * below call `.openapi()`. Same runtime zod. Server-only — the platform
 * console is not a client surface, so this pulls nothing into a browser
 * bundle.
 */
import { z } from '@/lib/openapi/zod';

/**
 * `POST /api/admin/tenants` — mint a farm with no user session in play.
 */
export const PlatformCreateTenantSchema = z
    .object({
        name: z.string().min(1).max(200),
        slug: z
            .string()
            .regex(/^[a-z0-9-]+$/)
            .min(2)
            .max(80)
            .openapi({
                description:
                    'Lowercase alphanumeric and hyphens — the pattern is enforced, and '
                    + 'was absent from this document until #3359. The namespace is '
                    + 'GLOBAL, so a collision is a collision with another '
                    + 'organisation\'s farm.',
            }),
        ownerEmail: z.string().email().openapi({
            description:
                'Becomes the OWNER. A placeholder user is created if no account '
                + 'matches, so the membership is waiting when they first sign in.',
        }),
    })
    .openapi('PlatformCreateTenantRequest');

/**
 * `POST /api/admin/tenants/{slug}/transfer-ownership`.
 *
 * `currentOwnerUserId` is REQUIRED rather than derived, which the operation's
 * own description explains: the caller states which owner they believe they
 * are replacing, so a transfer cannot silently act on a farm whose ownership
 * changed since they looked.
 */
export const TransferTenantOwnershipSchema = z
    .object({
        currentOwnerUserId: z.string().min(1),
        newOwnerEmail: z.string().email(),
    })
    .openapi('TransferTenantOwnershipRequest');
