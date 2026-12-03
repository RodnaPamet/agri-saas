import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { CancelAutomationExecutionSchema } from '@/app-layer/schemas/automation.schemas';
import { cancelExecution } from '@/app-layer/usecases/automation-executions';

type Ctx = { params: Promise<{ tenantSlug: string; id: string }> };


export const PATCH = withApiErrorHandling(
    withValidatedBody(CancelAutomationExecutionSchema, async (req, { params: paramsPromise }: Ctx) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await cancelExecution(ctx, params.id));
    }),
);
