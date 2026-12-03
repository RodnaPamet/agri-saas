/**
 * The first-run onboarding wizard (#3080).
 *
 * Six paths, six operations. The surface is small and the contract is almost
 * entirely about one column, `TenantOnboarding.currentStep`, which **does not
 * mean what its name suggests** — so most of what follows is about reading the
 * responses correctly rather than about calling the routes.
 *
 * ── THREE step vocabularies, and the server persists from the wrong one ──
 *
 * #3332, filed rather than patched. There are three lists and no two agree:
 * the client wizard offers TWO steps, the schema this API validates against
 * has SIX and calls itself canonical, and the usecase layer walks a SEVEN-name
 * list whose names are near-misses of the schema's (`ASSETS` for
 * `ASSET_SETUP`, `CONTROLS` for `CONTROL_BASELINE_INSTALL`, `TEAM` for
 * `TEAM_SETUP`, `REVIEW` for `REVIEW_AND_FINISH`) plus a `RISKS` that exists
 * nowhere else.
 *
 * `getNextStep` returns the CURRENT step when its lookup misses, and its
 * answer is persisted, so `currentStep` is wrong for five of the six steps a
 * client may send — and for one of them the server stores a value its own
 * enum would reject. Every operation that returns the state says so.
 *
 * ── `completedSteps` conflates completed with SKIPPED ──
 *
 * There is no `skippedSteps` column. A skip writes `stepData._skippedSteps`
 * AND goes through the same `completeStep` path, so it appears in
 * `completedSteps` too. Reading that array as "what the farm actually did"
 * overcounts; `stepData._skippedSteps` is the only discriminator.
 *
 * ── `totalSteps` is 7, so a finished wizard reads 29% ──
 *
 * `metrics` divides by the seven-name usecase list. The client offers two
 * steps, so completing everything the product offers shows `2 of 7`. There is
 * no route to 100% through the UI; even all six the API accepts tops out at
 * 86%.
 *
 * ── Seven of eight usecases are ADMIN; the state read is the exception ──
 *
 * And it is not a pure read: with no row it creates one. So `GET
 * /onboarding/state` is a member-reachable write, which is recorded on that
 * operation rather than filed — the row is tenant-scoped, holds nothing
 * sensitive, and is the same `NOT_STARTED` row `start` would make.
 *
 * ── The GRC inheritance is visible in the step names ──
 *
 * `FRAMEWORK_SELECTION`, `CONTROL_BASELINE_INSTALL` and the usecase's
 * `CONTROLS` / `RISKS` are compliance concepts whose models the GRC teardown
 * removed. The wizard still accepts them. That is the shape the automation
 * catalogue had — a step list is a claim about the schema, and this one has
 * outlived its subject.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { StepActionSchema } from '@/lib/schemas/onboarding';
import { codedErrorResponses, op } from './helpers';

const TAGS = ['Onboarding'];

const ADMIN_403 =
    'Requires ADMIN — `assertCanManageOnboarding` gates seven of the eight '
    + 'onboarding usecases. Only the state read is open to any member.';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm being onboarded.' }),
});

const OnboardingStatus = z.enum(['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'SKIPPED']);

const CURRENT_STEP_NOTE =
    'The step the server believes the farm is on. **Do not trust it to advance '
    + '(#3332).** `getNextStep` walks a seven-name list that shares only two '
    + 'names with the six this API validates, and falls back to the CURRENT '
    + 'step on a miss — so completing `ASSET_SETUP`, `CONTROL_BASELINE_INSTALL`, '
    + '`TEAM_SETUP` or `REVIEW_AND_FINISH` stores that same step back, and '
    + 'completing `FRAMEWORK_SELECTION` stores `ASSETS`, which this API would '
    + 'refuse if you sent it. A client resuming from this value should tolerate '
    + 'a name it does not know rather than treating it as authoritative.';

const OnboardingStateSchema = z
    .object({
        id: z.string(),
        tenantId: z.string(),
        status: OnboardingStatus.openapi({
            description:
                '`NOT_STARTED` until `start`, `IN_PROGRESS` while stepping, '
                + '`COMPLETED` after `finish`. `SKIPPED` is in the enum and no route '
                + 'writes it.',
        }),
        currentStep: z.string().openapi({
            description: CURRENT_STEP_NOTE,
            example: 'COMPANY_PROFILE',
        }),
        completedSteps: z.array(z.string()).openapi({
            description:
                '**Includes SKIPPED steps.** There is no `skippedSteps` column: a skip '
                + 'writes `stepData._skippedSteps` and then goes through the same '
                + 'completion path, so it lands here too. To separate the two, read '
                + '`stepData._skippedSteps` and subtract.',
        }),
        stepData: z.record(z.string(), z.unknown()).openapi({
            description:
                'Per-step payloads keyed by step name, plus the pseudo-key '
                + '`_skippedSteps` holding an array of skipped step names. Shape per '
                + 'step is not validated — `save` stores whatever it is given.',
        }),
        startedAt: z.string().datetime().nullable(),
        completedAt: z.string().datetime().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
    })
    .openapi('OnboardingState', {
        description:
            'The `TenantOnboarding` row. One per farm (`tenantId` is unique), so '
            + 'there is no list and no id to address — every operation acts on the '
            + 'caller\'s farm.',
    });

const OnboardingMetricsSchema = z
    .object({
        status: OnboardingStatus,
        currentStep: z.string().optional().openapi({
            description:
                'Absent when no row exists yet — the no-row answer omits this field, '
                + '`startedAt` and `completedAt` rather than nulling them, so a client '
                + 'must handle three missing keys and not just empty values.',
        }),
        completedSteps: z.number().int().openapi({
            description:
                'A COUNT here, unlike the array of the same name on the state read. '
                + 'And it counts skipped steps, for the reason given there.',
        }),
        totalSteps: z.number().int().openapi({
            description:
                '**Always 7, and that is wrong (#3332)** — it is the length of the '
                + 'usecase layer\'s seven-name list, not of the six this API accepts '
                + 'or the two the wizard offers.',
            example: 7,
        }),
        progress: z.number().int().openapi({
            description:
                'Integer percentage, `round(completedSteps / 7 * 100)`. So a farm that '
                + 'completes both steps the wizard offers is shown **29**, and all six '
                + 'the API accepts tops out at 86. There is no input that produces 100.',
        }),
        startedAt: z.string().datetime().nullable().optional(),
        completedAt: z.string().datetime().nullable().optional(),
    })
    .openapi('OnboardingMetrics');

export function registerOnboardingPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/onboarding/state',
        operationId: 'getOnboardingState',
        summary: "The farm's onboarding state",
        description:
            '**The only onboarding operation not gated at ADMIN** — any member of the '
            + 'farm may read it, which is deliberate so a non-admin client can tell '
            + 'whether to show the wizard at all.\n\n'
            + '**It is also a WRITE.** With no row, it creates one at `NOT_STARTED` '
            + 'rather than answering 404 — so a GET from any member brings the farm\'s '
            + '`TenantOnboarding` row into existence. That is lazy initialisation and '
            + 'not filed as a defect: the row is tenant-scoped, holds nothing '
            + 'sensitive, and is identical to what `start` would create. It is stated '
            + 'here because a GET with a side effect is worth knowing before you poll '
            + 'it.\n\n'
            + 'Never 404s, for the same reason.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The existing row, or a freshly created `NOT_STARTED` one.',
            schema: OnboardingStateSchema,
        },
        extraResponses: codedErrorResponses({
            403: 'The caller is not a member of this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/onboarding/start',
        operationId: 'startOnboarding',
        summary: 'Begin the wizard',
        description:
            'Moves the row to `IN_PROGRESS` and stamps `startedAt`. **Idempotent** — '
            + 'calling it again on an in-progress farm is a 200 and does not restamp, '
            + 'so it is safe to call on every wizard mount rather than guarding the '
            + 'call.\n\n'
            + '**200, not 201**, even on the call that creates the row: the route '
            + 'passes `{ status: 200 }` explicitly, so this is a deliberate choice '
            + 'rather than a default.\n\n'
            + 'Steps cannot be saved, completed or skipped until this has run — those '
            + 'refuse with a 400 while the status is `NOT_STARTED`.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The row, now `IN_PROGRESS`.',
            schema: OnboardingStateSchema,
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/onboarding/step',
        operationId: 'actOnOnboardingStep',
        summary: 'Save, complete or skip one step',
        description:
            'One route, three verbs, chosen by `action` in the body rather than by '
            + 'method or path.\n\n'
            + '· **`save`** stores `data` under this step\'s key in `stepData` and '
            + 'leaves `completedSteps` and `currentStep` alone. A draft.\n'
            + '· **`complete`** adds the step to `completedSteps` and advances '
            + '`currentStep`. Re-completing an already-completed step is a no-op that '
            + 'returns the row unchanged — not an error, and not a re-advance.\n'
            + '· **`skip`** does everything `complete` does AND records the step in '
            + '`stepData._skippedSteps`. So a skip is not a no-op: it marks the step '
            + 'done, moves the wizard on, and is distinguishable from a real '
            + 'completion only by that pseudo-key.\n\n'
            + '**`currentStep` is advanced from the wrong list (#3332)** — see the '
            + 'field description. For four of the six steps the advance is a no-op, '
            + 'and for `FRAMEWORK_SELECTION` it stores a name this API rejects.\n\n'
            + 'All three refuse with a 400 unless the status is `IN_PROGRESS`. '
            + '`data` is ignored by `complete` and `skip`.',
        tags: TAGS,
        params: TenantParams,
        body: StepActionSchema,
        success: {
            status: 200,
            description:
                'The row after the action. For a re-completed step this is the row '
                + 'unchanged.',
            schema: OnboardingStateSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                '`step` is not one of the canonical six, `action` is not one of the '
                + 'three, or onboarding has not been started.',
            403: ADMIN_403,
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/onboarding/finish',
        operationId: 'finishOnboarding',
        summary: 'Mark onboarding complete',
        description:
            'Moves the row to `COMPLETED` and stamps `completedAt`.\n\n'
            + '**Nothing is required to have been done.** `REQUIRED_STEPS` is declared '
            + 'in `src/lib/schemas/onboarding.ts` and read by nothing, and '
            + '`checkCompletionCriteria` has no production caller — both are exercised '
            + 'only by tests (#3332). The single precondition is that the status is '
            + '`IN_PROGRESS`, so a farm may finish with zero completed steps.\n\n'
            + 'That is also what makes finishing reachable at all: `REQUIRED_STEPS` '
            + 'names `REVIEW_AND_FINISH`, which the client wizard does not offer, so '
            + 'had it been enforced nobody could have finished through the UI.\n\n'
            + 'Not idempotent — a second call is a 400, because the status is no '
            + 'longer `IN_PROGRESS`.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The row, now `COMPLETED`.',
            schema: OnboardingStateSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                'Onboarding is not `IN_PROGRESS` — either never started, or already '
                + 'finished. The two are not distinguishable from the response.',
            403: ADMIN_403,
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/onboarding/restart',
        operationId: 'restartOnboarding',
        summary: 'Reset the wizard',
        description:
            'Resets the row to `NOT_STARTED`.\n\n'
            + '**Destructive, with no undo, and it discards everything the operator '
            + 'entered.** `completedSteps` is emptied, `stepData` is replaced with '
            + '`{}` — so every saved step payload AND the `_skippedSteps` record go — '
            + '`currentStep` returns to `COMPANY_PROFILE`, and both timestamps are '
            + 'nulled. This is not one of the Epic 67 undo-toast flows, so a client '
            + 'owes the operator a confirmation before calling it.\n\n'
            + 'Unlike `finish`, it has no status precondition: restarting a farm that '
            + 'never started, or one already `COMPLETED`, is accepted. So it is the '
            + 'one way back from `COMPLETED`.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The row, reset.',
            schema: OnboardingStateSchema,
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/onboarding/metrics',
        operationId: 'getOnboardingMetrics',
        summary: 'Onboarding progress summary',
        description:
            'A small aggregate for an admin dashboard: status, how many steps are '
            + 'done, and a percentage.\n\n'
            + '**Two shapes, not one.** With no row it answers four fields — `status: '
            + '"NOT_STARTED"`, `completedSteps: 0`, `totalSteps`, `progress: 0` — and '
            + 'OMITS `currentStep`, `startedAt` and `completedAt` rather than nulling '
            + 'them. With a row it answers all seven. A client reading '
            + '`metrics.currentStep` must handle the key being absent.\n\n'
            + '**`totalSteps` is 7 and `progress` is computed from it (#3332)**, so '
            + 'the numbers do not describe the wizard an operator sees: finishing both '
            + 'steps the client offers reads `2 of 7` and **29%**. Nothing here can '
            + 'produce 100.\n\n'
            + 'ADMIN-gated, unlike the state read next door — so this miscount is what '
            + 'a farm\'s administrator is shown.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The aggregate. Three fields are absent when no row exists.',
            schema: OnboardingMetricsSchema,
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });
}
