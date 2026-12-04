/*
 * The three `body.step as any` casts are gone — #3332.
 *
 * They were not a typing nuisance: they were the only thing letting this
 * route pass a value from `OnboardingStepEnum` into usecases typed against a
 * DIFFERENT seven-name list. A cast removes the target a mistake fails
 * against, and the mistake here had already happened — the two vocabularies
 * shared two names out of seven. Both sides derive from `ONBOARDING_STEPS`
 * now, so the assignment typechecks and `tsc` holds the agreement.
 */
import { getTenantCtx } from '@/app-layer/context';
import { saveOnboardingStep, completeOnboardingStep, skipOnboardingStep } from '@/app-layer/usecases/onboarding';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { StepActionSchema } from '@/lib/schemas/onboarding';
import { jsonResponse } from '@/lib/api-response';


export const POST = withApiErrorHandling(withValidatedBody(StepActionSchema, async (req, { params }: { params: Promise<{ tenantSlug: string }> }, body) => {
    const ctx = await getTenantCtx(await params, req);

    if (body.action === 'save') {
        const state = await saveOnboardingStep(ctx, body.step, body.data ?? {});
        return jsonResponse(state);
    }

    if (body.action === 'skip') {
        const state = await skipOnboardingStep(ctx, body.step);
        return jsonResponse(state);
    }

    // action === 'complete'
    const state = await completeOnboardingStep(ctx, body.step);
    return jsonResponse(state);
}));

