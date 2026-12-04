/**
 * Per-farm settings, device registration, and the calendar reads (#3080).
 *
 * Eight paths, fourteen operations. What they have in common is that each one
 * is a farm's own state rather than its agronomic data — preferences, a
 * registered phone, a station URL, the sample dataset — and several of them
 * refuse or degrade in ways a client has to read a FIELD to notice.
 *
 * ── THE GLOBAL OUTBOX FLUSH WAS REMOVED FROM THIS SURFACE (#3363) ──
 *
 * `POST /notification-settings/run-job` used to accept
 * `jobType: 'processOutbox'`, which ran deployment-wide: no `tenantId`,
 * through the global client, so RLS did not bind it either. Any one farm's
 * OWNER or ADMIN could send up to 100 OTHER farms' queued notifications at a
 * moment of their choosing and read back counts across every tenant.
 *
 * It is gone, and the reason deleting beat scoping is that it was redundant —
 * `process-outbox` is a registered job on a five-minute schedule, so a manual
 * trigger bought at most five minutes. `jobType: 'processOutbox'` is now an
 * unknown value and answers the 400 below.
 * `tests/guards/outbox-flush-is-not-a-tenant-operation.test.ts` ranges over
 * every tenant route to keep it that way.
 *
 * **What remains is tenant-scoped.** `dailySweep` passes `ctx.tenantId`.
 *
 * ── `PUT /notification-settings` VALIDATES NOTHING (#3364) ──
 *
 * No schema is parsed on that path. Four fields are read off the raw body and
 * spread into a Prisma upsert, so:
 *
 *   · `defaultFromEmail` accepts ANY string and becomes the From address on
 *     every notification this farm sends. A typo is stored with a 200 and
 *     surfaces later as mail that does not arrive — the #1760 shape, where
 *     three Art 16 alerts were stamped as alerted and bounced.
 *   · a wrong TYPE reaches Prisma and raises, so it is a **500 rather than a
 *     400**: a caller who sent the wrong shape is told the server broke.
 *   · `enabled: "false"` is truthy, so a farm trying to switch notifications
 *     OFF switches them on and gets a 200.
 *   · an unknown key is ignored silently — `complianceMailBox` with a capital
 *     B is a 200 and no change.
 *
 * Documented as it behaves. A client should validate before sending, because
 * nothing here will.
 *
 * ── THE PUSH 503 IS PER TRANSPORT, AND THAT IS THE TRAP ──
 *
 * `POST /push-subscriptions` takes a UNION: a web-push subscription or an
 * APNs registration. `503 push_not_configured` is raised only on the WEB
 * branch, because it means VAPID keys are absent — and an iPhone registering
 * a token must not be refused by a check about a key it does not use. Left
 * gating the whole endpoint, that refusal would have looked like a server
 * problem to a client that had done everything right.
 *
 * So a 503 here says "this deployment cannot do WEB push", never "push is
 * off". An APNs registration is accepted whatever the VAPID state.
 *
 * ── TWO CALENDAR READS, AND ONLY ONE TAKES A WINDOW ──
 *
 * `GET /calendar` REQUIRES `from` and `to` — there is no default window, and
 * omitting either is a 400. `GET /calendar/upcoming-count` takes `days`
 * instead (1–60, default 7) and returns a single number. They are not a
 * detail/summary pair over one query: the count is a bell badge and the list
 * is a screen, so a client cannot derive one from the other's parameters.
 *
 * ── SAMPLE DATA IS GATED ON TASK PERMISSIONS, NOT ADMIN ──
 *
 * Reading whether it exists needs `tasks.view`; loading and clearing need
 * `tasks.create`. That is deliberate — the dataset is tasks and farm records,
 * so the permission that governs it is the one that governs them — but it
 * means an EDITOR can load and clear it without being an administrator.
 * `DELETE` removes only the sample rows, not a farm's real work.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { CalendarQuerySchema } from '@/app-layer/schemas/calendar.schemas';
import { MeteobotSchema } from '@/app-layer/schemas/climate.schemas';
import {
    PushRegistrationSchema,
    RemovePushRegistrationSchema,
} from '@/app-layer/schemas/push.schemas';

import { op, rawErrorResponses } from './helpers';

const TAGS = ['Tenant settings'];
const CAL_TAGS = ['Calendar'];

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm.' }),
});

export function registerTenantSettingsPaths(registry: OpenAPIRegistry): void {
    // ── Notification settings ────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/notification-settings',
        operationId: 'getNotificationSettings',
        summary: "The farm's notification settings, and its outbox health",
        description:
            'Returns the settings AND `stats` — the outbox queue state for this farm. The '
            + 'second half is why this is worth calling before diagnosing "we are not '
            + 'getting emails": a healthy configuration with a backed-up queue and a '
            + 'disabled configuration look nothing alike here.\n\n'
            + 'Admin-only (`assertCanAdmin`, raised by the handler).',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Settings plus queue stats.',
            schema: z.object({
                settings: z
                    .object({
                        enabled: z.boolean(),
                        defaultFromName: z.string().nullable(),
                        defaultFromEmail: z.string().nullable(),
                        complianceMailbox: z.string().nullable(),
                    })
                    .openapi('TenantNotificationSettings'),
                stats: z.unknown().openapi({
                    description: "This farm's outbox counts — pending, sent, failed.",
                }),
            }),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/notification-settings',
        operationId: 'updateNotificationSettings',
        summary: "Update the farm's notification settings",
        description:
            '**Nothing on this path is validated (#3364).** No schema is parsed: the four '
            + 'fields below are read off the raw body and spread into the database.\n\n'
            + 'The consequences are worth knowing before you call it:\n\n'
            + '  · `defaultFromEmail` accepts ANY string and becomes the From address on '
            + "every notification this farm sends. A typo is stored with a 200 and shows "
            + 'up later as mail that does not arrive.\n'
            + '  · A wrong TYPE is a **500, not a 400** — it reaches the database and '
            + 'raises there.\n'
            + '  · `enabled: "false"` is TRUTHY, so sending the string switches '
            + 'notifications ON.\n'
            + '  · An unknown key is ignored silently; a misspelled field is a 200 and no '
            + 'change.\n\n'
            + 'Validate before sending. Admin-only.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                enabled: z.boolean().optional().openapi({
                    description: 'Send a BOOLEAN. A string is truthy whatever it says.',
                }),
                defaultFromName: z.string().optional(),
                defaultFromEmail: z.string().optional().openapi({
                    description:
                        'Not checked for being an address. Stored and used as the From '
                        + 'header.',
                }),
                complianceMailbox: z.string().nullable().optional().openapi({
                    description: 'Null clears it. Also unvalidated.',
                }),
            })
            .openapi('UpdateNotificationSettingsRequest'),
        success: {
            status: 200,
            description: 'The stored settings — the same four fields the GET returns.',
            schema: z.object({
                enabled: z.boolean(),
                defaultFromName: z.string().nullable(),
                defaultFromEmail: z.string().nullable(),
                complianceMailbox: z.string().nullable(),
            }),
        },
        extraResponses: {
            500: {
                description:
                    'Includes a wrong FIELD TYPE, which reaches the database and raises '
                    + 'there rather than being refused as a 400 (#3364).',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/notification-settings/run-job',
        operationId: 'runNotificationJob',
        summary: "Run this farm's notification sweep by hand",
        description:
            'One job type: **`dailySweep`**, which runs the evidence-expiry notification '
            + "sweep for THIS farm (`ctx.tenantId` is passed). Anything else is a 400.\n\n"
            + '**`processOutbox` was removed from this route (#3363)** and now falls into '
            + 'that 400. It ran deployment-wide — no tenant, through the global client, so '
            + 'RLS did not bind it — which let any one farm\'s administrator send up to '
            + '100 OTHER farms\' queued notifications and read back cross-tenant counts. '
            + 'It was also redundant: the same job runs on a five-minute schedule, so a '
            + 'manual trigger bought at most five minutes.\n\n'
            + 'Requires OWNER or ADMIN, checked in the route — and the refusal is a RAW '
            + 'body rather than the coded envelope, so there is no `code` to switch on.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                jobType: z.literal('dailySweep').openapi({
                    description:
                        'The only accepted value. `processOutbox` is gone (#3363) and now '
                        + 'answers 400.',
                }),
            })
            .openapi('RunNotificationJobRequest'),
        success: {
            status: 200,
            description: 'The sweep ran. `stats` describes what it did.',
            schema: z.object({
                success: z.literal(true),
                stats: z.unknown(),
                message: z.string(),
            }),
        },
        extraResponses: {
            ...rawErrorResponses({
                400:
                    'An unrecognised `jobType`, which now includes `processOutbox`. A RAW '
                    + '`{ "error": "Invalid job type" }`, not the coded envelope.',
                403:
                    'OWNER or ADMIN is required. A RAW '
                    + '`{ "error": "Forbidden: insufficient permissions" }` — no `code`, so a '
                    + 'client cannot distinguish it from any other refusal except by status.',
            }),
            500: {
                description:
                    'Includes a `null` request body: `body.jobType` on `null` throws rather '
                    + 'than reaching the 400.',
            },
        },
    });

    // ── Personal interests ───────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/me/interests',
        operationId: 'getMyInterests',
        summary: 'The keywords this person follows',
        description:
            "Per USER, not per farm — `me` in the path is literal. It is the caller's own "
            + 'list, so no permission beyond membership applies, and one person\'s '
            + 'keywords are invisible to everybody else including an administrator.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The keywords.',
            schema: z.object({ keywords: z.array(z.string()) }),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/me/interests',
        operationId: 'setMyInterests',
        summary: 'Replace the keywords this person follows',
        description:
            '**A REPLACE, not a merge** — the array you send becomes the whole list, and '
            + 'an empty array clears it. There is no add or remove operation, so a client '
            + 'must read, modify and write the full set.\n\n'
            + 'Returns the stored list, which is the value to render: it is normalised, so '
            + 'what comes back may not be byte-identical to what went in.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                keywords: z.array(z.string()).openapi({
                    description: 'The COMPLETE list. Empty clears.',
                }),
            })
            .openapi('SetInterestsRequest'),
        success: {
            status: 200,
            description: 'The stored keywords, normalised.',
            schema: z.object({ keywords: z.array(z.string()) }),
        },
    });

    // ── Device registration ──────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/push-subscriptions',
        operationId: 'registerPushDevice',
        summary: 'Register this device for push',
        description:
            'Takes EITHER a web-push subscription or an APNs registration — one endpoint, '
            + 'two transports, discriminated by the body.\n\n'
            + '**The 503 is per TRANSPORT and that is the trap.** '
            + '`503 push_not_configured` means this deployment has no VAPID keys, so it is '
            + 'raised on the WEB branch only. An APNs registration is accepted whatever '
            + 'the VAPID state — an iPhone must not be refused by a check about a key it '
            + 'does not use, and that refusal would have looked like a server fault to a '
            + 'client that had done everything right. So a 503 here says "no WEB push '
            + 'here", never "push is off".\n\n'
            + 'Self-service — any member registers their own device, and 201 carries the '
            + 'subscription id. Re-registering the same device updates rather than '
            + 'duplicating.',
        tags: TAGS,
        params: TenantParams,
        body: PushRegistrationSchema,
        success: {
            status: 201,
            description: 'Registered.',
            schema: z.object({ id: z.string() }),
        },
        extraResponses: {
            ...rawErrorResponses({
                503:
                    '`push_not_configured` — VAPID keys are absent, so WEB push is '
                    + 'unavailable. **Not raised for an APNs body.** A RAW '
                    + '`{ "error": "push_not_configured" }`, not the coded envelope.',
            }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/push-subscriptions',
        operationId: 'unregisterPushDevice',
        summary: 'Unregister this device',
        description:
            'Mirrors the POST: either an endpoint (web) or a device token (APNs), in the '
            + 'BODY rather than as a query parameter — a device token in a URL would reach '
            + 'access logs, and on iOS the full URL including the query string is written '
            + 'to the device log unsuppressably.\n\n'
            + 'Answers `{ ok: true }` whether or not a row was removed, so it is '
            + 'idempotent and says nothing about whether the device was registered.',
        tags: TAGS,
        params: TenantParams,
        body: RemovePushRegistrationSchema,
        success: {
            status: 200,
            description: 'Removed, or was not there. Indistinguishable.',
            schema: z.object({ ok: z.literal(true) }),
        },
    });

    // ── Climate station ──────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/climate/meteobot',
        operationId: 'getMeteobotStation',
        summary: "The farm's Meteobot station URL",
        description:
            'A single configured URL, or null when none is set. The farm supplies its own '
            + 'station; this API stores the address and does not fetch it on this path.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The configured URL, or null.',
            schema: z.object({ meteobotStationUrl: z.string().nullable() }),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/climate/meteobot',
        operationId: 'setMeteobotStation',
        summary: "Set or clear the farm's Meteobot station URL",
        description:
            '**An empty string CLEARS it** — the handler maps a falsy value to null, so '
            + 'sending `""` is how a client removes the station rather than an error.\n\n'
            + 'The URL is schema-checked, which matters because the server will later '
            + 'fetch it: a scheme pin is not an SSRF guard on its own, so the fetch path '
            + 'applies the host policy separately.',
        tags: TAGS,
        params: TenantParams,
        body: MeteobotSchema,
        success: {
            status: 200,
            description: 'The stored module settings row.',
            schema: z
                .object({ id: z.string(), meteobotStationUrl: z.string().nullable() })
                .passthrough()
                .openapi('MeteobotStationSettings'),
        },
        extraResponses: {
            400: {
                description:
                    '**The URL must be an https link on a `meteobot.com` domain** — '
                    + 'anything else is refused here. That allowlist is NOT in the request '
                    + 'schema but in the usecase, because the server later FETCHES this URL '
                    + 'and a scheme pin alone is not an SSRF guard. A value the schema '
                    + 'accepts can still be refused at this step.',
            },
        },
    });

    // ── Sample data ──────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/sample-data',
        operationId: 'hasSampleData',
        summary: 'Does this farm have the sample dataset loaded?',
        description:
            'One boolean, so a client can offer "load" or "clear" rather than guessing. '
            + 'Gated on `tasks.view` — the dataset is tasks and farm records, so the '
            + 'permission that governs it is the one that governs them.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Whether sample rows are present.',
            schema: z.object({ hasSampleData: z.boolean() }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/sample-data',
        operationId: 'loadSampleData',
        summary: 'Load the sample dataset into this farm',
        description:
            'Writes example tasks and records so a new farm has something to look at. '
            + 'Gated on `tasks.create`, **not** on an admin permission — so an EDITOR can '
            + 'load it without being an administrator, which follows from the dataset '
            + 'being tasks.\n\n'
            + 'Loading twice is not a no-op in general: check the GET first.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Whether anything was created.',
            schema: z.object({
                created: z.boolean().openapi({
                    description:
                        '`false` means the dataset was already present and nothing was '
                        + 'written — so this is idempotent after all, and the GET is a '
                        + 'courtesy rather than a requirement.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/sample-data',
        operationId: 'clearSampleData',
        summary: 'Remove the sample dataset',
        description:
            '**Removes only the SAMPLE rows**, never a farm\'s real work — which is what '
            + 'makes it safe to offer beside the loader rather than behind a '
            + 'confirmation. Gated on `tasks.create`, like loading.\n\n'
            + 'Answers a summary of what went, so a client can report it rather than '
            + 'claiming success blindly.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'How many sample rows went.',
            schema: z.object({
                cleared: z.number().int().openapi({
                    description:
                        'Rows removed. `0` means there was nothing to clear, not a failure.',
                }),
            }),
        },
    });

    // ── Calendar reads ───────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/calendar',
        operationId: 'getCalendarEvents',
        summary: 'Events in a window',
        description:
            '**`from` and `to` are REQUIRED** — there is no default window, and omitting '
            + 'either is a 400. That is deliberate for a calendar: a default would quietly '
            + 'decide which period an operator is looking at.\n\n'
            + 'Both the global agriculture catalogue and this farm\'s own deadlines appear '
            + 'here, so a row may belong to every farm rather than to this one.\n\n'
            + '`types` and `categories` narrow the result and accept repeated values.',
        tags: CAL_TAGS,
        params: TenantParams,
        query: CalendarQuerySchema,
        success: {
            status: 200,
            description: 'The events, with counts and the echoed range.',
            schema: z
                .object({
                    events: z.array(z.unknown()),
                    counts: z.object({
                        total: z.number().int(),
                        byCategory: z.record(z.string(), z.number().int()),
                        byStatus: z.record(z.string(), z.number().int()),
                    }),
                    range: z.object({ from: z.string(), to: z.string() }).openapi({
                        description: 'The window that applied — echoed, so it is checkable.',
                    }),
                    truncated: z.boolean().openapi({
                        description:
                            '**True when AT LEAST ONE source hit its per-source cap.** A '
                            + 'truncated response still contains every source\'s first page in '
                            + 'a stable date-ordered set — never an arbitrary slice — so a '
                            + 'client should say "this schedule is partial" rather than render '
                            + 'it as complete. Detected with a `limit + 1` read rather than a '
                            + 'second COUNT.',
                    }),
                })
                .openapi('CalendarResponse'),
        },
        extraResponses: {
            400: {
                description:
                    'A missing or unparseable `from`/`to`, or an unknown `type` or '
                    + '`category`.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/calendar/upcoming-count',
        operationId: 'getUpcomingDeadlineCount',
        summary: 'How many deadlines fall in the next N days',
        description:
            'One number, for a badge. **It takes `days` rather than a window**, so it is '
            + 'not the same query as `GET /calendar` with a narrower range — a client '
            + 'cannot derive one from the other\'s parameters.\n\n'
            + '`days` is 1–60 and defaults to 7; outside that range is a 400 rather than a '
            + 'clamp, so a caller asking for a year is told rather than quietly given a '
            + 'week.',
        tags: CAL_TAGS,
        params: TenantParams,
        query: z.object({
            days: z.coerce.number().int().min(1).max(60).optional().openapi({
                description: 'Forward window. Defaults to 7. Outside 1–60 is a 400.',
            }),
        }),
        success: {
            status: 200,
            description: 'The count.',
            schema: z.object({ count: z.number().int() }),
        },
        extraResponses: {
            400: { description: 'A `days` outside 1–60, or not an integer.' },
        },
    });
}
