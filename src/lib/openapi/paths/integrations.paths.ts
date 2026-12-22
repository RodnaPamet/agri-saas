/**
 * The generic integration framework — connections, diagnostics, the Google
 * surfaces, and the webhook receiver (#3080).
 *
 * Five paths, ten operations. The SharePoint provider has its own module;
 * this is the framework around it.
 *
 * ── THE METHODS ON `/admin/integrations` DO NOT MEAN WHAT THEY LOOK LIKE ──
 *
 * This is the single most misleading thing on the surface:
 *
 *   · **POST** is the upsert — create AND update, keyed on an optional `id`.
 *   · **PUT** does not write a connection at all. It VALIDATES a
 *     config-and-secrets pair against the provider and records the outcome as
 *     a test status. It is a probe wearing an update's verb.
 *   · **DELETE** does not delete. It sets `isEnabled: false`; the row and its
 *     encrypted secret survive.
 *
 * A client that reads the verbs and writes the obvious code will create
 * duplicates with POST, fail to update with PUT, and believe DELETE removed a
 * credential that is still stored.
 *
 * ── `hasSecret` IS DERIVED (#3344, fixed 2026-12-04) ──
 *
 * `GET /admin/integrations` returned `hasSecret: true` and
 * `secretStatus: '••••••••'` for EVERY connection, hardcoded, and the read
 * could not have computed either — `listIntegrationConnections` never selected
 * `secretEncrypted`. A connection created with no `secrets` is accepted, so a
 * secret-less connection read as configured, while the same response handed
 * over a `webhookUrl` whose every delivery is 401ed without a signature.
 *
 * The admin screen carried a SECOND hardcode in the layer a human looks at: a
 * column renderer taking no row, so it printed the mask whatever was stored.
 * Two constants agreeing with each other and with nothing else.
 *
 * Both are honest now. `hasSecret` comes from the database — `IS NOT NULL` in
 * a statement of its own, so the envelope never enters the application — and
 * `secretStatus` reads `not configured` when there is none.
 *
 * ── THREE SPELLINGS OF "DISCONNECT" IN ONE CLUSTER ──
 *
 *   | route | id arrives in | 400 shape | success |
 *   |---|---|---|---|
 *   | `DELETE /admin/integrations` | a BODY | coded `CONNECTION_ID_REQUIRED` | 200 `{ok:true}`, and it only DISABLES |
 *   | `DELETE /admin/integrations/sharepoint` | `?connectionId=` | raw `{error}` | 204 |
 *   | `DELETE /admin/integrations/google` | `?connectionId=` | coded `CONNECTION_ID_REQUIRED` | 204 |
 *
 * This chunk coded the first one's refusals, so two of the three now agree on
 * the error shape; the id location and the success status still differ three
 * ways, and the SharePoint one keeps a raw body because its only consumer
 * renders it as prose.
 *
 * All three are documented as they are. A client that learns one gets a 400
 * from the others.
 *
 * ── The webhook receiver answers 200 when processing FAILS ──
 *
 * Deliberately: a non-2xx makes the provider retry, and a retry cannot fix a
 * handler bug. So 200 means "the event was authentic and is recorded", not
 * "it was processed". Only authentication and an unknown provider get a 4xx.
 *
 * It is the one path here with no session: public at the Edge, and
 * self-authenticating by signature over the RAW body, with the tenant
 * resolved from the stored connection rather than from anything the caller
 * sends. Verified by calling `isPublicPath` rather than reading the prefix
 * list — a regex over that array is a known way to get this wrong.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { codedErrorResponses, rawErrorResponses, op, NO_AUTH } from './helpers';

const TAGS = ['Integrations'];

const ADMIN_403 = '`admin.manage` is required.';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm whose integrations these are.' }),
});

const ConnectionSchema = z
    .object({
        id: z.string(),
        provider: z.string().openapi({
            description:
                'A provider id from the registry — free-form here, but an unknown one '
                + 'is refused on write with the available list in the error body.',
        }),
        name: z.string(),
        isEnabled: z.boolean().openapi({
            description:
                '`false` is what DELETE produces. A disabled connection keeps its row '
                + 'and its encrypted secret.',
        }),
        configJson: z.unknown().nullable(),
        lastTestedAt: z.string().datetime().nullable(),
        lastTestStatus: z.string().nullable().openapi({
            description: "`ok` or `error`, written by PUT's validation.",
        }),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        hasSecret: z.boolean().openapi({
            description:
                'Whether a secret is stored for this connection — DERIVED since '
                + '#3344, and the field to read before telling anybody an '
                + 'integration is ready.\n\n'
                + 'It was `true` for every connection, hardcoded, and the read could '
                + 'not have computed it: `listIntegrationConnections` never selected '
                + 'the secret column. A connection created without `secrets` is '
                + 'accepted — `POST` requires only `provider` and `name` — so a '
                + 'secret-less connection read as configured while every webhook '
                + 'delivery to the URL below was 401ed for want of a signature. The '
                + 'database answers it now, with the ciphertext never leaving it.',
        }),
        secretStatus: z.enum(['••••••••', 'not configured']).openapi({
            description:
                'The mask when a secret is stored, `not configured` when none is — '
                + 'so the mask now means something (#3344). Display sugar over '
                + '`hasSecret`, and server-authored English: a localised client '
                + 'should switch on the boolean and supply its own wording, which is '
                + 'what the admin screen does.',
        }),
        webhookUrl: z.string().openapi({
            description:
                'Where this provider should POST. Composed from the request origin, '
                + 'so it reflects the host you asked through. **Offered even when no '
                + 'secret is stored**, in which case every delivery to it is 401ed '
                + '(#3344).',
        }),
    })
    .openapi('IntegrationConnection');

export function registerIntegrationPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/integrations',
        operationId: 'listIntegrationConnections',
        summary: "The farm's integration connections",
        description:
            'Every connection, newest first, unpaginated, plus the provider registry '
            + 'and the webhook base URL — one read backing the whole admin screen.\n\n'
            + '`hasSecret` is derived and says whether a secret is stored (#3344); it '
            + 'was a hardcoded `true` for every connection until 2026-12-04, and '
            + '`secretStatus` a constant mask beside it. `lastTestStatus` is the '
            + 'other real signal, and only once PUT has been called.\n\n'
            + 'Disabled connections are included; filter on `isEnabled` yourself.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Connections, available providers, and the webhook base URL.',
            schema: z
                .object({
                    connections: z.array(ConnectionSchema),
                    availableProviders: z.array(z.unknown()).openapi({
                        description:
                            'The provider registry as the server sees it — what a write '
                            + 'will accept in `provider`.',
                    }),
                    webhookBaseUrl: z.string().openapi({
                        description:
                            'Composed from the request origin. Each connection also '
                            + 'carries its own full `webhookUrl`.',
                    }),
                })
                .openapi('IntegrationConnectionList'),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/integrations',
        operationId: 'upsertIntegrationConnection',
        summary: 'Create or update a connection',
        description:
            '**This is the upsert, not PUT.** Send `id` to update an existing '
            + 'connection, omit it to create one. `provider` and `name` are required; '
            + 'an unrecognised `provider` is a 400 whose body also lists '
            + '`availableProviders`.\n\n'
            + '**Secrets are write-only and omitting them is not clearing them.** '
            + '`secrets` is encrypted and stored when non-empty, and left untouched '
            + 'when absent — the response says which happened via `secretStatus`, '
            + "`'configured'` or `'unchanged'`. There is no read path and no way to "
            + 'clear a secret through this route.\n\n'
            + '**A connection with no secret is accepted**, and then reads back as '
            + 'though it had one (#3344). `201` on create, `200` on update — so the '
            + 'status is how you learn which happened.\n\n'
            + 'The body is hand-validated rather than parsed by a schema, so refusals '
            + 'are the raw `{ error }` shape with no `code`.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                id: z.string().optional().openapi({
                    description: 'Present = update. Absent = create. Decides the status.',
                }),
                provider: z.string().openapi({ description: 'Required. Must be in the registry.' }),
                name: z.string().openapi({ description: 'Required, non-empty.' }),
                configJson: z.record(z.string(), z.unknown()).optional().openapi({
                    description: 'Provider-specific, not validated here.',
                }),
                secrets: z.record(z.string(), z.unknown()).optional().openapi({
                    description:
                        'Write-only. Encrypted on arrival when non-empty; absent leaves '
                        + 'any stored secret ALONE rather than clearing it.',
                }),
                isEnabled: z.boolean().optional().openapi({ description: 'Defaults to true.' }),
            })
            .openapi('IntegrationConnectionUpsertRequest'),
        success: {
            status: 201,
            description:
                'Created. An UPDATE (with `id`) answers **200** instead, with the same '
                + 'body.',
            schema: z
                .object({
                    id: z.string(),
                    provider: z.string(),
                    name: z.string(),
                    isEnabled: z.boolean(),
                    createdAt: z.string().datetime(),
                    updatedAt: z.string().datetime(),
                    secretStatus: z.enum(['configured', 'unchanged']).openapi({
                        description:
                            'Honest here, unlike the list read: `configured` means this '
                            + 'call stored a secret, `unchanged` means it did not touch '
                            + 'one.',
                    }),
                    warning: z.string().optional().openapi({
                        description:
                            'Present only when a secret was stored, saying it cannot be '
                            + 'retrieved. Server-authored English.',
                    }),
                })
                .openapi('IntegrationConnectionUpserted'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`PROVIDER_REQUIRED`, `CONNECTION_NAME_REQUIRED`, or '
                + '`UNKNOWN_PROVIDER` — the last carries the accepted ids in '
                + '`details.availableProviders`. These were bare `{ error: string }` '
                + 'bodies until #3080 documented the path and '
                + '`error-bodies-match-their-declared-schema` refused the mismatch '
                + 'against the coded 400 the tenant resolver already raises here.',
            403: ADMIN_403,
        }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/admin/integrations',
        operationId: 'validateIntegrationConnection',
        summary: 'Validate a config and secret pair',
        description:
            '**This does NOT update a connection.** It hands `configJson` and '
            + '`secrets` to the provider for validation and answers the verdict — a '
            + 'probe wearing an update\'s verb. `POST` is the upsert.\n\n'
            + 'So it can be used to test credentials BEFORE storing them: the secrets '
            + 'in this body are used for the check and are not persisted.\n\n'
            + 'When `connectionId` is supplied the outcome IS written to that '
            + "connection's `lastTestStatus` as `ok` or `error` — the only side "
            + 'effect, and the only way that field ever gets a value.\n\n'
            + '**A failed validation is a 200 with `valid: false`**, not a 4xx. '
            + 'Branch on `valid`.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                connectionId: z.string().optional().openapi({
                    description:
                        "Optional. When present, the verdict is recorded on that "
                        + "connection's `lastTestStatus`. When absent, nothing is "
                        + 'written anywhere.',
                }),
                provider: z.string().openapi({ description: 'Required. Must be in the registry.' }),
                configJson: z.record(z.string(), z.unknown()).optional(),
                secrets: z.record(z.string(), z.unknown()).optional().openapi({
                    description:
                        'Used for the check and NOT stored — this is how a credential '
                        + 'can be tested before it is saved.',
                }),
            })
            .openapi('IntegrationValidateRequest'),
        success: {
            status: 200,
            description: 'The verdict. A failure is `valid: false`, still 200.',
            schema: z
                .object({
                    valid: z.boolean(),
                    error: z.string().optional().openapi({
                        description:
                            "The provider's own message when invalid. Server-authored, "
                            + 'not a code.',
                    }),
                    testedAt: z.string().datetime(),
                })
                .openapi('IntegrationValidateResult'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`PROVIDER_REQUIRED` or `UNKNOWN_PROVIDER`, the latter carrying '
                + '`details.availableProviders`.',
            403: ADMIN_403,
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/integrations',
        operationId: 'disableIntegrationConnection',
        summary: 'Disable a connection',
        description:
            '**It disables; it does not delete.** `isEnabled` goes false and the row '
            + 'keeps its config and its encrypted secret, so this is reversible with '
            + 'a POST and does NOT revoke a credential.\n\n'
            + '**`connectionId` arrives in a BODY**, unlike the SharePoint and Google '
            + 'disconnects on neighbouring paths, which take it as a query parameter '
            + 'and answer 204. Three spellings of one operation; this is the odd one '
            + 'in all three respects — body, 200, and disable-rather-than-remove.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({ connectionId: z.string().openapi({ description: 'Required.' }) })
            .openapi('IntegrationDisableRequest'),
        success: {
            status: 200,
            description: 'Disabled. The row and its secret remain.',
            schema: z.object({ ok: z.literal(true) }).openapi('IntegrationDisabled'),
        },
        extraResponses: codedErrorResponses({
            400: '`CONNECTION_ID_REQUIRED` — no `connectionId` in the body.',
            403: ADMIN_403,
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/integrations/diagnostics',
        operationId: 'getIntegrationDiagnostics',
        summary: 'Recent integration activity',
        description:
            'Three bounded reads for an operator: the ten most recent executions, the '
            + 'ten most recent webhook events, and a 24-hour error count.\n\n'
            + 'The webhook list is the only place a REJECTED delivery becomes '
            + 'visible — the receiver answers the provider and writes an event row, so '
            + 'a signature failure shows up here and nowhere else. Worth reading when '
            + 'an integration looks configured and nothing arrives (#3344).\n\n'
            + '`errorCount24h` counts executions with status `ERROR` in the last 24 '
            + 'hours, which is a wider window than the ten rows above it — the count '
            + 'and the list do not describe the same set.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Recent executions, recent webhook events, and an error count.',
            schema: z
                .object({
                    recentExecutions: z.array(z.unknown()).openapi({
                        description: 'At most 10, newest first by `executedAt`.',
                    }),
                    recentWebhooks: z
                        .array(
                            z.object({
                                id: z.string(),
                                provider: z.string(),
                                eventType: z.string().nullable(),
                                status: z.string().openapi({
                                    description:
                                        '`received`, `processed`, `ignored` or `error` — '
                                        + 'the receiver sets it, and a 200 to the '
                                        + 'provider does not imply `processed`.',
                                }),
                                errorMessage: z.string().nullable(),
                                createdAt: z.string().datetime(),
                                processedAt: z.string().datetime().nullable(),
                            }),
                        )
                        .openapi({ description: 'At most 10, newest first by `createdAt`.' }),
                    errorCount24h: z.number().int(),
                    generatedAt: z.string().datetime(),
                })
                .openapi('IntegrationDiagnostics'),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    // ─── Google ────────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/integrations/google',
        operationId: 'listGoogleConnections',
        summary: "The farm's Google connections",
        description:
            'Separate from the generic connection list because Google has its own '
            + 'OAuth lifecycle — the Drive and Calendar surfaces are wired through '
            + 'these rows rather than through the provider registry.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The Google connections.',
            schema: z.array(z.unknown()).openapi('GoogleConnectionList'),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/integrations/google',
        operationId: 'disconnectGoogle',
        summary: 'Disconnect Google',
        description:
            'Takes `?connectionId=` in the QUERY and answers **204** with no body — '
            + 'the Google and SharePoint disconnects agree on that, and the generic '
            + '`DELETE /admin/integrations` does not.\n\n'
            + 'It is also the only one of the three whose missing-id refusal is '
            + 'CODED: `CONNECTION_ID_REQUIRED`. The other two answer a raw '
            + '`{ error }`.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            connectionId: z.string().openapi({ description: 'Required.' }),
        }),
        success: {
            status: 204,
            description: 'Disconnected. No body.',
        },
        extraResponses: codedErrorResponses({
            400: '`CONNECTION_ID_REQUIRED` — no `connectionId` query parameter.',
            403: ADMIN_403,
            404: 'No such Google connection on this farm.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/integrations/google/callback',
        operationId: 'googleIntegrationCallback',
        summary: 'Google OAuth callback',
        description:
            'Where Google redirects after consent. **Not for a client to call** — a '
            + 'browser landing point, documented because it is a served path.\n\n'
            + '**Public at the Edge, and it has to be.** It authenticates with a '
            + 'server-held single-use token (a `GoogleOAuthState` ROW) rather than a '
            + 'session, so `getToken()` has nothing to read and the Edge would refuse '
            + 'it — which is #2644/#2645, and why '
            + '`cookieless-auth-routes-are-edge-reachable` exists. That is the '
            + 'opposite of the SharePoint callback next door, which is cookie-bound '
            + 'and therefore correctly NOT public.\n\n'
            + 'The state claim is atomic and single-use, and the route re-checks an '
            + 'ACTIVE admin membership before creating anything.\n\n'
            + 'The 4xx and 5xx statuses below come from the shared envelope `op()` '
            + 'puts on every operation; in practice this route redirects.',
        tags: TAGS,
        security: NO_AUTH,
        success: {
            status: 302,
            description: 'Redirects back into the app. No body.',
        },
    });

    // ─── The webhook receiver ──────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/integrations/webhooks/{provider}',
        operationId: 'receiveIntegrationWebhook',
        summary: 'Generic provider webhook receiver',
        description:
            'One endpoint for every provider, dispatched on the `{provider}` path '
            + 'segment. **No session** — public at the Edge and self-authenticating '
            + 'by signature.\n\n'
            + 'Four things about it are load-bearing:\n\n'
            + '· The RAW body is read before any parsing, because that is what the '
            + 'signature covers.\n'
            + '· The tenant is resolved from the stored `IntegrationConnection`, '
            + '**never** from anything the caller sends.\n'
            + '· The signature is verified before anything is stored, so a rejected '
            + 'delivery leaves no row and does not appear in '
            + '`/admin/integrations/diagnostics`. Accepted events are kept 30 days.\n'
            + '· Internal errors are never echoed.\n\n'
            + '**A 200 does not mean processed.** Processing failures answer 200 on '
            + 'purpose, because a non-2xx makes the provider retry and a retry cannot '
            + 'fix a handler bug — so 200 means "authentic and recorded". The '
            + '`status` field in THIS response is what says which: `processed`, '
            + '`ignored` or `error`. Diagnostics shows the same value later, but a '
            + 'caller does not have to go there for it.\n\n'
            + 'A failed signature is a 401, a provider the registry does not know a '
            + '404, a body over 1 MB a 413 and a sender over its budget a 429. **A connection with no stored secret '
            + 'cannot verify anything and so 401s every delivery** — while the admin '
            + 'list shows it as having a secret (#3344).\n\n'
            + 'Unwrapped by `withApiErrorHandling`, so there is no coded envelope '
            + 'here. It takes its own per-IP budget (120 a minute).',
        tags: TAGS,
        security: NO_AUTH,
        params: z.object({
            provider: z.string().openapi({
                description: 'The provider id. Unknown values are a 404.',
            }),
        }),
        success: {
            status: 200,
            description:
                'The event was authentic and recorded. **Not** a claim that it was '
                + 'processed.',
            schema: z
                .object({
                    received: z.literal(true),
                    eventId: z.string().optional().openapi({
                        description:
                            'The persisted `IntegrationWebhookEvent` id, for '
                            + 'correlating with diagnostics.',
                    }),
                    status: z.string().openapi({
                        description:
                            '**THE field to read.** `processed`, `ignored` or `error` — '
                            + 'so a failure is visible here rather than only in '
                            + 'diagnostics, even though the status code is 200 either '
                            + 'way. `received: true` says the signature passed, not '
                            + 'that the handler succeeded.',
                    }),
                })
                .openapi('WebhookReceived'),
        },
        extraResponses: rawErrorResponses({
            400: 'No provider segment. Raw `{ error }`.',
            401:
                'Signature verification failed — a wrong secret, a tampered body, or '
                + 'NO stored secret at all. The three are not distinguishable.',
            404: 'The registry has no such provider.',
            413: 'The body is over 1 MB.',
            429: 'Over the per-IP budget. Carries `Retry-After`.',
            500: 'An unexpected failure. The cause is deliberately not echoed.',
        }),
    });
}
