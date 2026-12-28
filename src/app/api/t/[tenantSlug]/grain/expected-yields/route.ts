import { getTenantCtx } from '@/app-layer/context';
import { SetExpectedYieldSchema } from '@/app-layer/schemas/grain.schemas';
import { setExpectedYield } from '@/app-layer/usecases/expected-yield';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';

/**
 * PUT /api/t/{slug}/grain/expected-yields — what the farm expects one crop to
 * yield this harvest year (#4085); null clears it. The calculator reads it.
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const PUT = withApiErrorHandling(
    withValidatedBody(SetExpectedYieldSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        await assertModuleEnabled(ctx, 'GRAIN');
        return jsonResponse(await setExpectedYield(ctx, body));
    }),
);
