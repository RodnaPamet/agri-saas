/**
 * The SharePoint integration (#3080).
 *
 * Eleven paths, thirteen operations, across three route trees: one
 * tenant-agnostic OAuth callback, four admin surfaces that configure a
 * connection, and six member surfaces that use one. Five things are contract.
 *
 * ── THE SITE ALLOWLIST IS THE WHOLE ACCESS CONTROL, and it fails CLOSED ──
 *
 * `completeSharePointConnect` creates the connection with
 * `allowedSiteIds: []`, and every read iterates that list — so a freshly
 * consented connection reaches **nothing**. Consent grants the token;
 * `PATCH /admin/integrations/sharepoint/sites` grants the access. An admin who
 * connects and stops has a working credential that can see no documents,
 * which is the right direction for an integration that pulls files into a
 * compliance register.
 *
 * The one exception is `POST .../test`, which probes `/sites/root` when the
 * allowlist is empty — a reachability check, not a data path.
 *
 * ── Every callback outcome is a 302, including the refusals ──
 *
 * `GET /api/integrations/sharepoint/callback` always redirects back to the
 * admin integrations page with the result in the query: `?sp=error`,
 * `?sp=declined`, or success. Five distinct rejection reasons — a consent
 * error from Microsoft, a missing code or state, a missing state cookie, a
 * state mismatch, and a failed re-authorisation — are indistinguishable to a
 * client, by design, because the browser is the only consumer.
 *
 * ── The callback never trusts the URL ──
 *
 * It is a single registered redirect URI for every tenant. The farm and a
 * CSRF nonce ride in an HttpOnly `sp_oauth_state` cookie as
 * `<nonce>.<tenantSlug>`, the `state` query parameter must equal the nonce,
 * and the route then re-authorises through `getTenantCtx` plus
 * `assertCanAdmin` before creating anything. That cookie dependency is why
 * this route is correctly NOT on `PUBLIC_PATH_PREFIXES`, unlike the Google
 * callback next door — Microsoft's top-level redirect carries the session
 * cookie, so the Edge can authenticate it.
 *
 * ── Two permissions over one prefix ──
 *
 * The six member routes under `/integrations/sharepoint/` split:
 * `evidence.upload` for connections, sites, browse, import and sync, and
 * **`admin.manage` for health**. A client that renders the whole screen on one
 * capability check will show an operator a health panel that 403s.
 *
 * ── The member and admin connection reads are deliberately different ──
 *
 * The member read narrows to `{ id, name }`; the admin read returns the full
 * row including `configJson`. That is safe rather than lucky: the OAuth
 * tokens live in a separate `secretEncrypted` column which no response path
 * selects, and `configJson` holds only `aadTenantId` and `allowedSiteIds`.
 * **If a secret is ever added to that config, the admin read starts leaking
 * it** — the narrowing is on the member side, not the admin side.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    SharePointImportSchema,
    SharePointSyncSchema,
    SharePointTestSchema,
    SharePointAllowedSitesSchema,
} from '@/app-layer/schemas/sharepoint.schemas';
import { codedErrorResponses, op, NO_AUTH } from './helpers';

const TAGS = ['Integrations'];

const ADMIN_403 = '`admin.manage` is required.';
const UPLOAD_403 =
    '**`evidence.upload`**, not `admin.manage` — these are the member-facing '
    + 'routes. `health` next door is the exception and needs admin.';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm whose connection this is.' }),
});

const ConnectionQuery = z.object({
    connectionId: z.string().openapi({
        description:
            'Required on every connection-scoped read — omitting it is a 400, not a '
            + 'default connection.',
    }),
});

// ─── Shapes ────────────────────────────────────────────────────────

const AdminConnectionSchema = z
    .object({
        id: z.string(),
        name: z.string(),
        isEnabled: z.boolean(),
        configJson: z
            .object({
                aadTenantId: z.string().openapi({
                    description:
                        "The directory's tenant id. Created EMPTY by the consent flow "
                        + 'and not populated by it.',
                }),
                allowedSiteIds: z.array(z.string()).openapi({
                    description:
                        'The site allowlist — **the integration\'s whole access '
                        + 'control**. Empty reaches nothing. Created empty.',
                }),
            })
            .openapi({
                description:
                    'Non-secret configuration. The OAuth tokens are NOT here — they '
                    + 'live in a separate encrypted column that no response selects.',
            }),
        lastTestedAt: z.string().datetime().nullable(),
        lastTestStatus: z.string().nullable(),
        createdAt: z.string().datetime(),
    })
    .openapi('SharePointAdminConnection', {
        description:
            'The admin view. Bounded at 50 connections, newest first, unpaginated.',
    });

const MemberConnectionSchema = z
    .object({
        id: z.string(),
        name: z.string(),
    })
    .openapi('SharePointConnection', {
        description:
            'The member view — deliberately just these two fields. Everything else '
            + 'on the row is admin-only.',
    });

const SitesAndDrivesSchema = z
    .object({
        sites: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
            description:
                'Only the ALLOWED sites, resolved one Graph call each. An empty array '
                + 'means the allowlist is empty, not that the directory has no sites.',
        }),
        drives: z
            .record(z.string(), z.array(z.object({ id: z.string(), name: z.string() })))
            .openapi({
                description:
                    'Document libraries keyed by site id. A library with no name reads '
                    + 'as `Documents`, which is Graph\'s own default rather than a '
                    + 'placeholder this API invents.',
            }),
    })
    .openapi('SharePointSitesAndDrives');

const BrowsePageSchema = z
    .object({
        items: z
            .array(z.unknown())
            .openapi({
                description:
                    'One page of folder children, as Graph `driveItem` resources '
                    + 'projected for the picker. A folder and a file are told apart by '
                    + 'the Graph fields, not by a kind flag this API adds.',
            }),
        nextPageToken: z.string().optional().openapi({
            description:
                'Pass back as `pageToken`. ABSENT means the last page — not an empty '
                + 'string.',
        }),
    })
    .openapi('SharePointBrowsePage');

const ImportResultSchema = z
    .object({
        imported: z.number().int(),
        failed: z.number().int(),
        evidenceIds: z.array(z.string()).openapi({
            description: 'The evidence rows created, in import order.',
        }),
        errors: z.array(z.unknown()).openapi({
            description:
                'One entry per failed item. **A partial success is still a 201** — '
                + 'read `failed` and this array rather than branching on the status.',
        }),
    })
    .openapi('SharePointImportResult');

const HealthSchema = z
    .object({
        connections: z.array(
            z.object({
                id: z.string(),
                name: z.string(),
                lastTestedAt: z.string().datetime().nullable().openapi({
                    description:
                        'ISO 8601, from `.toISOString()`. `null` until the connection '
                        + 'has been probed at least once.',
                }),
                lastTestStatus: z.string().nullable().openapi({
                    description:
                        "The probe's own status string, not an enum this API owns.",
                }),
            }),
        ),
        executions: z.array(
            z.object({
                id: z.string(),
                automationKey: z.string(),
                status: z.string(),
                triggeredBy: z.string(),
                executedAt: z.string().datetime().openapi({
                    description: 'ISO 8601, from `.toISOString()`. Newest first.',
                }),
                durationMs: z.number().int().nullable(),
            }),
        ).openapi({ description: 'Recent sync runs, for an operator to see whether it is working.' }),
        evidenceCoverage: z
            .object({
                synced: z.number().int(),
                stale: z.number().int(),
                failed: z.number().int(),
                total: z.number().int(),
            })
            .openapi({
                description:
                    'How much of the imported evidence is current. `total` is not '
                    + 'necessarily the sum of the other three.',
            }),
    })
    .openapi('SharePointHealth');

export function registerSharePointPaths(registry: OpenAPIRegistry): void {
    // ─── The OAuth callback ────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/integrations/sharepoint/callback',
        operationId: 'sharePointConsentCallback',
        summary: 'Microsoft consent callback',
        description:
            "Where Microsoft redirects after an admin consents. **Not for a client to "
            + 'call** — it is a browser landing point, listed here because it is a '
            + 'served path and a client may need to know it exists.\n\n'
            + '**Tenant-agnostic**: one registered redirect URI for every farm. The '
            + 'farm and a CSRF nonce ride in an HttpOnly `sp_oauth_state` cookie as '
            + '`<nonce>.<tenantSlug>`, set by `POST /admin/integrations/sharepoint/'
            + 'connect` with a 600-second life. The `state` query parameter must equal '
            + 'the cookie\'s nonce.\n\n'
            + '**It never trusts the URL.** After the state check it re-authorises '
            + 'through `getTenantCtx` plus `assertCanAdmin`, so a replayed or '
            + 'fabricated redirect cannot create a connection. That cookie dependency '
            + 'is also why this route is deliberately NOT on the public-path list: '
            + "Microsoft's top-level redirect carries the session cookie, so the Edge "
            + 'can authenticate it — unlike the Google callback, which authenticates '
            + 'with a server-held single-use token instead and therefore must be '
            + 'public.\n\n'
            + '**Every outcome is a 302 to the admin integrations page**, with the '
            + 'result in the query — success, `?sp=declined` for a refused consent, '
            + 'or `?sp=error`. Five distinct rejections collapse into that one error '
            + 'value (a Microsoft consent error, a missing code or state, a missing '
            + 'state cookie, a state mismatch, a failed re-authorisation), so a '
            + 'client cannot tell them apart. With no usable cookie it redirects to '
            + '`/` instead, because it does not know which farm to return to. The '
            + 'cookie is cleared on every path.\n\n'
            + 'The 4xx and 5xx statuses below come from the shared error envelope '
            + '`op()` declares on every operation; this route answers a redirect in '
            + 'practice. `GET /api/auth/native/start` is documented the same way, for '
            + 'the same reason.',
        tags: TAGS,
        security: NO_AUTH,
        success: {
            status: 302,
            description:
                'Always a redirect, never a body — success and every failure alike. '
                + 'Read the `sp` query parameter on the destination.',
        },
    });

    // ─── Admin: the connection ─────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint/connect',
        operationId: 'startSharePointConnect',
        summary: 'Begin the consent flow',
        description:
            'Mints a CSRF nonce, returns the Microsoft authorize URL, and sets the '
            + 'HttpOnly `sp_oauth_state` cookie the callback requires — '
            + '`<nonce>.<tenantSlug>`, `SameSite=Lax`, `Secure` in production, 600 '
            + 'seconds.\n\n'
            + '**The cookie is the point of this call.** Navigating to the authorize '
            + 'URL without having called this leaves no cookie, and the callback '
            + 'refuses with `missing_state_cookie`. So a client must call this and '
            + 'then redirect the SAME browser, in the same site context — an '
            + 'authorize URL copied to another browser cannot complete.\n\n'
            + 'The redirect URI is derived from the request origin, so it must match '
            + 'what is registered with Microsoft.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The authorize URL, with the state cookie set on the response.',
            schema: z
                .object({
                    authorizeUrl: z.string().openapi({
                        description: 'Send the browser here. Carries the nonce as `state`.',
                    }),
                })
                .openapi('SharePointAuthorizeUrl'),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint',
        operationId: 'listSharePointAdminConnections',
        summary: "The farm's SharePoint connections",
        description:
            'The full rows, newest first, bounded at 50 and unpaginated.\n\n'
            + 'Includes `configJson`. That carries no secret — the OAuth tokens are '
            + 'in a separate encrypted column that no response path selects — but it '
            + 'is the admin view precisely because `allowedSiteIds` and the test '
            + 'history are not a member\'s business.\n\n'
            + 'A connection with an empty `allowedSiteIds` is consented but reaches '
            + 'nothing; that is the state this flow creates, and the sites PATCH is '
            + 'what changes it.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The connections.',
            schema: z.array(AdminConnectionSchema),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint',
        operationId: 'disconnectSharePoint',
        summary: 'Disconnect SharePoint',
        description:
            'Takes `?connectionId=` in the QUERY, not a path segment or a body — '
            + 'omitting it is a 400.\n\n'
            + 'Answers **204 with no body**. Evidence already imported is not removed '
            + 'by this; disconnecting stops future syncs and revokes the stored '
            + 'credential, it does not retract documents from the register.',
        tags: TAGS,
        params: TenantParams,
        query: ConnectionQuery,
        success: {
            status: 204,
            description: 'Disconnected. No body — do not parse the response.',
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` was not supplied.',
            403: ADMIN_403,
            404: 'No such connection on this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint/test',
        operationId: 'testSharePointConnection',
        summary: 'Probe a connection',
        description:
            'The cheapest authenticated call that also proves SharePoint is '
            + 'reachable: it resolves the FIRST allowed site, or `/sites/root` when '
            + 'the allowlist is still empty.\n\n'
            + 'So **a pass does not mean the farm can see anything** — on a fresh '
            + 'connection it proves the token works against the directory root while '
            + 'the allowlist reaches no sites at all. Read the sites list to know '
            + 'what is actually accessible.\n\n'
            + '**A failed probe is a 200 with `ok: false`**, not a 4xx — the call '
            + 'succeeded, the connection did not. Branch on `ok`. The result is also '
            + 'persisted to `lastTestedAt` / `lastTestStatus` on the row.',
        tags: TAGS,
        params: TenantParams,
        body: SharePointTestSchema,
        success: {
            status: 200,
            description: 'The probe result. A failure is `ok: false`, still 200.',
            schema: z
                .object({
                    ok: z.boolean(),
                    message: z.string().openapi({
                        description:
                            'Server-authored English diagnostic, not a translation key '
                            + 'and not a code.',
                    }),
                })
                .openapi('SharePointTestResult'),
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` is missing or empty.',
            403: ADMIN_403,
            404: 'No such connection on this farm.',
        }),
    });

    // ─── Admin: the site allowlist ─────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint/sites',
        operationId: 'listSharePointSitesForAdmin',
        summary: 'Every site the credential can see',
        description:
            'Asks Graph what the consented credential can reach — **not** what the '
            + 'allowlist admits. This is the picker an admin chooses FROM; the '
            + 'member-facing sites read returns only what has been allowed.\n\n'
            + 'The difference between the two is the whole access control, so they '
            + 'are deliberately separate operations rather than one with a flag.',
        tags: TAGS,
        params: TenantParams,
        query: ConnectionQuery,
        success: {
            status: 200,
            description: 'Sites visible to the credential.',
            schema: z.array(
                z
                    .object({
                        id: z.string(),
                        displayName: z.string().optional(),
                        name: z.string().optional(),
                        webUrl: z.string().optional(),
                    })
                    .openapi('SharePointSite', {
                        description:
                            'A Graph `site`. All three name fields are optional — fall '
                            + 'back `displayName` → `name` → `webUrl` → `id`, which is '
                            + 'what the server does when it needs a label.',
                    }),
            ),
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` was not supplied.',
            403: ADMIN_403,
            404: 'No such connection on this farm.',
        }),
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/admin/integrations/sharepoint/sites',
        operationId: 'setSharePointAllowedSites',
        summary: 'Set which sites the farm may read',
        description:
            '**This is the access control for the whole integration.** Every member '
            + 'read iterates the allowlist, so this call decides what the farm can '
            + 'see; consent alone grants nothing.\n\n'
            + 'It REPLACES the list — `siteIds: []` is accepted and revokes all '
            + 'access, which is also the state a freshly consented connection starts '
            + 'in. Capped at 200.\n\n'
            + 'Takes `?connectionId=` in the query AND the body in JSON, so both are '
            + 'required.\n\n'
            + 'Narrowing the list does not retract evidence already imported from a '
            + 'site that is no longer allowed — it stops future reads and syncs.',
        tags: TAGS,
        params: TenantParams,
        query: ConnectionQuery,
        body: SharePointAllowedSitesSchema,
        success: {
            status: 200,
            description: 'The allowlist is stored.',
            schema: z.object({ ok: z.literal(true) }).openapi('SharePointAllowedSitesSet'),
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` was not supplied, or more than 200 site ids were sent.',
            403: ADMIN_403,
            404: 'No such connection on this farm.',
        }),
    });

    // ─── Member: using a connection ────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/connections',
        operationId: 'listSharePointConnectionsForMember',
        summary: 'Connections a member may import from',
        description:
            'Deliberately just `{ id, name }` — the admin read is where the '
            + 'configuration and test history live.\n\n'
            + 'A connection appears here whether or not its allowlist admits '
            + 'anything, so an empty sites read on a listed connection is the normal '
            + 'un-configured state rather than an error.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The connections, id and name only.',
            schema: z.array(MemberConnectionSchema),
        },
        extraResponses: codedErrorResponses({ 403: UPLOAD_403 }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/sites',
        operationId: 'listSharePointSitesForMember',
        summary: 'Allowed sites and their libraries',
        description:
            'Only the ALLOWED sites, each resolved with its own Graph call, plus the '
            + 'document libraries under each. This is the top of the import picker.\n\n'
            + 'An empty `sites` array means the allowlist is empty — not that the '
            + 'directory has none. An admin fixes that with the sites PATCH.\n\n'
            + 'One Graph round trip per allowed site plus one per site for drives, so '
            + 'this read gets slower in proportion to the allowlist.',
        tags: TAGS,
        params: TenantParams,
        query: ConnectionQuery,
        success: {
            status: 200,
            description: 'Allowed sites, with libraries keyed by site id.',
            schema: SitesAndDrivesSchema,
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` was not supplied.',
            403: UPLOAD_403,
            404: 'No such connection on this farm.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/browse',
        operationId: 'browseSharePoint',
        summary: 'One page of a library folder',
        description:
            'Lazy tree expansion for the picker. `connectionId` and `driveId` are '
            + 'both REQUIRED — omitting either is a 400. `itemId` selects a folder '
            + '(absent means the library root) and `pageToken` continues a listing.\n\n'
            + '`nextPageToken` ABSENT means the last page; it is never an empty '
            + 'string.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            connectionId: z.string().openapi({ description: 'Required.' }),
            driveId: z.string().openapi({
                description:
                    'Required — the document library, from the sites read. One '
                    + 'outside the approved sites is a 403 `SHAREPOINT_DRIVE_NOT_ALLOWED`.',
            }),
            itemId: z.string().optional().openapi({
                description: 'The folder to list. Absent lists the library root.',
            }),
            pageToken: z.string().optional().openapi({
                description:
                    'A `nextPageToken` from a previous page of the SAME library. '
                    + 'Anything else is a 400 `SHAREPOINT_CURSOR_INVALID`.',
            }),
        }),
        success: {
            status: 200,
            description: 'One page of children.',
            schema: BrowsePageSchema,
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` or `driveId` was not supplied, or `SHAREPOINT_CURSOR_INVALID`.',
            403: `${UPLOAD_403} Or \`SHAREPOINT_DRIVE_NOT_ALLOWED\`.`,
            404: 'No such connection on this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/import',
        operationId: 'importSharePointItems',
        summary: 'Import chosen items as evidence',
        description:
            'Fetches each item from Graph and files it as evidence on this farm, '
            + 'through the same ingest path as an upload — so the allowlist, the byte '
            + 'sniff, the AV scan and the metadata strip all apply. A file over '
            + '10 MB, or in a library outside the approved sites, fails on its own '
            + 'line in `errors` without being fetched.\n\n'
            + '**Synchronous, at most 20 items.** Unlike the sync below, this does the '
            + 'work in the request, so the connection stays open while each file is '
            + 'fetched and scanned.\n\n'
            + '**A partial failure is still a 201.** `imported`, `failed` and `errors` '
            + 'carry the outcome per item; the status says only that the batch was '
            + 'processed. An empty `items` is refused by the schema, so '
            + '`imported: 0` always means every item failed.',
        tags: TAGS,
        params: TenantParams,
        body: SharePointImportSchema,
        success: {
            status: 201,
            description:
                'The batch was processed. Read `failed` and `errors` — a partial or '
                + 'total failure is also 201.',
            schema: ImportResultSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'No items, an item missing `driveId` or `itemId`, or more than 20 items: '
                + '`SHAREPOINT_TOO_MANY_ITEMS`, params `limit`.',
            403: UPLOAD_403,
            404: 'No such connection on this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/sync',
        operationId: 'syncSharePoint',
        summary: 'Queue a delta sync',
        description:
            'Enqueues a `sharepoint-delta-sync` job marked `triggeredBy: manual` and '
            + 'answers **202** with the job id. Nothing has synced when this returns, '
            + 'and there is no poll route for it — watch the `health` read\'s '
            + '`executions` instead.\n\n'
            + 'The counterpart to `import`: that one does the work synchronously for '
            + 'a chosen set, this one asks the worker to reconcile everything the '
            + 'allowlist admits.\n\n'
            + 'No in-flight guard — calling it twice queues two sweeps.',
        tags: TAGS,
        params: TenantParams,
        body: SharePointSyncSchema,
        success: {
            status: 202,
            description: 'The sweep is queued. Nothing has synced yet.',
            schema: z
                .object({ jobId: z.string().nullable() })
                .openapi('SharePointSyncQueued', {
                    description:
                        '`jobId` is whatever BullMQ assigned, and is nullable because '
                        + 'the queue may not return one.',
                }),
        },
        extraResponses: codedErrorResponses({
            400: '`connectionId` is missing or empty.',
            403: UPLOAD_403,
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/integrations/sharepoint/health',
        operationId: 'getSharePointHealth',
        summary: 'Is the integration working',
        description:
            '**Gated at `admin.manage`, unlike its five siblings under this prefix**, '
            + 'which take `evidence.upload`. A client rendering the whole SharePoint '
            + 'screen on one capability check will show an operator a panel that '
            + '403s.\n\n'
            + 'Three things in one read: each connection with its last test result, '
            + 'the recent sync executions, and how much imported evidence is current. '
            + 'The executions list is the only way to see whether a queued sync '
            + 'finished.\n\n'
            + '`evidenceCoverage.total` is not necessarily `synced + stale + failed`.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Connection state, recent runs, and evidence coverage.',
            schema: HealthSchema,
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });
}
