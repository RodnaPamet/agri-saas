/**
 * Request bodies for the tenant credential surfaces — API keys and live
 * sessions (#3080).
 *
 * Moved here from the three routes that declared them inline, which
 * `request-body-declared-once` requires once an operation documents the same
 * body: it caps dual declarations at ZERO, so a schema cannot live in a route
 * and be referenced from the spec at the same time.
 *
 * The EXTENDED zod, per `schema-openapi-zod-import`, because everything here
 * calls `.openapi()`. Same runtime zod.
 */
import { z } from '@/lib/openapi/zod';

/**
 * `POST /admin/api-keys`.
 *
 * `scopes` is `string[]` rather than an enum ON PURPOSE and the validation
 * lives in the usecase (`validateScopes`), which answers a 400 naming the
 * invalid ones. Pinning an enum here would duplicate that list and the two
 * would drift — the scope vocabulary is the one in `api-key-scope.ts`.
 */
export const CreateApiKeySchema = z
    .object({
        name: z.string().min(1).max(100).openapi({
            description:
                'Operator-chosen label. Trimmed by the usecase, and a name that is '
                + 'only whitespace is a 400 — `sanitizePlainText` trims, so the blank '
                + 'check bites.',
            example: 'nightly export job',
        }),
        scopes: z.array(z.string()).min(1).openapi({
            description:
                'At least one scope. Validated against the vocabulary in '
                + '`api-key-scope.ts` by the usecase, not by this schema, so an '
                + 'unknown scope is a 400 that NAMES the offenders rather than a '
                + 'generic enum rejection. Scopes are enforced per request at '
                + '`getTenantCtx` via `assertApiKeyMayReachPath`, which every one of '
                + 'the tenant routes reaches — not at `requirePermission`, which '
                + 'would have covered about 23 of them.',
            example: ['tasks:read', 'journal:write'],
        }),
        expiresAt: z.string().nullable().optional().openapi({
            description:
                'ISO timestamp. **Must be in the future** — a past or present value '
                + 'is a 400, not a key that is born expired. `null` and omitted both '
                + 'mean no expiry, so a key with no `expiresAt` never ages out and '
                + 'only revocation ends it.',
        }),
    })
    .openapi('ApiKeyCreateRequest');

/** `POST /admin/api-keys/bulk/delete` — revoke many by id. */
export const BulkRevokeApiKeySchema = z
    .object({
        apiKeyIds: z.array(z.string().min(1)).min(1).max(100).openapi({
            description:
                'Between 1 and 100 key ids. Ids that do not exist, belong to another '
                + 'farm, or are already revoked are simply not counted — see the '
                + 'operation, because this tolerance is the opposite of what the '
                + 'single-key DELETE does with the same input.',
        }),
    })
    .openapi('ApiKeyBulkRevokeRequest');

/** `DELETE /admin/sessions` — revoke one live session. */
export const RevokeSessionSchema = z
    .object({
        sessionId: z.string().min(1, 'sessionId is required').openapi({
            description: 'The `UserSession` id, from the list read on the same path.',
        }),
        reason: z.string().max(280).optional().openapi({
            description:
                'Free-form note that lands in the audit row — e.g. "stolen device '
                + 'reported by user". Bounded at 280 to keep the audit row sane. '
                + 'Absent defaults to `admin:<the acting admin\'s userId>`, so the '
                + 'trail always records WHO revoked even when no reason is given.',
        }),
    })
    .openapi('SessionRevokeRequest');
