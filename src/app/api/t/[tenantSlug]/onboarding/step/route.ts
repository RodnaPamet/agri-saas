/* eslint-disable @typescript-eslint/no-explicit-any */
import { getTenantCtx } from '@/app-layer/context';
import { saveOnboardingStep, completeOnboardingStep, skipOnboardingStep } from '@/app-layer/usecases/onboarding';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { StepActionSchema } from '@/lib/schemas/onboarding';
import { jsonResponse } from '@/lib/api-response';


export const POST = withApiErrorHandling(withValidatedBody(StepActionSchema, async (req, { params }: { params: Promise<{ tenantSlug: string }> }, body) => {
    const ctx = await getTenantCtx(await params, req);

    if (body.action === 'save') {
        const state = await saveOnboardingStep(ctx, body.step as any, body.data ?? {});
        return jsonResponse(state);
    }

    if (body.action === 'skip') {
        const state = await skipOnboardingStep(ctx, body.step as any);
        return jsonResponse(state);
    }

    // action === 'complete'
    const state = await completeOnboardingStep(ctx, body.step as any);
    return jsonResponse(state);
}));

