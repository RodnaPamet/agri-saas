/**
 * Tenant credential and key administration (#3080).
 *
 * Seven paths, twelve operations: API keys, the two rotation surfaces, the
 * per-tenant DEK and its alias, and live sessions. Everything here either
 * mints, revokes or re-wraps a credential, which is why six things about it
 * are contract rather than formatting.
 *
 * ── THREE permissions, not one "admin" ──
 *
 * `admin.manage` for API keys and both rotations; **`admin.members`** for
 * sessions, because revoking somebody's session is a membership act rather
 * than a configuration one. (`/admin/scim` next door gates on `admin.scim`
 * and is NOT in this chunk — see below.) A client that treats "admin" as one
 * capability will offer buttons that 403.
 *
 * ── `POST /admin/api-keys` has an OFF SWITCH that answers 410 ──
 *
 * `API_KEY_AUTH_ENABLED` is `true` today, so creation works. When it is
 * false the route answers **410 Gone** with a message that DIAGNOSES —
 * "keys issued here cannot authenticate requests. Existing keys can still be
 * listed and revoked" — and the reason that wording exists is worth knowing:
 * an `iflk_` key had never authenticated a single request on any deployment
 * from the day the feature shipped until 2026-09-24, because the Edge ran the
 * bearer through NextAuth's JWE decode and refused it with a generic 401
 * before any handler. Meanwhile the admin UI minted keys and told operators
 * "Copy this key now — it will never be shown again!". The switch exists so
 * that failure can never recur silently, and only POST is behind it.
 *
 * ── The plaintext key leaves the server exactly once ──
 *
 * `POST` is the only response that carries it. Only `keyPrefix` and a hash
 * are stored, so there is no read path and no way to show it again.
 *
 * ── Revoking is INCONSISTENT between the single and bulk routes ──
 *
 * `DELETE /admin/api-keys/{keyId}` on an already-revoked key is a **400**.
 * `POST /admin/api-keys/bulk/delete` including that same id is a **200** that
 * simply does not count it. Same input, same farm, opposite answers — so a
 * client retrying a partially-applied bulk revoke succeeds, while retrying a
 * single revoke fails. Documented on both operations rather than filed,
 * because which way it should go is a product call: tolerant is friendlier
 * for retries, strict is better for an audit trail that should not record a
 * revocation twice.
 *
 * ── `/admin/rotate-dek` is a deliberate ALIAS, not a second feature ──
 *
 * It and `/admin/tenant-dek-rotation` wrap the SAME handler bodies from
 * `_lib/rotate-dek-handlers`. The duplication is on purpose: each file
 * repeats its own `requirePermission` so the api-permission-coverage and
 * admin-route-coverage guardrails see the literal text. Both are documented,
 * because both are served and a client may hold either URL — but they are one
 * operation, and the canonical path is `tenant-dek-rotation`.
 *
 * ── The refusals this surface can express, since #3337 ──
 *
 * `rotateTenantDek` threw a plain `Error` for every refusal, and a plain
 * `Error` is a `500 INTERNAL` with a generic message — so "a rotation is
 * already running", the one an operator actually hits by double-clicking or
 * retrying, read as a server fault, and the natural next action on a 500 is
 * the retry that cannot succeed.
 *
 * It is `409 TENANT_DEK_ROTATION_IN_FLIGHT` now, raised from BOTH arms that
 * detect the condition: the read-time check and the swap predicate's race.
 * #3337's own table lists only the first, and the second is the one two
 * simultaneous clicks land on.
 *
 * ── Two rotations that sound alike and are not ──
 *
 * `/admin/key-rotation` rotates the **master KEK**. `/admin/tenant-dek-rotation`
 * rotates the **per-tenant DEK**. Different keys, different sweeps, different
 * audit verbs (`KEY_ROTATION_INITIATED` vs `TENANT_DEK_ROTATED`). Both answer
 * 202 with a BullMQ job id and both are polled on their own path.
 *
 * ── What is NOT here: `/admin/scim` ──
 *
 * It gates on `assertScimEnabled`, which raises the same 404 every
 * dark-launched surface gives, so it stays on the undocumented baseline under
 * the owner's dormancy ruling — the same reason as the eleven SAML/OIDC/SCIM
 * paths. This diff takes that `_README` count from eleven to twelve.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    CreateApiKeySchema,
    BulkRevokeApiKeySchema,
    RevokeSessionSchema,
} from '@/app-layer/schemas/credential-admin.schemas';
import { codedErrorResponses, op } from './helpers';

const TAGS = ['Admin'];

const MANAGE_403 =
    '`admin.manage` is required. `requirePermission` denials also write an '
    + '`AUTHZ_DENIED` audit row (Epic C.1).';

const MEMBERS_403 =
    '**`admin.members`**, not `admin.manage` — revoking a session is a '
    + 'membership act. A role holding one and not the other is refused here '
    + 'while the API-key routes admit it.';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm whose credentials these are.' }),
});

const KeyParams = TenantParams.extend({
    keyId: z.string().openapi({ description: 'The API key id — not the key itself.' }),
});

const JobIdQuery = z.object({
    jobId: z.string().openapi({
        description:
            'The BullMQ job id returned by the POST on this same path. **Required** '
            + '— omitting it is a 400, not a list of recent jobs.',
    }),
});

// ─── Shapes ────────────────────────────────────────────────────────

const ApiKeySchema = z
    .object({
        id: z.string(),
        name: z.string(),
        keyPrefix: z.string().openapi({
            description:
                'The leading, non-secret portion — enough for an operator to tell two '
                + 'keys apart in a list. The remainder exists only as a hash.',
        }),
        scopes: z.array(z.string()),
        expiresAt: z.string().datetime().nullable(),
        revokedAt: z.string().datetime().nullable().openapi({
            description:
                'Non-null means revoked. Revoked keys STAY in the list rather than '
                + 'disappearing, which is what makes the single-revoke 400 below '
                + 'reachable.',
        }),
        lastUsedAt: z.string().datetime().nullable(),
        createdAt: z.string().datetime(),
        createdBy: z
            .object({
                id: z.string(),
                name: z.string().nullable(),
                email: z.string().nullable(),
            })
            .nullable()
            .openapi({
                description:
                    'Who minted it. Nullable because the creator may since have been '
                    + 'erased — P5.6b keeps the `User` row and pseudonymises it.',
            }),
    })
    .openapi('TenantApiKey', {
        description: 'A stored key. **Never carries the secret** — see the create response.',
    });

const ApiKeyCreatedSchema = z
    .object({
        id: z.string(),
        name: z.string(),
        keyPrefix: z.string(),
        scopes: z.array(z.string()),
        expiresAt: z.string().datetime().nullable(),
        createdAt: z.string().datetime(),
        plaintext: z.string().openapi({
            description:
                'The plaintext key, `iflk_…`. **Returned here and nowhere else, '
                + 'ever** — only `keyPrefix` and a hash are stored, so there is no '
                + 'read path and no "show it again". Treat it like a password: it '
                + 'must not be logged. Note the field is `plaintext` — the create '
                + 'response is the stored row spread with this one extra key, so '
                + 'every other field here is the same as on a list row.',
        }),
    })
    .openapi('TenantApiKeyCreated');

const RotationQueuedSchema = z
    .object({
        status: z.literal('queued'),
        jobId: z.string().openapi({
            description: 'Poll the GET on this same path with it.',
        }),
        tenantId: z.string(),
        initiatedByUserId: z.string().nullable(),
    })
    .openapi('KeyRotationQueued');

const SessionSchema = z
    .object({
        id: z.string(),
        userId: z.string(),
        createdAt: z.string().datetime(),
        expiresAt: z.string().datetime().nullable().openapi({
            description:
                'For a NATIVE client this is an IDLE window, not an absolute age — a '
                + 'successful token refresh slides it forward. The web path takes the '
                + 'smaller of 14 days and the tenant policy, which is why '
                + '`SESSION_MAX_AGE_DAYS` and `SESSION_IDLE_MAX_AGE_MINUTES` are '
                + 'deliberately different numbers.',
        }),
        revokedAt: z.string().datetime().nullable(),
        lastSeenAt: z.string().datetime().nullable(),
        userAgent: z.string().nullable(),
        ipAddress: z.string().nullable().openapi({
            description:
                'Shown to an admin so they can recognise a device. This is the one '
                + 'place on the tenant API where an IP reaches a response body — the '
                + '429 envelope deliberately omits it.',
        }),
    })
    .openapi('ActiveSession');

export function registerCredentialAdminPaths(registry: OpenAPIRegistry): void {
    // ─── API keys ──────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/api-keys',
        operationId: 'listTenantApiKeys',
        summary: "The farm's API keys",
        description:
            'Every key, **revoked ones included** — `revokedAt` is the discriminator, '
            + 'not absence from the list.\n\n'
            + 'No secrets: each row carries `keyPrefix` and never the key. '
            + 'Unpaginated and unbounded.\n\n'
            + 'Readable even when key creation is switched off, which is what the 410 '
            + 'on POST promises in its message.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The keys.',
            schema: z.array(ApiKeySchema),
        },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/api-keys',
        operationId: 'createTenantApiKey',
        summary: 'Mint an API key',
        description:
            '**The response carries the plaintext key, and nothing else ever will.** '
            + 'Only a prefix and a hash are stored.\n\n'
            + 'Scopes are validated by the usecase against the vocabulary in '
            + '`api-key-scope.ts`, so an unknown scope is a 400 that names the '
            + 'offenders. They are then enforced PER REQUEST at `getTenantCtx` via '
            + '`assertApiKeyMayReachPath` — every tenant route reaches that, whereas '
            + 'enforcing at `requirePermission` would have covered about 23 of them '
            + 'and left the rest reading a coarse role derived from the scopes.\n\n'
            + '`expiresAt` must be in the FUTURE; a past value is a 400 rather than a '
            + 'key born expired. Omitted or `null` means no expiry, so only revocation '
            + 'ends such a key.\n\n'
            + '**Platform farm only.** On any other farm this is a 404, and a key '
            + 'made there earlier no longer authenticates (401). Listing and '
            + 'revoking stay open on every farm so such a key can still be '
            + 'revoked.\n\n'
            + '**May answer 410.** `API_KEY_AUTH_ENABLED` is a build-time switch; '
            + 'when it is off this route refuses with a message saying keys issued '
            + 'here cannot authenticate, while listing and revoking stay open. It is '
            + 'ON today. The switch exists because these keys silently authenticated '
            + 'nothing for months while the UI instructed operators to copy them.\n\n'
            + '**Two coded 403s.** `GRANT_EXCEEDS_OWN_PERMISSIONS` — the scopes come to '
            + 'more than the caller holds (`params.permissions` names what). '
            + '`API_KEY_CANNOT_MINT` — the request was itself made with an API key; '
            + 'keys are minted by people.\n\n'
            + 'Note the usecase additionally asserts `assertCanManageMembers`, so the '
            + 'effective requirement is the intersection of that and the route\'s '
            + '`admin.manage`.',
        tags: TAGS,
        params: TenantParams,
        body: CreateApiKeySchema,
        success: {
            status: 200,
            description:
                'The key, including its plaintext **once**. 200 rather than 201 — '
                + 'this route predates that convention.',
            schema: ApiKeyCreatedSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                'A blank or over-long `name`, an unknown scope (the message names '
                + 'them), or an `expiresAt` that is unparseable or not in the future.',
            403: MANAGE_403,
            404: 'This farm is not the platform farm, so it cannot create keys.',
            410:
                'Key creation is switched off. The body explains that keys issued '
                + 'here cannot authenticate requests and that existing keys can still '
                + 'be listed and revoked — a DIAGNOSING refusal, because the failure '
                + 'it replaces was a credential that failed indistinguishably from a '
                + 'wrong one.',
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/api-keys/{keyId}',
        operationId: 'revokeTenantApiKey',
        summary: 'Revoke one API key',
        description:
            'Stamps `revokedAt`. The row stays in the list.\n\n'
            + '**NOT idempotent: revoking an already-revoked key is a 400.** That is '
            + 'the opposite of what the bulk route does with the same id, which counts '
            + 'it as zero and answers 200. Same input, same farm, opposite answers — '
            + 'so a client retrying a single revoke fails where retrying a bulk one '
            + 'succeeds. Which way it should go is a product call (tolerant is '
            + 'friendlier for retries; strict keeps the audit trail from recording a '
            + 'revocation twice), so both behaviours are described rather than one '
            + 'being quietly preferred.',
        tags: TAGS,
        params: KeyParams,
        success: {
            status: 200,
            description: 'The revoked key.',
            schema: ApiKeySchema,
        },
        extraResponses: codedErrorResponses({
            400: 'The key is already revoked.',
            403: MANAGE_403,
            404: 'No such key on this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/api-keys/bulk/delete',
        operationId: 'bulkRevokeTenantApiKeys',
        summary: 'Revoke up to 100 API keys',
        description:
            'A POST rather than a DELETE because it carries a body — the same shape '
            + 'as the other `bulk/delete` routes on this API.\n\n'
            + '**Tolerant where the single revoke is strict.** An id that does not '
            + 'exist, belongs to another farm, or is already revoked is not counted '
            + 'and not reported: the response is just how many rows actually moved. '
            + 'So `{ "revoked": 0 }` is a success meaning "none of these needed '
            + 'revoking", and it is indistinguishable from "none of these ids were '
            + 'real". If you need to know which, read the list first.\n\n'
            + 'Bounded at 100 ids by the schema.',
        tags: TAGS,
        params: TenantParams,
        body: BulkRevokeApiKeySchema,
        success: {
            status: 200,
            description: 'How many keys were revoked by this call.',
            schema: z
                .object({
                    revoked: z.number().int().openapi({
                        description:
                            'Rows that MOVED. Never an error, and 0 is a legitimate '
                            + 'success.',
                    }),
                })
                .openapi('ApiKeyBulkRevokeResult'),
        },
        extraResponses: codedErrorResponses({
            400: 'Fewer than 1 or more than 100 ids, or an empty id in the array.',
            403: MANAGE_403,
        }),
    });

    // ─── Master-KEK rotation ───────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/key-rotation',
        operationId: 'initiateKeyRotation',
        summary: 'Rotate the master KEK',
        description:
            'Queues the master-KEK rotation sweep and audits '
            + '`KEY_ROTATION_INITIATED`. **This is not the per-tenant DEK** — that is '
            + '`/admin/tenant-dek-rotation`, a different key and a different sweep.\n\n'
            + 'Answers **202**, not 200: nothing has rotated when this returns. Poll '
            + 'the GET on this path with the `jobId`.\n\n'
            + 'Rate-limited far below the default mutation tier — `API_KEY_CREATE_LIMIT` '
            + 'under its own `key-rotation-initiate` scope, because rotation is a '
            + 'once-a-quarter operation at most. A 429 here is a sign of a loop, not '
            + 'of busy legitimate use.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 202,
            description: 'The sweep is queued. Nothing has rotated yet.',
            schema: RotationQueuedSchema,
        },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/key-rotation',
        operationId: 'getKeyRotationStatus',
        summary: 'Poll a master-KEK rotation',
        description:
            'Reports the state of a job queued by the POST on this path. `jobId` is '
            + 'REQUIRED — without it the answer is a 400, not a list of recent '
            + 'rotations, so a client must keep the id it was given.\n\n'
            + 'An id the queue has forgotten is a 404, which is indistinguishable '
            + 'from one that never existed — BullMQ prunes completed jobs, so a '
            + 'rotation that finished long ago answers the same as a typo.',
        tags: TAGS,
        params: TenantParams,
        query: JobIdQuery,
        success: {
            status: 200,
            description: 'The job state.',
            schema: z
                .object({
                    jobId: z.string(),
                    state: z.string().openapi({
                        description:
                            "BullMQ's own state string — `waiting`, `active`, "
                            + '`completed`, `failed`, `delayed`. Not an enum this API '
                            + 'owns, so treat an unknown value as in-flight.',
                    }),
                    progress: z.unknown().openapi({
                        description:
                            "BullMQ's `job.progress`, whatever the sweep last "
                            + 'reported. Shape is the job\'s to choose; it is not a '
                            + 'percentage by contract.',
                    }),
                    result: z.unknown().nullable().openapi({
                        description:
                            "The job's return value once it has completed, else "
                            + '`null`. Named `result` here and `returnvalue` inside '
                            + 'BullMQ.',
                    }),
                    failedReason: z.string().nullable(),
                })
                .openapi('KeyRotationStatus'),
        },
        extraResponses: codedErrorResponses({
            400: '`BAD_REQUEST` — `jobId` was not supplied.',
            403: MANAGE_403,
            404: '`NOT_FOUND` — no job with that id, or the queue has pruned it.',
        }),
    });

    // ─── Per-tenant DEK rotation, and its alias ────────────────────

    for (const [path, note] of [
        [
            '/api/t/{tenantSlug}/admin/tenant-dek-rotation',
            '**The canonical path.**',
        ],
        [
            '/api/t/{tenantSlug}/admin/rotate-dek',
            '**An ALIAS of `/admin/tenant-dek-rotation`, not a second feature.** Both '
            + 'wrap the same handler bodies from `_lib/rotate-dek-handlers`; each file '
            + 'repeats its own `requirePermission` only so two coverage guardrails see '
            + 'the literal text. Prefer the canonical path in new clients.',
        ],
    ] as const) {
        const alias = path.endsWith('rotate-dek');
        op(registry, {
            method: 'post',
            path,
            operationId: alias ? 'rotateTenantDekAlias' : 'rotateTenantDek',
            summary: alias
                ? 'Rotate the per-tenant DEK (alias path)'
                : 'Rotate the per-tenant DEK',
            description:
                `${note}\n\n`
                + 'Generates a fresh DEK, atomically moves the current one into '
                + '`Tenant.previousEncryptedDek`, and queues a sweep that re-encrypts '
                + 'every `v2:` ciphertext under the new key before clearing the '
                + 'previous slot. Audits `TENANT_DEK_ROTATED`.\n\n'
                + 'Answers **202** with the sweep\'s job id — the rotation is queued, '
                + 'not done.\n\n'
                + '**A second rotation while one is in flight is a '
                + '`409 TENANT_DEK_ROTATION_IN_FLIGHT`** — poll the GET rather than '
                + 'retrying, because retrying identically never works until the '
                + 'sweep finishes.\n\n'
                + 'It was a `500 INTERNAL` with the generic message until #3337: '
                + 'every refusal threw a plain `Error`, which maps to the default '
                + 'arm, so the sentence each one carried reached the log and never '
                + 'the operator who caused it. The window is wide — this answers '
                + '202 and the sweep runs for as long as re-encryption takes — so '
                + 'a double-click or a retry after a front-end timeout was told the '
                + 'server had broken. Nothing was ever corrupted: the CHECK '
                + 'constraint refusing a previous slot equal to the current one is '
                + 'the silent key-mixing guard and it held throughout. Only the '
                + 'diagnosis was lost.\n\n'
                + 'Distinct from `/admin/key-rotation`, which rotates the MASTER KEK.',
            tags: TAGS,
            params: TenantParams,
            success: {
                status: 202,
                description: 'The DEK is swapped and the re-encryption sweep is queued.',
                schema: RotationQueuedSchema,
            },
            extraResponses: codedErrorResponses({
                403: MANAGE_403,
                404:
                    '`TENANT_NOT_FOUND` — no such farm. Unreachable through this '
                    + 'route, which resolved the tenant in its permission check '
                    + 'before the rotation ran; coded as defence in depth, because '
                    + '"unreachable" is a claim about today\'s callers.',
                409:
                    '`TENANT_DEK_ROTATION_IN_FLIGHT` — a rotation for this farm is '
                    + 'already running. Poll the GET on this path; retrying the POST '
                    + 'identically cannot succeed until the sweep clears '
                    + '`previousEncryptedDek`. Raised both when the condition is '
                    + 'already visible and when two attempts race, so the remedy '
                    + 'does not depend on which side of the race you were on '
                    + '(#3337).',
                500:
                    '`INTERNAL` — a genuine fault, and one named condition: a farm '
                    + 'with no current DEK to rotate, which is a misconfiguration '
                    + 'rather than a race and needs `ensureTenantDek` first. The '
                    + 'operator-triggerable refusals left this status in #3337.',
            }),
        });

        op(registry, {
            method: 'get',
            path,
            operationId: alias ? 'getTenantDekRotationStatusAlias' : 'getTenantDekRotationStatus',
            summary: alias
                ? 'Poll a per-tenant DEK rotation (alias path)'
                : 'Poll a per-tenant DEK rotation',
            description:
                `${note}\n\n`
                + 'Same contract as the master-KEK poll next door: `jobId` is '
                + 'REQUIRED (400 without it), and an id the queue has pruned answers '
                + '404 indistinguishably from one that never existed.',
            tags: TAGS,
            params: TenantParams,
            query: JobIdQuery,
            success: {
                status: 200,
                description: 'The sweep\'s state.',
                schema: z
                    .object({
                        jobId: z.string(),
                        state: z.string(),
                        progress: z.unknown(),
                        result: z.unknown().nullable(),
                        failedReason: z.string().nullable(),
                    })
                    .openapi(
                        alias ? 'TenantDekRotationStatusAlias' : 'TenantDekRotationStatus',
                    ),
            },
            extraResponses: codedErrorResponses({
                400: '`BAD_REQUEST` — `jobId` was not supplied.',
                403: MANAGE_403,
                404: '`NOT_FOUND` — no job with that id, or the queue has pruned it.',
            }),
        });
    }

    // ─── Live sessions ─────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/sessions',
        operationId: 'listActiveSessions',
        summary: 'Live sessions on this farm',
        description:
            'Active `UserSession` rows, optionally narrowed to one member with '
            + '`?userId=`.\n\n'
            + 'Gated at **`admin.members`**, not `admin.manage` — the one place in '
            + 'this chunk where the permission differs.\n\n'
            + 'Each row carries `userAgent` and `ipAddress` so an admin can recognise '
            + 'a device. That is the one response body on the tenant API where an IP '
            + 'appears; the rate-limit envelope deliberately omits it.\n\n'
            + '`count` is the length of `sessions`, not a total behind a page — this '
            + 'read is unpaginated.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            userId: z.string().optional().openapi({
                description:
                    'Narrow to one member. An id that is not a member of this farm '
                    + 'yields an empty list rather than a 404 — tenant-safe, and '
                    + 'indistinguishable from a member with no live session.',
            }),
        }),
        success: {
            status: 200,
            description: 'The live sessions.',
            schema: z
                .object({
                    sessions: z.array(SessionSchema),
                    count: z.number().int(),
                })
                .openapi('ActiveSessionList'),
        },
        extraResponses: codedErrorResponses({ 403: MEMBERS_403 }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/sessions',
        operationId: 'revokeActiveSession',
        summary: 'Revoke one live session',
        description:
            'Takes the `sessionId` in a BODY rather than a path segment, so a '
            + 'session id never reaches a URL — the same reason the person-block '
            + 'DELETE takes a body, because iOS logs the full URL including the query '
            + 'unsuppressably.\n\n'
            + '**Not idempotent**, and the refusal merges two causes: a session that '
            + 'does not exist and one already revoked both answer 404 "Session not '
            + 'found or already revoked". So a client cannot tell a stale list from a '
            + 'wrong id.\n\n'
            + 'The session must belong to THIS farm — `findOwnTenantSession` scopes '
            + 'the lookup, so another tenant\'s session id is a 404 and not a '
            + 'cross-tenant revoke.\n\n'
            + 'Audits `SESSION_REVOKED_BY_ADMIN`, carrying `reason` when supplied and '
            + '`admin:<userId>` when not — so the trail always records who acted.',
        tags: TAGS,
        params: TenantParams,
        body: RevokeSessionSchema,
        success: {
            status: 200,
            description: 'The session is revoked.',
            schema: z
                .object({
                    ok: z.literal(true),
                    sessionId: z.string(),
                    userId: z.string().openapi({
                        description:
                            'Whose session it was — echoed so an admin UI can refresh '
                            + 'the right row without re-reading the list.',
                    }),
                })
                .openapi('SessionRevoked', {
                    description:
                        'There is no `revoked: false` — a session that could not be '
                        + 'revoked is the 404 above.',
                }),
        },
        extraResponses: codedErrorResponses({
            400: '`sessionId` is missing or empty, or `reason` exceeds 280 characters.',
            403: MEMBERS_403,
            404: 'No such session on this farm, or it is already revoked.',
        }),
    });
}
