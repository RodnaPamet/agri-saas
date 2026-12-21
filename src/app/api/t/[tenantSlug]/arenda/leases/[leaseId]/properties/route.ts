import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getLeaseProperties, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { LeasePropertiesSchema } from '@/app-layer/schemas/land-property.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/arenda/leases/{leaseId}/properties — the имоти a lease covers (#3636)
 * PUT /api/t/{slug}/arenda/leases/{leaseId}/properties — replace that list
 */
type Ctx = { params: Promise<{ tenantSlug: string; leaseId: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse({ properties: await getLeaseProperties(ctx, p.leaseId) });
});

export const PUT = withApiErrorHandling(
    withValidatedBody(LeasePropertiesSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await setLeaseProperties(ctx, p.leaseId, body));
    }),
);
