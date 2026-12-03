// The EXTENDED zod — `schema-openapi-zod-import`, once #3080 registers the
// step body below. Same runtime zod; `.openapi()` is the only addition.
import { z } from '@/lib/openapi/zod';

/**
 * Canonical onboarding wizard steps — ordered.
 */
export const ONBOARDING_STEPS = [
    'COMPANY_PROFILE',
    'FRAMEWORK_SELECTION',
    'ASSET_SETUP',
    'CONTROL_BASELINE_INSTALL',
    'TEAM_SETUP',
    'REVIEW_AND_FINISH',
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const OnboardingStepEnum = z.enum(ONBOARDING_STEPS);

/**
 * Steps that MUST be completed (not skippable) to finish onboarding.
 */
export const REQUIRED_STEPS: OnboardingStep[] = ['COMPANY_PROFILE', 'REVIEW_AND_FINISH'];

/**
 * Steps that can be explicitly skipped by the admin.
 */
export const SKIPPABLE_STEPS: OnboardingStep[] = [
    'FRAMEWORK_SELECTION',
    'ASSET_SETUP',
    'CONTROL_BASELINE_INSTALL',
    'TEAM_SETUP',
];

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
                'Which step this acts on. Validated against the CANONICAL six — note '
                + 'that the client wizard offers two of them and the usecase layer '
                + 'walks a different seven-name list, so the step you send is not '
                + 'necessarily one the server can advance past (#3332).',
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

