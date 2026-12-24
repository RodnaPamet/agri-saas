/**
 * The PLATFORM-KEY review surface — the global catalogues, the AI-extraction
 * review queues, and the moderation clock (#3080).
 *
 * Eleven paths, twelve operations, one trust model: `X-Platform-Admin-Key` on
 * every single one, verified by stripping comments first — the
 * `requirePermission` that appears in nine of these files is the sentence
 * saying they do NOT use it.
 *
 * ── THESE ARE THE ROUTES THAT MAKE SOMETHING TRUE FOR EVERY FARM ──
 *
 * `AgriEvent`, `SupportScheme` and `NewsDerivedEvent` carry no `tenantId`:
 * every tenant reads the same rows. That is the whole reason the writes live
 * outside `/api/t/{tenantSlug}/**` — a tenant-facing write would let one farm
 * edit what every other farm sees. So a mistake here is not a tenant's
 * problem, it is everyone's.
 *
 * **Nothing is auto-promoted anywhere on this surface.** Three queues
 * (`PROPOSED` support schemes, `PROPOSED` news-derived events, `PENDING` farm
 * claims) and in each case a human decision is the only transition out. The
 * support-scheme route states the stake plainly: a farmer who misses a real
 * ДФЗ application window because an AI-extracted date was three days off
 * suffers direct financial harm, and the Zod bounds, the verbatim-excerpt
 * check and the confidence threshold only reduce how much a reviewer has to
 * reject.
 *
 * So `confidence` on these rows is an input to a human's judgement, never a
 * threshold anything acts on by itself. Do not build a client that
 * auto-approves above a number.
 *
 * ── `reviewedBy` IS NO LONGER CALLER-CONTROLLED (#3358) ──
 *
 * It was, three different ways, and the history is worth keeping because the
 * middle one was invisible:
 *
 *   | route | it used to come from |
 *   |---|---|
 *   | farm-claim verify / dispute | the request BODY — openly caller-supplied |
 *   | support-scheme review | the `x-request-id` HEADER, else `'platform-admin'` |
 *   | news-derived-event approve / reject | the same header, via a second copy of one interface |
 *   | the session-gated twins under `/api/t/{slug}/admin/` | `ctx.userId`, unprefixed |
 *
 * The header one was the trap: it reads as a server-generated correlation id
 * and is not — `src/middleware.ts` PRESERVES a client-supplied `x-request-id`
 * and only generates one when absent. So the field recording who approved an
 * AI-extracted application date could be any string the caller sent.
 *
 * All five now go through `moderatorRefFor`, so the value is self-describing
 * to a reader who has only the column: `platform-key:<generation>` where a key
 * authorised it, `user:<id>` where a session did. **It still names no person
 * for a keyed review** — there is one shared key, so the honest record is
 * which generation of it was used, and #2735 owns the credential model that
 * would change that. The difference is that it is now honest about its limit
 * rather than wrong about its meaning.
 *
 * ── A WRITE WHOSE EVIDENCE IS SUPPLIED CANNOT HAVE A ONE-CLICK CONTROL ──
 *
 * `POST .../farm-claims/{claimId}/verify` takes an `eik` — the number the
 * reviewer found in the commercial register, NEVER read from the claim row,
 * because the row stores a blind index. The reviewer looks the farm up
 * independently and types what they find, and that input shape is the single
 * thing preventing a claim from being promoted without the lookup.
 *
 * **The refusal is deliberately no harder than the approval.** `dispute` takes
 * no `eik` at all, because a console wiring only `verify` makes approving a
 * field and a button while refusing needs a terminal — an asymmetry that
 * nudges a reviewer toward approval. It does require a `reason`, because a
 * reviewer's verdict and the automatic `DISPUTED_COLLISION` both leave the row
 * `DISPUTED` and nothing else would say which happened.
 *
 * ── ONE POST, SEVEN OUTCOMES, SIX STATUSES ──
 *
 * `verify` maps its usecase's outcome code onto HTTP rather than answering 200
 * for everything:
 *
 *   | outcome | status |
 *   |---|---|
 *   | `VERIFIED`, `ALREADY_VERIFIED` | 200 |
 *   | `EIK_INVALID` | 400 |
 *   | `NOT_FOUND` | 404 |
 *   | `DISPUTED_COLLISION`, `ALREADY_DISPUTED` | 409 |
 *   | `EIK_MISMATCH` | 422 |
 *
 * `422` versus `400` is the distinction worth keeping: an `EIK_INVALID` is a
 * malformed number the caller can fix by retyping, while an `EIK_MISMATCH` is
 * a well-formed number that disagrees with the claim — a finding, not a typo.
 *
 * **An outcome the map does not know is a 500**, carrying
 * `{ error: 'unclassified_outcome', result }`. That is deliberate fail-loud:
 * defaulting an unrecognised outcome to 200 would report a decision that may
 * not have been made. If you add an outcome to the usecase, add its status in
 * the same diff — the 500 is the thing that will tell you that you did not.
 *
 * `dispute` has its own three-entry map, and `ALREADY_VERIFIED` is a **409
 * there**: a verified claim is not disputable through the queue, because
 * unwinding one must also unwind `FarmProfile.eik` and whatever has been filed
 * from it. That is an operator action, not a queue button.
 *
 * ── AN INVALID `windowDays` IS A 200 WITH A FLAG, NOT A 400 ──
 *
 * `GET /api/admin/moderation/metrics` accepts a window and answers with
 * `windowDefaulted`, and the three states are not two:
 *
 *   · parameter absent  → the default window, `windowDefaulted: FALSE`
 *   · parameter invalid → the default window, `windowDefaulted: TRUE`
 *   · parameter valid   → that window, `windowDefaulted: false`
 *
 * So `false` means "this is the window that applies", whether or not you asked
 * for one — a reader who passed nothing cannot misread the result as a
 * refusal — and `true` means "what you asked for was rejected". A client that
 * treats an invalid window as an error will never see the figures; one that
 * ignores the flag will report a window nobody chose.
 *
 * ── THE MODERATION CLOCKS MEASURE TWO DIFFERENT DUTIES ──
 *
 * `decision` is `createdAt` → the first `ModerationAction`: how fast we
 * DECIDE. `answer` is `createdAt` → the first delivered statement: the Art 17
 * duty to tell the AFFECTED person why (not the reporter, #3848). Neither subsumes the other and both are reported
 * with their own denominator.
 *
 * **`n: 0` means the figures say nothing**, and `medianSeconds` is then NULL
 * rather than 0 — guarded on the denominator rather than the value, because a
 * future change that made the percentile return 0 for an empty set would
 * publish a flattering lie. Read `n` before reading a median.
 *
 * `undelivered` is the one that is a breach rather than a backlog: a statement
 * queued and never sent means the decision was made, the queue looks worked,
 * and the recipient was never told.
 *
 * ── THE CATALOGUE WRITES RETURN ALMOST NOTHING, ON PURPOSE ──
 *
 * `POST`/`PATCH /api/admin/agri-events` answer `{ id }` and the DELETE answers
 * 204 with no body. A client that needs the row reads it back through the
 * tenant-facing calendar, which is where the projection with every consumer's
 * fields lives. The write path deliberately does not become a second
 * projection that can disagree with it.
 *
 * The `AgriEvent` catalogue is entered BY HAND (owner ruling 2026-12-20). This
 * POST is the keyed door, for scripts; the owner console's session door is
 * described in `agri-events-admin.paths.ts` (#3078). P9.4's `EVENT` channel
 * card is dormant exactly while neither door has put an upcoming event in.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    CreateAgriEventSchema,
    UpdateAgriEventSchema,
} from '@/app-layer/schemas/agri-event.schemas';
import { ReviewSupportSchemeSchema } from '@/app-layer/schemas/support-scheme.schemas';

import { op } from './helpers';
import { ReopenFarmClaimSchema, VerifyFarmClaimSchema } from '@/app-layer/schemas/farm-claim.schemas';

const TAGS = ['Platform review'];

const PLATFORM_KEY = [{ platformAdminKey: [] }];

const GATE_REFUSALS = {
    401: {
        description:
            'A key was supplied and did not match. RAW `{ "error": "Unauthorized" }`, not '
            + 'the coded envelope — the gate returns before the error handler shapes '
            + 'anything.',
    },
    503: {
        description:
            '`PLATFORM_ADMIN_API_KEY` is UNSET, so the endpoint is unavailable. **Not an '
            + 'authentication failure** — an operator has to set the variable.',
    },
} as const;

const HandlingClock = z
    .object({
        n: z.number().int().openapi({
            description:
                'Notices in the window that reached this stage. **Read this first: `0` '
                + 'means the figures below say nothing.**',
        }),
        medianSeconds: z.number().nullable().openapi({
            description:
                'NULL when `n` is 0, and NEVER 0 — guarded on the denominator rather than '
                + 'the value, because a percentile returning 0 for an empty set would '
                + 'publish a flattering lie.',
        }),
        p90Seconds: z.number().nullable(),
        withinTarget: z.number().int().openapi({
            description: 'How many of the `n` landed inside the 24-hour target.',
        }),
    })
    .openapi('ModerationHandlingClock');

const NewsDerivedEvent = z
    .object({
        id: z.string(),
        title: z.string(),
        kind: z.enum(['subsidy-deadline', 'regulation-effective']),
        eventDate: z.string().datetime().openapi({
            description:
                'When the event falls. A full ISO INSTANT, not a day — the extractor\'s '
                + 'precision is the day, so the time component carries no information and '
                + 'must not be read as one. The guard that requires a declared format did '
                + 'not flag this field (its pattern looks for `*At`), so it is declared '
                + 'here on the same reasoning rather than because it was demanded.',
        }),
        confidence: z.number().openapi({
            description:
                "The extractor's confidence. An input to a human's judgement — nothing "
                + 'promotes a row on it, and a client must not either.',
        }),
        sourceExcerpt: z.string().openapi({
            description:
                'The verbatim passage the date was read from. This is what makes the '
                + 'review possible: a reviewer checks the excerpt against the claim rather '
                + 'than trusting the extraction.',
        }),
        sourceNewsItemId: z.string(),
        sourceUrl: z.string(),
        sourceTitle: z.string(),
        status: z.enum(['PROPOSED', 'APPROVED', 'REJECTED']),
        reviewedAt: z.string().datetime().nullable(),
        reviewedBy: z.string().nullable().openapi({
            description:
                'WHO decided, prefixed so it is self-describing: `platform-key:<generation>` '
                + 'where a key authorised it, `user:<id>` where a session did. It still names no '
                + 'PERSON for a keyed review — one shared key, so the honest record is which '
                + 'generation of it was used (#2735 owns the credential model that would change '
                + 'that). Caller-asserted until #3358.',
            example: 'platform-key:current',
        }),
        createdAt: z.string().datetime(),
    })
    .openapi('NewsDerivedEvent');

export function registerPlatformReviewPaths(registry: OpenAPIRegistry): void {
    // ── Global events catalogue ──────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/admin/agri-events',
        operationId: 'createAgriEvent',
        summary: 'Add an event to the GLOBAL agriculture calendar',
        description:
            '`AgriEvent` has no `tenantId` — every farm reads the same rows — so this write '
            + 'lives outside the tenant tree deliberately: a tenant-facing write would let '
            + 'one farm edit what every other farm sees.\n\n'
            + 'An unknown `category` is refused at the boundary rather than silently '
            + 'falling into a default bucket.\n\n'
            + 'Answers `{ id }` only. The row is read back through the tenant-facing '
            + 'calendar, which owns the projection every consumer uses — this write path '
            + 'deliberately does not become a second one that can disagree with it.\n\n'
            + 'This is the KEYED door, for scripts; a person uses the owner console, whose '
            + 'session door is `POST /api/t/{tenantSlug}/admin/agri-events` (#3078). Both '
            + 'write through one usecase. The actor logged is the key GENERATION '
            + '(`platform-key:<generation>`), never a header.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: CreateAgriEventSchema,
        success: {
            status: 201,
            description: 'Created. The id only.',
            schema: z.object({ id: z.string() }),
        },
        extraResponses: {
            400: { description: 'A malformed body, or an unknown `category`.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/admin/agri-events/{id}',
        operationId: 'updateAgriEvent',
        summary: 'Edit a global calendar event',
        description:
            'Every field optional — send only what changes. Answers `{ id }`, for the '
            + 'reason the create does.\n\n'
            + 'Remember the blast radius: this row is visible to every farm, so a wrong '
            + 'date here is wrong for all of them at once.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ id: z.string().openapi({ description: 'The event.' }) }),
        body: UpdateAgriEventSchema,
        success: {
            status: 200,
            description: 'Updated.',
            schema: z.object({ id: z.string() }),
        },
        extraResponses: {
            400: { description: 'A malformed body or an unknown `category`.' },
            404: { description: 'No such event.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/admin/agri-events/{id}',
        operationId: 'deleteAgriEvent',
        summary: 'Remove a global calendar event',
        description:
            'A real delete, and it removes the event for every farm. Answers **204 with no '
            + 'body** — unlike its POST and PATCH siblings, which answer an id.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ id: z.string() }),
        success: { status: 204, description: 'Deleted. No body.' },
        extraResponses: {
            404: { description: 'No such event.' },
            ...GATE_REFUSALS,
        },
    });

    // ── Farm-identity claims ─────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/farm-claims',
        operationId: 'listFarmClaimsAsPlatformAdmin',
        summary: 'The farm-identity claim queue',
        description:
            'The keyed door onto the review queue. A session-gated twin exists under '
            + '`/api/t/{tenantSlug}/admin/farm-claims` and serves the console — a browser '
            + 'holds no platform key, and shipping one into the bundle would inline a '
            + 'platform credential.\n\n'
            + 'Keyset-paginated on `before`; `limit` is capped at 200. The rows are the '
            + 'twin\'s: see `FarmIdentityClaimForReview`. Filter with '
            + '`status` to inspect history rather than the pending inbox.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            status: z.enum(['PENDING', 'VERIFIED', 'DISPUTED']).optional().openapi({
                description:
                    'Omit for everything. Note `REJECTED` is NOT accepted — that status is '
                    + 'reserved and unreachable, so offering it would imply a state nothing '
                    + 'writes.',
            }),
            before: z.string().optional().openapi({ description: 'Keyset cursor.' }),
            limit: z.coerce.number().int().optional().openapi({
                description: 'Capped at 200.',
            }),
        }),
        success: {
            status: 200,
            description: 'A page of claims.',
            schema: z.object({ claims: z.array(z.unknown()) }),
        },
        extraResponses: {
            400: {
                description:
                    'An invalid `status` or `before`. Raw `{ "error": "invalid_request" }`.',
            },
            429: { description: 'Rate limited.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/farm-claims/{claimId}/verify',
        operationId: 'verifyFarmClaimAsPlatformAdmin',
        summary: 'Verify a farm-identity claim against the register or a document',
        description:
            'Send `eik` for a claim of `kind: EIK`, or `urn` with `documentSeen` for a claim '
            + 'of `kind: URN`, whose number comes from a document because there is no '
            + 'register of УРН numbers.\n\n'
            + '**`eik` is the number the reviewer found in the commercial register, and is '
            + 'never read from the claim row** — the row stores a blind index. The reviewer '
            + 'looks the farm up independently and types what they find, and that input '
            + 'shape is the single thing preventing a claim from being promoted without '
            + 'the lookup. A one-click approve control is therefore not coherent here.\n\n'
            + '**Every outcome has a status** — the operation does not answer 200 for '
            + 'everything:\n\n'
            + '  · `VERIFIED` / `ALREADY_VERIFIED` → 200\n'
            + '  · `EIK_INVALID` / `URN_INVALID` / `URN_LOOKS_LIKE_EGN` → 400 — not a number '
            + 'of that kind; retype it\n'
            + '  · `NOT_FOUND` → 404\n'
            + '  · `DISPUTED_COLLISION` / `ALREADY_DISPUTED` → 409\n'
            + '  · `EIK_MISMATCH` / `URN_MISMATCH` → 422 — a WELL-FORMED number that '
            + 'disagrees with the claim. A finding, not a typo, which is why it is not a 400.\n'
            + '  · `WRONG_NUMBER_KIND` → 422 — an ЕИК for a УРН claim, or the other way round\n\n'
            + 'An outcome the map does not know answers **500** with '
            + '`{ error: "unclassified_outcome", result }`: defaulting an unrecognised '
            + 'outcome to 200 would report a decision that may not have been made. Add an '
            + 'outcome to the usecase and you must add its status in the same diff.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ claimId: z.string() }),
        body: VerifyFarmClaimSchema.openapi('VerifyFarmClaimRequest', {
            description:
                'Exactly one of `eik` and `urn`; `documentSeen` is required with `urn`. '
                + 'Malformed is a 400; well-formed-but-different is a 422.',
        }),
        success: {
            status: 200,
            description:
                'The outcome. `result` distinguishes `VERIFIED` from `ALREADY_VERIFIED` — '
                + 'both are 200, and only the body says which.',
            schema: z.object({ result: z.string() }).passthrough(),
        },
        extraResponses: {
            400: { description: '`EIK_INVALID`, `URN_INVALID`, `URN_LOOKS_LIKE_EGN`, or a malformed body.' },
            404: { description: '`NOT_FOUND`.' },
            409: { description: '`DISPUTED_COLLISION` or `ALREADY_DISPUTED`.' },
            422: {
                description:
                    '`EIK_MISMATCH` or `URN_MISMATCH` — the supplied number is well formed and '
                    + 'does not match the claim; or `WRONG_NUMBER_KIND`.',
            },
            500: {
                description:
                    '`unclassified_outcome` — the usecase returned a result this route has '
                    + 'no status for. Fail-loud by design.',
            },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/farm-claims/{claimId}/dispute',
        operationId: 'disputeFarmClaimAsPlatformAdmin',
        summary: 'Refuse a farm-identity claim',
        description:
            '**Takes no `eik`, deliberately.** The refusal must be no harder than the '
            + 'approval: a console wiring only `verify` makes approving a field and a '
            + 'button while refusing needs a terminal, and that asymmetry nudges a reviewer '
            + 'toward approval.\n\n'
            + 'It does require a `reason`, because a reviewer\'s verdict and the automatic '
            + '`DISPUTED_COLLISION` both leave the row `DISPUTED` and nothing else would '
            + 'say which happened.\n\n'
            + '**`ALREADY_VERIFIED` is a 409 here**, not a success: a verified claim is not '
            + 'disputable through the queue, because unwinding one must also unwind '
            + '`FarmProfile.eik` and whatever has been filed from it. That is an operator '
            + 'action, not a queue button. A verified УРН is taken back with `reopen`.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ claimId: z.string() }),
        body: z
            .object({
                reason: z.string().max(500).openapi({
                    description:
                        'Required — it is what separates a reviewer\'s refusal from an '
                        + 'automatic collision.',
                }),
            })
            .openapi('DisputeFarmClaimRequest'),
        success: {
            status: 200,
            description: 'Disputed.',
            schema: z.object({ result: z.string() }).passthrough(),
        },
        extraResponses: {
            400: { description: 'A malformed body, or `REASON_LOOKS_LIKE_EGN` — the reason holds a personal identity number; nothing was recorded.' },
            404: { description: '`NOT_FOUND`.' },
            409: {
                description:
                    '`ALREADY_VERIFIED` — unwinding a verified claim is an operator action.',
            },
            500: { description: '`unclassified_outcome`, as on the verify.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/farm-claims/{claimId}/reopen',
        operationId: 'reopenFarmClaimAsPlatformAdmin',
        summary: 'Put a DISPUTED farm-identity claim, or a VERIFIED УРН, back in the queue',
        description:
            'DISPUTED goes back to PENDING (`REOPENED`). Nothing is verified by it, and the farm is '
            + 'not notified. A VERIFIED claim of `kind: URN` goes back too (`WITHDRAWN`): the number '
            + 'leaves the farm profile and the owners are told. `reason` is required and stays in '
            + 'the audit trail.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ claimId: z.string() }),
        body: ReopenFarmClaimSchema.openapi('ReopenFarmClaimAsPlatformAdminRequest'),
        success: {
            status: 200,
            description: '`REOPENED` or `WITHDRAWN`.',
            schema: z.object({ result: z.enum(['REOPENED', 'WITHDRAWN']) }),
        },
        extraResponses: {
            400: { description: 'A malformed body, raw `{ "error": "invalid_request" }`; or `REASON_LOOKS_LIKE_EGN`, and nothing was recorded.' },
            404: { description: '`NOT_FOUND`.' },
            409: { description: '`NOT_DISPUTED` — the claim is PENDING, or a VERIFIED ЕИК.' },
            ...GATE_REFUSALS,
        },
    });

    // ── AI-extracted events ──────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/news-derived-events',
        operationId: 'listNewsDerivedEvents',
        summary: 'The AI-extracted events review queue',
        description:
            '**Defaults to `PROPOSED`** — the inbox. Pass `status` to inspect the '
            + 'approved/rejected history instead, which is the only way to see it.\n\n'
            + 'Ordered by `eventDate` ASCENDING, not by extraction time: a reviewer wants '
            + 'the deadline that falls soonest, because that is the one where being wrong '
            + 'costs a farmer a window.\n\n'
            + '`sourceExcerpt` is the verbatim passage the date was read from, and it is '
            + 'what makes the review possible — a reviewer checks the excerpt rather than '
            + 'trusting the extraction. `confidence` is an input to that judgement and '
            + 'nothing promotes a row on it.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            status: z.enum(['PROPOSED', 'APPROVED', 'REJECTED']).optional().openapi({
                description: 'Defaults to `PROPOSED`.',
            }),
            limit: z.coerce.number().int().optional().openapi({
                description: 'Clamped to [1, 200] rather than refused.',
            }),
        }),
        success: {
            status: 200,
            description: 'The queue.',
            schema: z.object({ events: z.array(NewsDerivedEvent) }),
        },
        extraResponses: {
            429: { description: 'Rate limited.' },
            ...GATE_REFUSALS,
        },
    });

    for (const verb of ['approve', 'reject'] as const) {
        op(registry, {
            method: 'post',
            path: `/api/admin/news-derived-events/{id}/${verb}`,
            operationId: verb === 'approve' ? 'approveNewsDerivedEvent' : 'rejectNewsDerivedEvent',
            summary:
                verb === 'approve'
                    ? 'Approve an extracted event into the calendar'
                    : 'Reject an extracted event',
            description:
                (verb === 'approve'
                    ? 'The only path that makes an AI-extracted event visible to a tenant. '
                      + 'There is no auto-promotion.\n\n'
                    : 'Refuses the extraction. Offered as its own operation so refusing is '
                      + 'exactly as easy as approving.\n\n')
                + '**Only a `PROPOSED` row can be reviewed** — a shared state-machine guard, '
                + 'so a second call on the same row is refused rather than silently '
                + 're-deciding it.\n\n'
                + 'Answers the event itself, BARE — not wrapped in a key — so the caller '
                + 'sees the resulting `status`, `reviewedAt` and `reviewedBy` without a '
                + 'second read.',
            tags: TAGS,
            security: PLATFORM_KEY,
            params: z.object({ id: z.string() }),
            success: {
                status: 200,
                description: 'The event, with its new status. Bare, not wrapped.',
                schema: NewsDerivedEvent,
            },
            extraResponses: {
                404: { description: 'No such event.' },
                409: {
                    description:
                        'The row is not `PROPOSED` — already approved or rejected. The state '
                        + 'machine refuses rather than re-deciding.',
                },
                ...GATE_REFUSALS,
            },
        });
    }

    // ── Support schemes ──────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/support-schemes',
        operationId: 'listPendingSupportSchemes',
        summary: 'The support-scheme proposal queue',
        description:
            '**`PROPOSED` only — there is no parameter to see anything else.** Unlike the '
            + 'news queue next door, this operation cannot show approved or rejected '
            + 'history at all.\n\n'
            + 'Newest extraction first, capped at 200: a scannable list, not an export.\n\n'
            + 'Each row carries `source` (`curated` | `official-feed` | `ai-news`), which '
            + 'is the provenance a reviewer needs before weighing `confidence` — a curated '
            + 'row and an AI-extracted one deserve different scrutiny, and the number alone '
            + 'does not say which this is.\n\n'
            + '`status` on a row is the APPLICATION WINDOW (`announced` | `open` | '
            + '`closing-soon` | `closed`), computed against now — **not** the review status, '
            + 'which is `PROPOSED` for everything in this list. Two different meanings of '
            + 'the word, and only one of them is in the payload.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'Pending proposals, newest extraction first.',
            schema: z.object({
                schemes: z.array(
                    z
                        .object({
                            id: z.string(),
                            title: z.string(),
                            summary: z.string().nullable(),
                            authority: z.string(),
                            measureCode: z.string().nullable(),
                            status: z
                                .enum(['announced', 'open', 'closing-soon', 'closed'])
                                .openapi({
                                    description:
                                        'The APPLICATION WINDOW against now — not the review '
                                        + 'status, which is `PROPOSED` for every row here.',
                                }),
                            applicationOpensAt: z.string().datetime().nullable(),
                            applicationClosesAt: z.string().datetime().nullable(),
                            eligibilitySummary: z.string().nullable(),
                            budgetAmount: z.string().nullable().openapi({
                                description:
                                    'A STRING, not a number — these are extracted figures and '
                                    + 'are not arithmetic.',
                            }),
                            budgetCurrency: z.string().nullable(),
                            sourceUrl: z.string().nullable(),
                            source: z.enum(['curated', 'official-feed', 'ai-news']).openapi({
                                description:
                                    'Provenance. Weigh `confidence` against this — a curated row '
                                    + 'and an AI-extracted one deserve different scrutiny.',
                            }),
                            sourceTitle: z.string().nullable(),
                            confidence: z.number().nullable().openapi({
                                description:
                                    'Null for a curated row. Never a threshold anything acts on.',
                            }),
                            extractedAt: z.string().datetime().nullable(),
                        })
                        .openapi('SupportSchemeProposal'),
                ),
            }),
        },
        extraResponses: {
            429: { description: 'Rate limited.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/support-schemes/{id}/review',
        operationId: 'reviewSupportScheme',
        summary: 'Approve or reject a proposed support scheme',
        description:
            '**The ONLY path that makes a support scheme visible to a tenant**, and there '
            + 'is deliberately no auto-promotion anywhere. This is the backstop the whole '
            + 'feature rests on: a farmer who misses a real ДФЗ application window because '
            + 'an AI-extracted date was three days off suffers direct financial harm, and '
            + 'the Zod bounds, the verbatim-excerpt check and the confidence threshold only '
            + 'reduce how much a reviewer has to reject.\n\n'
            + 'One field, `decision`. Unknown keys in the body are STRIPPED rather than '
            + 'refused, so a client sending extra fields succeeds and they are ignored — '
            + 'including, note, any field you might expect to carry an actor.\n\n'
            + '**`reviewedBy` is recorded as the `x-request-id` header** (or the literal '
            + '`platform-admin` when absent), which reads as a server-generated id and is '
            + 'not: a client-supplied `x-request-id` is preserved by the middleware. So the '
            + 'field recording who approved this is caller-controlled — #3358.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({ id: z.string() }),
        headers: z.object({
            'x-request-id': z.string().optional().openapi({
                description:
                    '**Stored as `reviewedBy` on the reviewed row (#3358)**, not merely '
                    + 'correlated. Omit it and the record reads `platform-admin`.',
            }),
        }),
        // IMPORTED, not restated — `request-body-declared-once` caps dual
        // declarations at zero, and this shape now lives once in
        // `support-scheme.schemas.ts`.
        //
        // It is deliberately NOT given a `.openapi('...')` name, so the body
        // appears INLINE rather than as a named component. Naming it means
        // annotating it where it is declared, and that file is imported by
        // `SchemesClient.tsx` (measured) — so the annotation would pull
        // `zod-to-openapi` into the schemes page's browser bundle to name a
        // server contract. One field, one enum: a named component buys a
        // generated client almost nothing here.
        body: ReviewSupportSchemeSchema,
        success: {
            status: 200,
            description: 'The reviewed scheme.',
            schema: z.object({ scheme: z.unknown() }),
        },
        extraResponses: {
            400: { description: 'A missing or invalid `decision`.' },
            404: { description: 'No such scheme.' },
            409: { description: 'The scheme is not `PROPOSED`.' },
            ...GATE_REFUSALS,
        },
    });

    // ── Moderation clock ─────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/moderation/metrics',
        operationId: 'getModerationHandlingMetrics',
        summary: 'How fast notices are decided, and answered',
        description:
            '**Two clocks measuring two different duties.** `decision` runs from the '
            + 'notice arriving to the first moderation action — how fast we DECIDE. '
            + '`answer` runs to the first DELIVERED statement of reasons — the Art 17 duty '
            + 'to tell the person the measure falls on. It says nothing about the REPORTER, '
            + 'who is told separately. Neither subsumes the other, and each carries its own '
            + '`n`.\n\n'
            + '**Read `n` before reading a median.** `n: 0` means the figures say nothing, '
            + 'and `medianSeconds` is then NULL rather than 0 — guarded on the denominator '
            + 'rather than the value, because a percentile that returned 0 for an empty set '
            + 'would publish a flattering lie.\n\n'
            + '**An invalid `windowDays` is NOT a 400.** It answers 200 over the default '
            + 'window with `windowDefaulted: true`. The three states are: absent → default, '
            + '`windowDefaulted: FALSE` (so a reader who asked for nothing cannot misread '
            + 'the result as a refusal); invalid → default, `windowDefaulted: TRUE`; valid '
            + '→ that window, false.\n\n'
            + '`undelivered` is a BREACH, not a backlog: a statement queued and never sent '
            + 'means the decision was made, the queue looks worked, and the recipient was '
            + 'never told. `unalerted` is the notice no human has been told about yet.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            windowDays: z.coerce.number().int().optional().openapi({
                description:
                    'An out-of-range or non-integer value is accepted and IGNORED — you get '
                    + 'the default window and `windowDefaulted: true`, never a 400.',
            }),
        }),
        success: {
            status: 200,
            description: 'The handling figures for the window.',
            schema: z
                .object({
                    windowDays: z.number().int().openapi({
                        description: 'The window that APPLIED — compare with what you asked for.',
                    }),
                    windowDefaulted: z.boolean().openapi({
                        description:
                            '`true` means your `windowDays` was REJECTED and the default was '
                            + 'used. `false` on an absent parameter, which is not a refusal.',
                    }),
                    noticesByStatus: z.record(z.string(), z.number().int()).openapi({
                        description: "Notices received in the window — the denominator's context.",
                    }),
                    decision: HandlingClock,
                    answer: HandlingClock,
                    targetSeconds: z.number().int().openapi({
                        description: 'The 24-hour handling target the `withinTarget` counts use.',
                    }),
                    undelivered: z
                        .object({
                            count: z.number().int(),
                            oldestQueuedAt: z.string().datetime().nullable(),
                            oldestAgeSeconds: z.number().nullable(),
                        })
                        .openapi({
                            description:
                                'Statements queued and never sent. A compliance BREACH rather '
                                + 'than a backlog, and this is the only place it is visible.',
                        }),
                    unalerted: z
                        .object({
                            count: z.number().int(),
                            oldestCreatedAt: z.string().datetime().nullable(),
                        })
                        .openapi({
                            description: 'Notices no human has been told about yet.',
                        }),
                })
                .openapi('ModerationHandlingStats'),
        },
        extraResponses: {
            429: { description: 'Rate limited.' },
            ...GATE_REFUSALS,
        },
    });
}
