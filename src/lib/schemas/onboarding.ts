// The EXTENDED zod — `schema-openapi-zod-import`, once #3080 registers the
// step body below. Same runtime zod; `.openapi()` is the only addition.
import { z } from '@/lib/openapi/zod';

/**
 * THE onboarding wizard's steps — ordered, and the ONLY list.
 *
 * ## There were three, and no two agreed (#3332)
 *
 * This file's list held six and is what the route validated. The client's
 * `OnboardingWizard` held two. `usecases/onboarding.ts` held a SEVENTH-name
 * list of its own — and that one's answer was the one PERSISTED, because
 * `getNextStep` walks it and `completeStep` writes what it returns.
 *
 * The schema list and the usecase list shared exactly two names; the rest were
 * near-misses (`ASSETS`/`ASSET_SETUP`, `CONTROLS`/`CONTROL_BASELINE_INSTALL`,
 * `TEAM`/`TEAM_SETUP`, `REVIEW`/`REVIEW_AND_FINISH`) plus `RISKS`, which
 * existed only in the usecase. `getNextStep` returned the CURRENT step on a
 * lookup miss, so `TenantOnboarding.currentStep` was wrong for five of the six
 * steps a client could send, and completing `FRAMEWORK_SELECTION` stored
 * `ASSETS` — a value this API's own enum rejects.
 *
 * The user-visible half: the client resumes from `currentStep` and ignores a
 * value it cannot find, so a farm that completed the company profile reopened
 * on the company profile, for ever, with nothing reporting it. Measured on
 * production 2026-12-04: of four rows, exactly one was in that state.
 *
 * ## Why these two
 *
 * `FRAMEWORK_SELECTION`, `ASSET_SETUP` and `CONTROL_BASELINE_INSTALL` are GRC
 * concepts whose models the teardown removed (#547), and
 * `REVIEW_AND_FINISH` was a summary of them. The client was trimmed to the two
 * steps that still mean something to a farm and says so in its own comment;
 * this file and the usecase kept their compliance-era lists. Narrowing the
 * published enum to match is an acknowledged breaking change — a step name
 * this product cannot perform is better refused than accepted into a column
 * nothing can resume from.
 *
 * ## IMPORT IT, do not restate it
 *
 * `usecases/onboarding.ts` derives its order from here and the client derives
 * its labels from here, so there is one vocabulary and `tsc` enforces the
 * agreement — the three `as any` casts in the step route existed only because
 * two of these lists disagreed. `onboarding-has-one-step-vocabulary` refuses
 * a second list.
 */
export const ONBOARDING_STEPS = ['COMPANY_PROFILE', 'TEAM_SETUP'] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const OnboardingStepEnum = z.enum(ONBOARDING_STEPS);

/**
 * Schema for saving step data.
 * `step` identifies which step, `data` carries step-specific payload.
 */
export const SaveStepSchema = z.object({
    step: OnboardingStepEnum,
    data: z.record(z.string(), z.unknown()).default({}),
}).strip();

/**
 * Schema for completing a step.
 */
export const CompleteStepSchema = z.object({
    step: OnboardingStepEnum,
}).strip();

/**
 * Schema for skipping a step.
 */
export const SkipStepSchema = z.object({
    step: OnboardingStepEnum,
}).strip();

export type SaveStepInput = z.infer<typeof SaveStepSchema>;
export type CompleteStepInput = z.infer<typeof CompleteStepSchema>;
export type SkipStepInput = z.infer<typeof SkipStepSchema>;

/**
 * THE BODY `POST /onboarding/step` ACTUALLY APPLIES — moved here from the
 * route by #3080, which `request-body-declared-once` requires.
 *
 * Read this before reaching for the three schemas above: all three are
 * exercised by `tests/unit/onboarding.test.ts` and applied by NO route.
 * Measured — every reader outside this file is a test. The route hand-rolled
 * a single combined schema with an `action` discriminator instead, which is
 * the one below, so the three above describe a request shape this API has
 * never accepted. They are left in place rather than deleted (deleting them
 * removes a tested subject, and which of the two designs is wanted is not a
 * question this documentation chunk should settle), but they are not the
 * contract.
 *
 * `.strip()` rather than `.strict()`: an unknown key is dropped, not refused,
 * so a newer client sending an extra field keeps working — the posture
 * `bottom-tabs` takes toward tab ids it has not heard of.
 */
export const StepActionSchema = z
    .object({
        step: OnboardingStepEnum.openapi({
            description:
                'Which step this acts on. There is now exactly ONE list of steps '
                + '(#3332): this enum, the order the server advances through, and the '
                + 'wizard the client renders are the same two names. Until 2026-12-04 '
                + 'they were three disagreeing lists, and `currentStep` was persisted '
                + 'wrong for five of the six steps this enum then accepted.',
        }),
        action: z.enum(['save', 'complete', 'skip']).openapi({
            description:
                '`save` stores `data` without marking the step done. `complete` marks '
                + 'it done and advances `currentStep`. `skip` marks it skipped and '
                + 'advances the same way — so a skip is not a no-op, it moves the '
                + 'wizard on.',
        }),
        data: z
            .record(z.string(), z.unknown())
            .optional()
            .default({})
            .openapi({
                description:
                    'Step-specific payload, merged into the stored `stepData` under '
                    + 'this step\'s key. Shape depends entirely on the step and is not '
                    + 'validated — `complete` and `skip` ignore it.',
            }),
    })
    .strip()
    .openapi('OnboardingStepAction');

