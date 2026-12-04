/**
 * The last of the tenant surface — the assistant stream, unified search, the
 * soil raster proxies, and the small reads (#3080).
 *
 * Eleven paths, eleven operations. This is the remainder after every coherent
 * domain was taken, so what they share is mostly that each is one operation —
 * but three of them have contracts a client cannot guess, and those are what
 * this file is for.
 *
 * ── THE ASSISTANT IS AN SSE STREAM WITH NINE EVENT TYPES ──
 *
 * `POST /assistant/stream` answers `text/event-stream`, and the event types
 * are a FIELD (`type`) on one union rather than named SSE `event:` lines.
 * That is deliberate and load-bearing for compatibility: an older client
 * reaches its single `onmessage`, does not recognise a value, and ignores it,
 * instead of registering no listener and dropping the frame silently.
 *
 *   `conversation` · `thinking` · `tool_call` · `tool_result` ·
 *   `answer_delta` · `answer` · `refusal` · `halt` · `done`
 *
 * **It streams incrementally, and the route's own header said it did not.**
 * That claim ("one event for the answer, not a token stream") was true when
 * written and was ANSWERED rather than worked around — corrected in this
 * change. The client contract is three parts:
 *
 *   · `answer_delta` may be rendered at once and carries only what is NEW.
 *     Each delta contains only text the CUMULATIVE egress scan has already
 *     cleared, which is what makes streaming safe at all: the releaser is the
 *     single gate and returns nothing while the scan is dirty.
 *   · a delta with **`restarted: true`** means the server ABANDONED what it
 *     sent before — discard the accumulation and begin from that delta. A
 *     client that appends instead will render text the server retracted.
 *   · `answer` is final, and a client **MUST REPLACE** the accumulated deltas
 *     with its `text` rather than appending.
 *
 * **`refusal` and `halt` are different things.** A refusal means the question
 * was not answered and will not be; a halt means an answer IS above it and is
 * incomplete. Both budgets bound the TOOL phase rather than the answer, so
 * when one runs out a final tool-less call still happens — which is why a halt
 * always has an answer to be incomplete about. Do not render a halt as a
 * failure.
 *
 * Five refusal codes (`ASSISTANT_EGRESS_BLOCKED`, `..._HIGH_STAKES_NEEDS_SOURCE`,
 * `..._INPUT_REJECTED`, `..._NO_GROUNDING`, `..._OUT_OF_SCOPE`) and seven halt
 * codes (`..._PARTIAL_DATA`, `..._PROVIDER_UNAVAILABLE`, `..._REQUEST_REJECTED`,
 * `..._SPEND_CEILING`, `..._TIME_BUDGET`, `..._TOOL_BUDGET`,
 * `..._TRUNCATED_RESULT`).
 *
 * **There is no `requirePermission` on it, and that is the narrow choice.** A
 * single route-level permission for an assistant that reads tasks, Дневник,
 * expenses and prices would have to be the UNION of all of theirs — too WIDE,
 * granting through one gate what four gates refuse separately. Enforcement is
 * per TOOL, each reading through the usecase that already guards its subject.
 * `getTenantCtx` enforces membership; the carve-out is recorded in
 * `api-permission-coverage`.
 *
 * A `conversationId` is VERIFIED, never trusted: it is filtered by tenant AND
 * user, so an id belonging to somebody else does not resolve and a NEW
 * conversation silently begins. Refusing would confirm the id exists.
 *
 * And the whole surface 404s when `assistant.enabled` is off, rather than
 * 403ing — an unlaunched feature should not announce itself.
 *
 * ── THE SOIL PROXIES ANSWER 204 FOR EVERY FAILURE, AND NAME IT IN A HEADER ──
 *
 * Both soil paths return a PNG on success and **204 with no body** for any
 * refusal, upstream error, timeout or empty response — because MapLibre reads
 * 204 as "no tile here" and skips, where a 4xx or 5xx would surface as a
 * broken overlay.
 *
 * So the status cannot tell you what happened, and **`X-Soil-Source` is the
 * only thing that can**: `upstream`, `cache`, `fixture`, `out-of-zoom`,
 * `upstream-unreachable`, `upstream-error`, `upstream-empty`. That header
 * exists because "a blank overlay" had no diagnosis — the lesson from #781,
 * where "the code reads the env var" could not distinguish two states.
 *
 * These are same-origin proxies rather than direct upstream use, and the
 * reason is not CORS: pointing the map straight at the upstream made a third
 * party a dependency of the RENDERING path, with no timeout, no fallback and
 * no cache — and put a third-party origin on an E2E test's critical path.
 * There is an 8-second upstream budget here because a soil tile is decoration
 * and is never worth holding a worker for.
 *
 * **There is deliberately NO geographic envelope**, unlike the cadastre proxy,
 * whose upstream is a paid IP-metered licence. This upstream is free, global
 * and CC-BY, so an envelope would silently regress the product rather than
 * bound a cost.
 *
 * ── TWO READS ARE GLOBAL DESPITE SITTING UNDER `/t/{tenantSlug}/` ──
 *
 * `GET /schemes` resolves the tenant context and then DISCARDS it — the slug
 * is an authorization gate and nothing more, because support schemes are a
 * platform catalogue every farm reads. `GET /promotions/{id}/image` is not
 * even tenant-scoped: it takes a session and streams a global catalogue image.
 *
 * So two farms calling `/schemes` with different slugs get the same rows. Do
 * not cache either per tenant expecting different answers.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { ManualPriceSeriesSchema } from '@/app-layer/schemas/market-manual.schemas';

import { op } from './helpers';

const TAGS = ['Tenant reads'];

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm.' }),
});

const SoilTileResponses = {
    204: {
        description:
            '**No tile, and this is the normal failure answer** — a refused zoom, an '
            + 'unreachable or erroring upstream, a timeout, or an empty upstream body all '
            + 'land here with NO body. MapLibre reads it as "nothing here" and skips, '
            + 'where a 4xx or 5xx would render as a broken overlay.\n\n'
            + 'The status cannot tell you which happened — **read `X-Soil-Source`**: '
            + '`out-of-zoom`, `upstream-unreachable`, `upstream-error`, `upstream-empty`.',
        headers: {
            'X-Soil-Source': {
                description:
                    'Why there is no tile. The only diagnosis available, since every cause '
                    + 'shares one status.',
                schema: { type: 'string' },
            },
        },
    },
} as const;

export function registerTenantReadPaths(registry: OpenAPIRegistry): void {
    // ── The assistant ────────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/assistant/stream',
        operationId: 'askAssistant',
        summary: 'Ask «Асистент» — a governed answer stream (SSE)',
        description:
            'Answers `text/event-stream`, NOT JSON. Nine event types arrive as a `type` '
            + 'FIELD on one union rather than named SSE `event:` lines, so an older client '
            + 'reaching its single `onmessage` ignores a value it does not know instead of '
            + 'dropping the frame silently:\n\n'
            + '`conversation`, `thinking`, `tool_call`, `tool_result`, `answer_delta`, '
            + '`answer`, `refusal`, `halt`, `done`.\n\n'
            + '**The incremental contract has three rules.** `answer_delta` carries only '
            + 'what is NEW and may be rendered at once — each delta contains only text the '
            + 'cumulative egress scan has already cleared, which is what makes streaming '
            + 'safe. A delta with `restarted: true` means the server ABANDONED what it '
            + 'sent: discard the accumulation and begin again from that delta. And '
            + '`answer` is final — **replace** the accumulated deltas with its `text`, '
            + 'never append.\n\n'
            + '**`refusal` and `halt` are not the same.** A refusal means the question was '
            + 'not answered and will not be. A halt means an answer IS above it and is '
            + 'incomplete — both budgets bound the TOOL phase rather than the answer, so '
            + 'when one runs out a final tool-less call still happens. Do not render a '
            + 'halt as a failure.\n\n'
            + 'It reads the farm\'s own records through a closed set of tools, each going '
            + 'through the usecase that enforces its own policy — which is why there is no '
            + 'route-level permission: one gate for an assistant spanning tasks, Дневник, '
            + 'expenses and prices would have to be the UNION of theirs, granting through '
            + 'one gate what four refuse separately.\n\n'
            + '`conversationId` is VERIFIED, never trusted: it is filtered by tenant AND '
            + 'user, so somebody else\'s id does not resolve and a NEW conversation begins '
            + 'instead — refusing would confirm the id exists.\n\n'
            + 'A heartbeat keeps the connection open roughly every 25 seconds. An unknown '
            + 'body field is a 400, not a channel. The whole surface **404s** when '
            + '`assistant.enabled` is off, so an unlaunched feature does not announce '
            + 'itself.',
        tags: TAGS,
        params: TenantParams,
        body: z
            .object({
                question: z.string().min(1).max(2000),
                pageContext: z.unknown().optional().openapi({
                    description:
                        'What the operator is looking at, sanitised on arrival. Context, not '
                        + 'instruction.',
                }),
                conversationId: z.string().max(64).optional().openapi({
                    description:
                        'Continue a conversation. Omit to start one — which is what a first '
                        + "question and «Нов разговор» both send. Another user's id silently "
                        + 'starts a new conversation rather than being refused.',
                }),
            })
            .openapi('AssistantAskRequest'),
        success: {
            status: 200,
            description:
                'An SSE stream. Each frame is one JSON object with a `type` field — see '
                + 'the description for the nine types and the delta rules.',
            content: {
                'text/event-stream': z.string().openapi({
                    description:
                        'Newline-delimited `data:` frames. A terminal `done` closes the '
                        + 'stream; a `refusal` or `halt` may precede it.',
                }),
            },
        },
        extraResponses: {
            400: { description: 'A malformed body, or an unknown field (the schema is strict).' },
            404: {
                description:
                    '`assistant.enabled` is off for this deployment. A 404 rather than a '
                    + '403, so an unlaunched surface does not announce itself.',
            },
        },
    });

    // ── Unified search ───────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/search',
        operationId: 'unifiedSearch',
        summary: 'Search across the farm',
        description:
            'One query over several entity kinds, each read through its own usecase so a '
            + 'result a caller may not see is never returned.\n\n'
            + '**An empty or absent `q` is NOT an error** — it defaults to the empty '
            + 'string and returns an empty result set rather than a 400, so a client can '
            + 'bind it straight to an input without debouncing the first keystroke.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            q: z.string().optional().openapi({
                description: 'The query. Absent or empty returns an empty result, not a 400.',
            }),
            limit: z.coerce.number().int().optional().openapi({
                description: 'Bounded server-side; an out-of-range value is clamped.',
            }),
        }),
        success: {
            status: 200,
            description: 'Hits, plus the metadata that says whether you saw everything.',
            schema: z
                .object({
                    hits: z.array(z.unknown()),
                    meta: z.object({
                        query: z.string().openapi({
                            description:
                                'The TRIMMED query actually used — echoed, so a client can tell '
                                + 'what it searched for rather than what it typed.',
                        }),
                        perTypeCounts: z.record(z.string(), z.number().int()).openapi({
                            description: 'Count per hit type AFTER capping, not before.',
                        }),
                        truncated: z.boolean().openapi({
                            description:
                                'True when ANY type hit its per-type cap — the flag behind a '
                                + '"+more" affordance. A client that ignores it presents a '
                                + 'capped result as complete.',
                        }),
                        perTypeLimit: z.number().int().openapi({
                            description: 'The cap that was applied, so the figures are readable.',
                        }),
                    }),
                })
                .openapi('UnifiedSearchResponse'),
        },
    });

    // ── Soil rasters ─────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/soil/wms/{z}/{x}/{y}',
        operationId: 'getSoilTile',
        summary: 'A soil-classification raster tile (XYZ)',
        description:
            'A same-origin, bounded proxy for the upstream soil WMS, re-served as XYZ '
            + 'raster tiles. The map points here rather than at the upstream — not for '
            + 'CORS, but because a third party on the RENDERING path means no timeout, no '
            + 'fallback and no cache, and puts a third-party origin on an E2E test\'s '
            + 'critical path.\n\n'
            + 'Bounded three ways: a zoom ceiling, `x`/`y` validated against the 2^z grid, '
            + 'and an **8-second upstream budget** — a soil tile is decoration and is '
            + 'never worth holding a worker for. Tiles are cached for 7 days and served '
            + '`immutable`, because soil classes do not move.\n\n'
            + '**There is deliberately no geographic envelope**, unlike the cadastre '
            + 'proxy whose upstream is a paid IP-metered licence. This upstream is free, '
            + 'global and CC-BY, so an envelope would silently regress the product rather '
            + 'than bound a cost.\n\n'
            + 'The zoom ceiling is mirrored by the map source\'s `maxzoom`, so the client '
            + 'overzooms an existing tile instead of requesting one that will be refused.',
        tags: TAGS,
        params: TenantParams.extend({
            z: z.string().openapi({ description: 'Zoom. Above the ceiling answers 204.' }),
            x: z.string().openapi({ description: 'Validated against the 2^z grid.' }),
            y: z.string().openapi({ description: 'Validated against the 2^z grid.' }),
        }),
        success: {
            status: 200,
            description: 'A PNG tile.',
            content: { 'image/png': z.string() },
            headers: {
                'X-Soil-Source': {
                    description:
                        'Where this tile came from: `upstream`, `cache`, or `fixture` under '
                        + 'the E2E flag. Worth logging — it separates a warm cache from a '
                        + 'live fetch without timing it.',
                    schema: { type: 'string' },
                },
            },
        },
        extraResponses: {
            ...SoilTileResponses,
            400: {
                description:
                    'Tile coordinates that are not integers. Note a well-formed but '
                    + 'out-of-grid or out-of-zoom tile is a 204, not a 400 — only an '
                    + 'unparseable coordinate is refused.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/soil/legend',
        operationId: 'getSoilLegend',
        summary: 'The soil-classification legend image',
        description:
            'The upstream legend graphic, proxied for the same reason as the tiles. '
            + 'Served `no-store` rather than cached — unlike the tiles, which are '
            + 'immutable for 7 days — because the legend is fetched once per map session '
            + 'and a stale one mislabels every colour on the overlay.\n\n'
            + 'Any upstream problem is a **204 with `X-Soil-Source`**, the same contract '
            + 'as the tiles: the map renders no legend rather than a broken image.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The legend image.',
            content: { 'image/png': z.string() },
        },
        extraResponses: { ...SoilTileResponses },
    });

    // ── Small reads ──────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/schemes',
        operationId: 'listSupportSchemesForTenant',
        summary: 'Support schemes visible to this farm',
        description:
            '**A GLOBAL catalogue read.** The route resolves the tenant context and then '
            + 'DISCARDS it — the slug is an authorization gate and nothing more, because '
            + 'support schemes are a platform catalogue every farm reads. Two farms '
            + 'calling this with different slugs get the same rows, so do not cache it per '
            + 'tenant expecting different answers.\n\n'
            + 'Only APPROVED schemes reach here; a proposal is invisible until a human '
            + 'reviews it on the platform surface. `status` filters by the APPLICATION '
            + 'WINDOW (`announced`, `open`, `closing-soon`, `closed`) computed against '
            + 'now — not by review state, which is `APPROVED` for everything in this list.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            status: z
                .enum(['announced', 'open', 'closing-soon', 'closed'])
                .optional()
                .openapi({
                    description:
                        'The application WINDOW, not the review state. Omit for all of them.',
                }),
        }),
        success: {
            status: 200,
            description: 'Approved schemes, as a bare array.',
            schema: z.array(z.unknown()).openapi({
                description:
                    'The same row shape the platform proposal queue returns — including '
                    + '`status` as the application WINDOW and `source` as provenance.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/equipment',
        operationId: 'listEquipment',
        summary: "The farm's equipment",
        description:
            'Returns the list BARE — a top-level array, not wrapped in a key, which is '
            + 'unusual on this API and the kind of thing a client only discovers at '
            + 'runtime. Membership is the only gate.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The equipment, as a bare array.',
            schema: z.array(z.unknown()),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/users/assignable',
        operationId: 'listAssignableUsers',
        summary: 'People a task can be assigned to',
        description:
            'Deliberately NOT the member list: it is filtered to those who can actually '
            + 'hold a task, so a MECHANISATOR or a reader does not appear as a candidate '
            + 'and an assignment cannot be made that the assignee could never act on.\n\n'
            + 'Returns a bare array. Use this rather than the admin member list to '
            + 'populate an assignee picker.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Assignable people, as a bare array.',
            schema: z.array(z.unknown()),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/ai/automation-suggestions',
        operationId: 'getAutomationSuggestions',
        summary: 'Suggested automation rules for this farm',
        description:
            'Candidate rules derived from what this farm already does. **Suggestions '
            + 'only — nothing here is created until somebody builds the rule**, and a '
            + 'suggestion carries a confidence that is an input to that decision rather '
            + 'than a threshold anything acts on.\n\n'
            + 'Worth knowing the failure this surface has had: it once recommended '
            + 'triggers for models that no longer existed, at high confidence, because the '
            + 'suggestion read a catalogue rather than the schema — so a tenant could '
            + 'build a rule that could never fire. A client should not present a '
            + 'suggestion as a validated recommendation.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Ranked suggestions, and when they were computed.',
            schema: z
                .object({
                    suggestions: z.array(
                        z.object({
                            id: z.string().openapi({
                                description: 'Stable, so a client can dismiss and de-duplicate.',
                            }),
                            rank: z.number().int(),
                            title: z.string(),
                            rationale: z.string().openapi({
                                description: 'Why this was suggested — the part a person judges.',
                            }),
                            triggerEvent: z.string().openapi({
                                description:
                                    'The event the suggested rule would fire on. Verify it still '
                                    + 'exists before offering it: this surface once recommended '
                                    + 'triggers for deleted models at high confidence.',
                            }),
                            actionType: z.string(),
                            confidenceScore: z.number().openapi({
                                description:
                                    '0–1, and it drives the ORDER as well as the bar. An input to '
                                    + 'a human decision, never a threshold to act on.',
                            }),
                        }),
                    ),
                    generatedAt: z.string().datetime().openapi({
                        description:
                            'When this set was computed — an ISO instant, and it is not live: '
                            + 'the suggestions reflect the farm as of this time.',
                    }),
                })
                .openapi('AutomationSuggestions'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/files/{fileName}/verify',
        operationId: 'verifyFileIntegrity',
        summary: "Check a stored file against its recorded hash",
        description:
            'Verifies the bytes in storage against what the record says they should be. '
            + 'Pass `hash` to check against a specific expected value — omit it and the '
            + 'stored hash is used, which answers "has this file changed since we stored '
            + 'it" rather than "is this the file I have".\n\n'
            + 'Like the audit-chain verification, a MISMATCH is reported in the body '
            + 'rather than as an error status: read the result, not the status code.',
        tags: TAGS,
        params: TenantParams.extend({
            fileName: z.string().openapi({ description: 'The stored file.' }),
        }),
        query: z.object({
            hash: z.string().optional().openapi({
                description:
                    'An expected hash to compare against. Omitted means compare with the '
                    + 'recorded one.',
            }),
        }),
        success: {
            status: 200,
            description: 'The result — **including a MISMATCH**. Read `matches`.',
            schema: z
                .object({
                    fileId: z.string(),
                    fileName: z.string(),
                    computedHash: z.string().openapi({
                        description: 'Computed from the bytes in storage right now.',
                    }),
                    matches: z.boolean().nullable().openapi({
                        description:
                            '**THREE states, not two.** `true` matched, `false` did NOT — and '
                            + '`null` means there was nothing to compare against, because no '
                            + 'hash was supplied and none is recorded. A client that treats '
                            + '`null` as falsy reports an intact file as corrupt.',
                    }),
                    fileSize: z.number().int(),
                })
                .openapi('FileIntegrityResult'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/market-prices',
        operationId: 'upsertManualPriceSeries',
        summary: 'Record a price series by hand',
        description:
            'For prices no feed supplies. `admin.manage`-gated, because a price series is '
            + 'read by every operator on the farm and a wrong one misinforms a selling '
            + 'decision.\n\n'
            + 'An upsert: re-posting the same series key REPLACES rather than appending, '
            + 'so a correction is one call and does not leave the mistake behind. Answers '
            + '**201 even when it replaced** an existing series, which is worth noting if '
            + 'you branch on the status.',
        tags: TAGS,
        params: TenantParams,
        body: ManualPriceSeriesSchema,
        success: {
            status: 201,
            description: 'What was written. 201 whether created or replaced.',
            schema: z
                .object({
                    seriesId: z.string(),
                    commodity: z.string(),
                    pointsUpserted: z.number().int().openapi({
                        description: 'Price points written on this call.',
                    }),
                    created: z.boolean().openapi({
                        description:
                            'True when this call CREATED the series rather than adding to one. '
                            + 'The status is 201 either way, so this field is the only way to '
                            + 'tell — worth reading before telling an operator they made '
                            + 'something new.',
                    }),
                })
                .openapi('ManualPriceWriteResult'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/promotions/{id}/image',
        operationId: 'getPromotionImage',
        summary: 'A promotion image',
        description:
            '**NOT tenant-scoped** — it takes a session and streams from the global '
            + 'promotions catalogue, so any signed-in member of any farm can fetch any '
            + 'promotion image by id. That follows from promotions being a platform '
            + 'catalogue rather than a farm\'s own content.\n\n'
            + 'Refused for a SUSPENDED account, like every other session surface.\n\n'
            + 'Streamed as `image/webp` from storage rather than redirected, so the '
            + 'storage URL is never exposed and the bytes pass the download gate on the '
            + 'way out.',
        tags: TAGS,
        params: z.object({
            id: z.string().openapi({ description: 'The promotion.' }),
        }),
        success: {
            status: 200,
            description: 'The image.',
            content: { 'image/webp': z.string() },
        },
        extraResponses: {
            404: { description: 'No such promotion, or it has no image.' },
        },
    });
}
