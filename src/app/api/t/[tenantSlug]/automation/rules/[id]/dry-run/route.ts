import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { DryRunAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { dryRunRule } from '@/app-layer/usecases/automation-executions';

type Ctx = { params: Promise<{ tenantSlug: string; id: string }> };


export const POST = withApiErrorHandling(
    withValidatedBody(DryRunAutomationRuleSchema, async (req, { params: paramsPromise }: Ctx, body) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await dryRunRule(ctx, params.id, body.sampleData));
    }),
);
