import { getTenantCtx } from '@/app-layer/context';
import { SprayerSchema } from '@/app-layer/schemas/climate.schemas';
import { setSprayerReducesDrift } from '@/app-layer/usecases/modules';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';

/**
 * PUT /api/t/{slug}/climate/sprayer — whether the farm's sprayer reduces drift
 * (#4120). The law's wind limit for spraying depends on it.
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const PUT = withApiErrorHandling(
    withValidatedBody(SprayerSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await setSprayerReducesDrift(ctx, body.reducesDrift));
    }),
);
